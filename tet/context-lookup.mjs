// SPDX-License-Identifier: MPL-2.0
import { parallel } from "../shared/parallel.mjs";
import { heldProjects, sees } from "../shared/spaces.mjs";
import { normalizeRelPath } from "./space-files.mjs";
import { selectContext } from "./context-selection.mjs";

// Resolve names only among visible rows. A Space and a project can have exactly the same name.
function resolve(rows, caller, { space, projects = [] }) {
  const visible = rows.filter(row => sees(caller, row));
  const groups = new Map();
  const include = holder => {
    if (!groups.has(holder.id)) groups.set(holder.id, { holder, targets: [holder] });
    return groups.get(holder.id).targets;
  };
  let choices, partial = false;
  if (space !== undefined || !projects.length) {
    const holders = visible.filter(row => !row.kataProject);
    const id = space ?? caller.parentId ?? caller.id;
    const matches = holders.filter(row => row.name === id);
    const holder = holders.find(row => row.id === id) ?? (matches.length === 1 && matches[0]);
    if (!holder) return null;
    const targets = include(holder);
    if (!projects.length && space === undefined) {
      const candidates = heldProjects(visible, holder.id);
      if (caller.kataProject) targets.push(caller);
      else if (candidates.length === 1) targets.push(candidates[0]);
      else if (candidates.length) choices = candidates.map(row => row.kataProject);
    }
  }
  for (const name of new Set(projects)) {
    const project = visible.find(row => row.kataProject && row.kataProject === name);
    const holder = project && visible.find(row => row.id === project.parentId);
    if (!holder || (space !== undefined && !groups.has(holder.id))) partial = true;
    else include(holder).push(project);
  }
  return groups.size ? { caller: caller.id, groups: [...groups.values()], choices, partial } : null;
}

const unavailable = { status: "unavailable", partial: true };
const turnedOff = { status: "off", note: "The person turned this lookup off in this conversation. Do not look for the same material in another way. " +
  "When they name a document themselves, read it with scope.documents and no query or ids." };

export async function lookupContext({ access, topics, read, kata, owner, embeddings, allowExternal }, { scope = {}, query, ids, cursor }, signal) {
  const current = () => {
    const state = access();
    if (!state?.caller || (state.off && !named)) return null;
    return resolve(state.rows, state.caller, scope);
  };
  // While the lookup is off, only documents named by path can be read, and nothing is searched or listed beside them.
  const named = scope.documents?.length > 0 && query === undefined && !ids && !cursor?.startsWith("i:");
  const { off } = access() ?? {};
  if (off && !named) return turnedOff;
  const start = current();
  if (!start) return unavailable;
  const snapshot = JSON.stringify(start);
  const allowed = () => JSON.stringify(current()) === snapshot && (off || !access()?.off);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
  const jobs = [];
  let partial = start.partial;
  const descriptions = off || (!cursor?.startsWith("i:") && (query || ids || cursor));
  const requested = new Set(descriptions ? scope.documents : []);
  for (const { holder, targets } of start.groups) {
    const entries = descriptions && !off ? topics.read(holder, { allowedSpaces: targets, readOnly: true }).topics : [];
    for (const target of targets) {
      if (!off) jobs.push({ holder, target, name: "decisions.md", kind: "decisions" });
      const docs = entries.filter(row => row.targetSpaceId === target.id);
      for (const doc of docs) {
        if (!["current", "plans"].includes(doc.category) || doc.targetPath === "decisions.md" || !/\.md$/i.test(doc.targetPath)) continue;
        jobs.push({ holder, target, name: doc.targetPath, itemId: doc.targetItemId, title: doc.title,
          description: doc.description, kind: doc.category === "plans" ? "plan" : "description" });
      }
      for (const ref of requested) {
        if (!ref || (ref.space !== target.id && ref.space !== target.kataProject) || typeof ref.name !== "string") continue;
        requested.delete(ref);
        if ((ref.name === "decisions.md" && !off) || docs.some(doc => doc.targetPath === ref.name)) continue;
        if (!/\.md$/i.test(ref.name)) { partial = true; continue; }
        jobs.push({ holder, target, name: ref.name, kind: "description" });
      }
    }
  }
  const sources = new Array(jobs.length);
  const deletedDecisions = new Set();
  const reads = new Map();
  // A stalled folder must not occupy the slots needed by another Space or project.
  const folders = Map.groupBy(jobs.map((job, index) => ({ ...job, index })), job => job.target.id);
  const collect = async ({ holder, target, name, itemId, index, ...metadata }) => {
    try {
      deadline.throwIfAborted();
      if (!allowed()) return;
      if (metadata.kind === "plan") {
        if (!itemId || !kata) return;
        const tasks = await kata.fromSource(`${target.id}/${itemId}`, deadline);
        if (!tasks.some(task => !["done", "paused"].includes(task.stage) && start.groups.some(group =>
          group.targets.some(row => row.id === task.project))) || !allowed()) return;
      }
      const key = JSON.stringify([target.id, itemId ?? null, name]);
      if (!reads.has(key)) reads.set(key, read(target, normalizeRelPath(name), { itemId, signal: deadline, recheck: allowed }));
      const file = await reads.get(key);
      deadline.throwIfAborted();
      if (!file || (itemId && file.itemId !== itemId)) {
        if (metadata.kind === "decisions" && !file && allowed()) deletedDecisions.add(target.id);
        partial ||= metadata.kind !== "decisions";
        return;
      }
      sources[index] = { ...file, ...metadata, owner, space: holder.id, project: target.kataProject, sourceId: target.id };
    } catch (error) {
      signal.throwIfAborted();
      if (metadata.kind === "decisions" && error?.status === 404 && allowed()) deletedDecisions.add(target.id);
      if (metadata.kind !== "decisions" || error?.status !== 404) partial = true;
    }
  };
  // Connecting to a storage host can outlast the file request's signal.
  const expired = Promise.withResolvers();
  deadline.addEventListener("abort", expired.resolve, { once: true });
  try {
    const done = Promise.all([...folders.values()].map(folder => parallel(folder, 4, collect)));
    await Promise.race([done, expired.promise]);
    partial ||= deadline.aborted;
  } finally {
    deadline.removeEventListener("abort", expired.resolve);
  }
  signal.throwIfAborted();
  const denied = () => !off && access()?.off ? turnedOff : unavailable;
  if (!allowed()) return denied();
  const loaded = sources.filter(Boolean);
  let semantic;
  const question = typeof query === "string" ? query.trim() : "";
  if (!ids?.length && !cursor && question && embeddings?.rankDecisions) {
    const decisionSources = loaded.filter(source => source.kind === "decisions");
    try {
      semantic = await embeddings.rankDecisions(decisionSources, question, {
        owner, allowed, signal: deadline, allowExternal, deletedSources: [...deletedDecisions],
      });
    } catch (error) {
      signal.throwIfAborted();
      semantic = { used: false };
    }
    signal.throwIfAborted();
    if (!allowed()) return denied();
  }
  const membership = start.groups.map(group => group.targets.map(row => row.id));
  const result = selectContext({ membership, sources: loaded, query, ids, cursor, revision: scope.revision, semantic, whole: off });
  const ambiguous = !!start.choices;
  partial ||= requested.size > 0;
  return { ...result, partial, ...(result.status === "no_match" && { noMatch: true }), ...(ambiguous && { projects: start.choices }),
    status: result.status === "stale" ? "stale" : partial ? "partial" : ambiguous ? "ambiguous" : result.status };
}
