// SPDX-License-Identifier: MPL-2.0
// Where work comes from: a plan points to its idea, a task to its plan or idea. The source is checked before the work is
// saved and is never changed itself. A task keeps the link in its metadata, a document in the table here.
import { linkedWrite } from "../shared/agent-files.mjs";
import { parallel } from "../shared/parallel.mjs";
import { fail } from "../shared/seszat.mjs";
import { sees } from "../shared/spaces.mjs";
import { entryAt } from "./context-selection.mjs";

const KEY = "nostreka.source", REVISION = "nostreka.sourceRevision";
const UUID = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i;
const OPENED_FOR = 14 * 86400_000;
const creation = /^\/api\/v1\/projects\/[^/]+\/issues$/;
const metadataPatch = /^\/api\/v1\/projects\/[^/]+\/issues\/[^/]+\/metadata$/;

const short = value => typeof value === "string" && !!value.trim() && value.length <= 1024 && !value.includes("\0");
const keyOf = ({ spaceId, itemId }) => spaceId + "/" + itemId;
// Decisions apply to all work, so reading them says nothing about where a task comes from.
const isMaterial = name => name.split("/").at(-1).toLowerCase() !== "decisions.md";

// The source a task names, or null. Only the check below writes it in this form.
export function sourceOf(metadata) {
  const [, spaceId, itemId] = /^([^/]+)\/([^/]+)$/.exec(metadata?.[KEY] ?? "") ?? [];
  const revisionId = metadata?.[REVISION];
  return spaceId ? { spaceId, itemId, ...(typeof revisionId === "string" && { revisionId }) } : null;
}

export function createDocumentLinks(db, { lib, storage, kata, findSpace, callerOf, now = Date.now }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS lib_document_sources(
      spaceId TEXT NOT NULL REFERENCES lib_spaces(id) ON DELETE CASCADE, itemId TEXT NOT NULL,
      sourceSpaceId TEXT NOT NULL REFERENCES lib_spaces(id) ON DELETE CASCADE, sourceItemId TEXT NOT NULL,
      sourceRevisionId TEXT NOT NULL, createdAt TEXT NOT NULL, PRIMARY KEY(spaceId, itemId));
    CREATE INDEX IF NOT EXISTS lib_document_derived ON lib_document_sources(sourceSpaceId, sourceItemId);
    CREATE TABLE IF NOT EXISTS lib_opened_documents(
      threadId TEXT NOT NULL, spaceId TEXT NOT NULL REFERENCES lib_spaces(id) ON DELETE CASCADE, itemId TEXT NOT NULL,
      revisionId TEXT NOT NULL, openedAt INTEGER NOT NULL, PRIMARY KEY(threadId, spaceId, itemId));
  `);
  const sql = db.createTagStore();
  const spaceById = id => lib.spaces().find(row => row.id === id);
  const recorded = ({ spaceId, itemId }) => {
    const row = sql.get`SELECT sourceSpaceId, sourceItemId, sourceRevisionId FROM lib_document_sources WHERE spaceId=${spaceId} AND itemId=${itemId}`;
    return row ? { spaceId: row.sourceSpaceId, itemId: row.sourceItemId, revisionId: row.sourceRevisionId } : null;
  };

  // The document as its storage host has it now. A revision must belong to it.
  async function inspect(space, position, signal) {
    const file = await open(space, position, signal);
    return { spaceId: space.id, itemId: file.itemId, name: file.path ?? file.name, revisionId: file.revisionId,
      currentRevisionId: file.currentRevisionId ?? file.revisionId };
  }
  async function open(space, { itemId, name, revisionId }, signal) {
    const files = lib.spaceFiles;
    if (!files?.enabled) fail(503, "Space folder storage is not configured.");
    const { storageHostId, storageRootId } = files.effectiveBinding(space);
    const path = itemId ? undefined : name;
    const ask = method => files.isLocalHost(storageHostId)
      ? files[method](space, path, { itemId: itemId ?? null, ...(method === "read" && { revisionId: revisionId ?? null, allowHydrate: true }) })
      : storage.call(storageHostId, client => client[method]({ id: space.id, name: space.name, folderName: space.folderName, storageRootId }, path,
        { ...(itemId && { itemId }), ...(method === "read" && { ...(revisionId && { revisionId }), allowHydrate: true }) }, signal));
    let file = await ask("stat");
    if (file.kind !== "file") fail(404, "File not found.");
    // Only a read gives a file that changed outside Nostreka its ID and a revision that can be found again.
    if (revisionId || !file.itemId || file.revisionId?.startsWith("ext:")) file = { ...file, ...await ask("read") };
    signal?.throwIfAborted();
    if (!file.itemId || (itemId && file.itemId !== itemId)) fail(404, "File not found.");
    if (revisionId && file.revisionId !== revisionId) fail(404, "Revision not found.");
    return file;
  }

  // What an answer cites: an entry in the version that was read. A saved document keeps its ID when it changes Space,
  // and access is checked where it is now.
  async function cited(reader, { space, itemId, revisionId, line }, signal) {
    if (![space, itemId, revisionId].every(short) || (line != null && !(Number.isSafeInteger(line) && line > 0))) fail(400, "Invalid source.");
    const at = lib.spaceFiles?.enabled && sql.get`SELECT spaceId FROM lib_space_files WHERE itemId=${itemId} AND deleted=0`?.spaceId;
    const place = () => {
      const target = spaceById(at || space), from = spaceById(reader.id);
      if (!target || !from || !sees(from, target)) fail(404, "Source unavailable.");
      return target;
    };
    const target = place();
    let file, gone = false;
    try {
      file = await open(target, { itemId, revisionId }, signal);
    } catch (error) {
      if (error.status !== 404) throw error;
      // The history of a document is not kept forever. Its current version may still answer the question.
      file = await open(target, { itemId }, signal);
      gone = true;
    }
    place();
    const name = file.path ?? file.name, current = file.currentRevisionId ?? file.revisionId;
    return { spaceId: target.id, space: target.kataProject ?? target.name, project: !!target.kataProject, itemId, name,
      ...(gone ? { gone } : { revisionId, isCurrent: revisionId === current, ...(typeof file.text === "string" && entryAt(name, file.text, line, target.id)) }) };
  }

  // `source` is "<space>/<path>" or "<space>/<itemId>". Without a revision it is the one the conversation read, because the
  // document can have changed since, and otherwise the current one.
  async function check(caller, source, revisionId, threadIds, signal) {
    const at = short(source) ? source.indexOf("/") : -1;
    if (at < 1 || at === source.length - 1 || (revisionId != null && !short(revisionId)))
      fail(400, "Name the source as <space>/<path> or <space>/<itemId>.");
    const space = findSpace(caller, source.slice(0, at)), rest = source.slice(at + 1);
    let found;
    try {
      found = await inspect(space, { ...(UUID.test(rest) ? { itemId: rest } : { name: rest }), revisionId: revisionId ?? undefined }, signal);
    } catch (error) {
      if (error.status !== 404) throw error;
      fail(404, revisionId && error.message.startsWith("Revision") ?
        "This revision of the source is not available. Read the document again, or leave the revision out to use the current one." :
        "The source document was not found. Nothing was saved.");
    }
    const read = revisionId ? undefined : known(threadIds).find(row => keyOf(row) === keyOf(found))?.revisionId;
    if (read && read !== found.revisionId) {
      try { found = await inspect(space, { itemId: found.itemId, revisionId: read }, signal); }
      catch (error) {
        if (error.status !== 404) throw error;
        fail(409, "The source changed since this conversation read it, and that version is no longer kept. " +
          "Read it again, or name the revision it comes from. Nothing was saved.");
      }
    }
    // The Space can be hidden while its storage answers.
    findSpace(caller, space.id);
    return found;
  }

  // What the conversation worked from, latest first.
  function known(threadIds) {
    const rows = new Map();
    for (const id of threadIds)
      for (const row of sql.all`SELECT spaceId, itemId, revisionId, openedAt FROM lib_opened_documents WHERE threadId=${id} AND openedAt>${now() - OPENED_FOR}`)
        if (!(rows.get(keyOf(row))?.openedAt > row.openedAt)) rows.set(keyOf(row), row);
    return [...rows.values()].sort((a, b) => b.openedAt - a.openedAt);
  }
  // A deleted or hidden document asks for nothing. One whose storage doesn't answer still counts, only without its name.
  async function requireSource(caller, threadIds, how, signal) {
    const rows = known(threadIds).filter(row => { const space = spaceById(row.spaceId); return space && sees(caller, space); });
    const names = [];
    let unread = false;
    for (let at = 0; at < rows.length && !names.length && !unread; at += 5)
      names.push(...(await Promise.all(rows.slice(at, at + 5).map(async row => {
        const space = spaceById(row.spaceId);
        try { return `${space.kataProject ?? space.id}/${(await inspect(space, { itemId: row.itemId }, signal)).name}`; }
        catch (error) {
          signal?.throwIfAborted();
          unread ||= error.status !== 404;
        }
      }))).filter(Boolean));
    if (names.length || unread) fail(409, `This conversation worked from ${names.join(", ") || "a document whose storage doesn't answer now"}. Say where this comes from with ${how}. ` +
      'Use "none" when it comes from none of them. Nothing was saved.');
  }
  function remember(threadId, { spaceId, itemId, revisionId }) {
    if (!short(threadId)) return;
    sql.run`DELETE FROM lib_opened_documents WHERE openedAt<${now() - OPENED_FOR}`;
    sql.run`INSERT INTO lib_opened_documents VALUES (${threadId},${spaceId},${itemId},${revisionId},${now()})
      ON CONFLICT DO UPDATE SET revisionId=excluded.revisionId, openedAt=excluded.openedAt`;
  }

  // For a person's page or an agent's answer. What the reader may not see is only said to be unavailable.
  async function describe(reader, source, signal) {
    const space = spaceById(source.spaceId);
    if (!space || !sees(reader, space)) return { unavailable: true };
    try {
      const { name, currentRevisionId } = await inspect(space, { itemId: source.itemId }, signal);
      const still = spaceById(space.id);
      if (!still || !sees(spaceById(reader.id) ?? reader, still)) return { unavailable: true };
      return { spaceId: space.id, space: space.kataProject ?? space.name, itemId: source.itemId, name,
        ...(source.revisionId && { revisionId: source.revisionId, isCurrent: source.revisionId === currentRevisionId }) };
    } catch {
      signal?.throwIfAborted();
      return { unavailable: true };
    }
  }

  // The agents' document tools: `check` before a write, `record` after it, `opened` after a read.
  async function agent(p, signal) {
    const caller = callerOf(p.environmentId, p.threadId, p.parentThreadId);
    const threads = [p.threadId, p.parentThreadId].filter(short);
    const space = findSpace(caller, p.space);
    const none = p.source === "none";
    if (p.op === "check") {
      if (p.source === undefined && p.create) await requireSource(caller, threads, "source: \"<space>/<path>\"", signal);
      if (p.source === undefined || none) return { source: null };
      const source = await check(caller, p.source, p.sourceRevisionId, threads, signal);
      const own = p.create ? null : await inspect(space, { name: p.name }, signal);
      for (let next = source, seen = new Set(); own && next && !seen.has(keyOf(next)); next = recorded(next)) {
        if (keyOf(next) === keyOf(own)) fail(409, "A document cannot come from itself. Nothing was saved.");
        seen.add(keyOf(next));
      }
      return { source: { space: source.spaceId, itemId: source.itemId, revisionId: source.revisionId } };
    }
    const { itemId, name, revisionId } = await inspect(space, { itemId: p.itemId }, signal);
    // The version the agent has seen, which need not be the current one.
    const document = { spaceId: space.id, itemId, revisionId: short(p.revisionId) ? p.revisionId : revisionId };
    if (p.op === "record") {
      if (none) sql.run`DELETE FROM lib_document_sources WHERE spaceId=${space.id} AND itemId=${itemId}`;
      else if (p.source !== undefined) {
        const source = await check(caller, p.source, p.sourceRevisionId, threads, signal);
        sql.run`INSERT INTO lib_document_sources VALUES (${space.id},${itemId},${source.spaceId},${source.itemId},${source.revisionId},${new Date(now()).toISOString()})
          ON CONFLICT DO UPDATE SET sourceSpaceId=excluded.sourceSpaceId, sourceItemId=excluded.sourceItemId, sourceRevisionId=excluded.sourceRevisionId`;
      }
    } else if (p.op !== "opened") fail(400, "Unknown document operation.");
    if (isMaterial(name)) remember(p.threadId, document);
    const source = recorded(document);
    return { source: source && await describe(caller, source, signal) };
  }

  return {
    agent,
    write: (p, write, signal) => linkedWrite((op, fields) => agent({ ...p, ...fields, op }, signal), p, write),

    // An agent's write to the ledger. Returns the body to send on, or undefined when it stays as it was.
    async taskWrite({ method, pathname, headers, body, environmentId }, signal) {
      const create = creation.test(pathname);
      if (method !== "POST" || (!create && !metadataPatch.test(pathname))) return;
      let input;
      try { input = JSON.parse(body); } catch { return; }
      const metadata = create ? input?.metadata : input?.patch;
      const named = metadata?.[KEY];
      const threadId = headers?.["x-seszat-thread-id"];
      const caller = callerOf(environmentId, threadId);
      if (named === undefined || named === null) {
        if (metadata?.[REVISION] != null) fail(400, `Name the document in ${KEY} together with its revision.`);
        if (create && short(threadId)) await requireSource(caller, [threadId], `--meta ${KEY}=<space>/<path>`, signal);
        if (create || named === undefined) return;
      }
      const { [KEY]: _, [REVISION]: revision, ...rest } = metadata;
      let link = {};
      if (named === null || named === "none") { if (!create) link = { [KEY]: null, [REVISION]: null }; }
      else {
        // The ledger compares a repeated create with the first one, and the current revision can change in between.
        if (create && !revision && (headers?.["idempotency-key"] || headers?.["x-idempotency-key"]))
          fail(400, `Add --meta ${REVISION}=<revisionId> when you use an idempotency key, so that a retry names the same source.`);
        const source = await check(caller, named, revision, [threadId].filter(short), signal);
        link = { [KEY]: keyOf(source), [REVISION]: source.revisionId };
      }
      return Buffer.from(JSON.stringify({ ...input, [create ? "metadata" : "patch"]: { ...rest, ...link } }));
    },

    // Both directions for a document's page. A plan brings its own tasks along.
    async of(reader, { name, itemId }, signal) {
      const own = await inspect(reader, itemId ? { itemId } : { name }, signal);
      const source = recorded(own);
      const rows = sql.all`SELECT spaceId, itemId FROM lib_document_sources WHERE sourceSpaceId=${own.spaceId} AND sourceItemId=${own.itemId} ORDER BY createdAt`;
      const visible = id => { const space = spaceById(id); return !!space && sees(spaceById(reader.id) ?? reader, space); };
      let hidden = false, partial = false;
      const tasksOf = async document => {
        if (!kata) return [];
        try {
          const tasks = await kata.fromSource(keyOf(document), signal);
          const shown = tasks.filter(task => visible(task.project));
          hidden ||= shown.length < tasks.length;
          return shown.map(task => ({ ...task, projectName: spaceById(task.project).kataProject }));
        } catch { signal.throwIfAborted(); partial = true; return []; }
      };
      const documents = [];
      await parallel(rows, 4, async (row, index) => {
        const [document, tasks] = await Promise.all([describe(reader, row, signal), visible(row.spaceId) ? tasksOf(row) : []]);
        if (document.unavailable || !visible(row.spaceId)) hidden = true;
        else documents[index] = { ...document, tasks };
      });
      const tasks = await tasksOf(own);
      return { source: source && await describe(reader, source, signal), documents: documents.filter(Boolean), tasks, hidden, partial };
    },
    describe, cited,
  };
}
