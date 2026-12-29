// SPDX-License-Identifier: MPL-2.0
// Parses root decisions.md files on read without modifying files or keeping a global registry.
import { parallel } from "../shared/parallel.mjs";
import { normalizeRelPath } from "./space-files.mjs";

const READ_DEADLINE_MS = 8000;
const MAX_DOC_BYTES = 2 * 1024 * 1024;

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const ATX_HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const PROPOSALS_HEADING = /^(?:proposals|propozycje)$/i;
const PROPOSAL_TITLE = /^(?:proposal|propozycja)\s*:/i;
const INACTIVE_STATUS = /^(?:proposal|proposed|rejected|superseded|propozycja|proponowana|odrzucona|uchylona|zast[aą]piona)\b/i;

const FIELD_MAP = new Map([
  ["applies to", "conditions"],
  ["zakres", "conditions"],
  ["exceptions", "exceptions"],
  ["wyjątki", "exceptions"],
  ["wyjatki", "exceptions"],
  ["why", "reason"],
  ["reason", "reason"],
  ["powód", "reason"],
  ["powod", "reason"],
  ["confirmed", "confirmed"],
  ["potwierdzenie", "confirmed"],
  ["status", "status"],
]);

const FIELD_LINE = /^(?:[-*+]\s+)?(?:\*\*([^*:\n]+?):?\*\*|\*([^*:\n]+?):?\*|([A-Za-zĄąĆćĘęŁłŃńÓóŚśŹźŻż ]+?))\s*:\s*(.*)$/;
const BOLD_FIELD_ONLY = /^\*\*([^*]+?):\*\*\s*(.*)$/;

const MD_LINK = /\[((?:\\[\s\S]|[^[\]\\])+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const THREAD_HREF = /^t3-thread:\/\/(?:v1\/|v2\/[^/?#]+\/)[^/?#]+(?:#[^/?#]+)?$/i;
const TASK_HREF = /^(?:nostreka:\/\/task\/[a-z0-9]{26}|https:\/\/work\.nostreka\.dev\/kata\?issue=[a-z0-9]{26})$/i;

export function decisionSlug(text) {
  return String(text ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control} -]/gu, "")
    .replace(/ /g, "-");
}

function stripMarkdown(text) {
  return String(text ?? "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[((?:\\[\s\S]|[^[\]\\])+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/(^|\s)_([^_]+)_(?=\s|$|[.,;:!?])/g, "$1$2")
    .replace(/\\([\\`*_{}[\]()#+\-.!])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanTitle(raw) {
  return stripMarkdown(raw).replace(/\.+$/, "").trim();
}

function makeExcerpt(markdown, maxLen = 220) {
  const plain = stripMarkdown(
    String(markdown ?? "")
      .replace(/^ {0,3}#{1,6}\s+/gm, "")
      .replace(/^ {0,3}>\s?/gm, "")
      .replace(/^ {0,3}(?:[-*+]|\d+[.)])\s+/gm, ""),
  );
  if (plain.length <= maxLen) return plain;
  const cut = plain.slice(0, maxLen).replace(/\s+\S*$/, "");
  return (cut || plain.slice(0, maxLen)) + "…";
}

function stripCommentsOutsideFences(markdown) {
  const lines = String(markdown ?? "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let fence = null;
  let inComment = false;
  for (let line of lines) {
    if (!inComment) {
      const m = FENCE_OPEN.exec(line);
      if (fence) {
        if (m && m[1][0] === fence[0] && m[1].length >= fence.length && line.slice(m[0].length).trim() === "") {
          fence = null;
        }
        out.push(line);
        continue;
      }
      if (m && !(m[1][0] === "`" && line.slice(m[0].length).includes("`"))) {
        fence = m[1];
        out.push(line);
        continue;
      }
    }
    let cleaned = "";
    let i = 0;
    while (i < line.length) {
      if (inComment) {
        const end = line.indexOf("-->", i);
        if (end === -1) { i = line.length; break; }
        inComment = false;
        i = end + 3;
      } else {
        const start = line.indexOf("<!--", i);
        if (start === -1) { cleaned += line.slice(i); break; }
        cleaned += line.slice(i, start);
        inComment = true;
        i = start + 4;
      }
    }
    out.push(cleaned);
  }
  return out;
}

// Detects a bold-lead paragraph at column 0: `**Title.** Rest...`
// Returns { rawTitle, rest } or null if not a bold lead (or if it's a field label).
function matchBoldLead(line) {
  if (!line.startsWith("**") || line.startsWith("***")) return null;
  // Find the matching closing `**` outside inline code spans.
  let inCode = false;
  let close = -1;
  for (let i = 2; i < line.length - 1; i++) {
    if (line[i] === "\\") { i++; continue; }
    if (line[i] === "`") { inCode = !inCode; continue; }
    if (!inCode && line[i] === "*" && line[i + 1] === "*") {
      close = i;
      break;
    }
  }
  if (close <= 2) return null;
  const rawTitle = line.slice(2, close);
  const plain = stripMarkdown(rawTitle);
  if (!plain) return null;
  // A bold field label or any bold text ending in `:` is a field, never a decision title.
  if (plain.endsWith(":")) return null;
  const key = plain.replace(/:$/, "").trim().toLowerCase();
  if (FIELD_MAP.has(key) && line.slice(close + 2).trimStart().startsWith(":")) return null;
  const rest = line.slice(close + 2).replace(/^\s+/, "");
  return { rawTitle, rest };
}

function parseFieldLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const boldOnly = BOLD_FIELD_ONLY.exec(trimmed);
  if (boldOnly) {
    const field = FIELD_MAP.get(stripMarkdown(boldOnly[1]).toLowerCase());
    if (field) return { field, value: boldOnly[2].trim() };
  }
  const m = FIELD_LINE.exec(trimmed);
  if (!m) return null;
  const rawName = (m[1] ?? m[2] ?? m[3] ?? "").trim().replace(/:$/, "");
  const field = FIELD_MAP.get(stripMarkdown(rawName).toLowerCase());
  if (!field) return null;
  return { field, value: m[4].trim() };
}

function extractLinks(markdown) {
  const links = [];
  for (const m of String(markdown ?? "").matchAll(MD_LINK)) {
    const label = stripMarkdown(m[1]);
    const href = m[2].trim();
    if (label && href) links.push({ label, href });
  }
  return links;
}

function resolveDocHref(href, fromPath = "decisions.md") {
  if (!href || href.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("//")) return null;
  const [rawPath, rawHash] = href.split("#");
  const cleanPath = rawPath.split("?")[0];
  if (!cleanPath) return null;
  const baseParts = fromPath.split("/").slice(0, -1);
  const parts = [...baseParts];
  try {
    for (const seg of cleanPath.split("/")) {
      const name = decodeURIComponent(seg);
      if (!name || /[/\\:\p{Cc}]/u.test(name)) return null;
      if (name === "..") {
        if (!parts.length) return null;
        parts.pop();
      } else if (name !== ".") {
        parts.push(name);
      }
    }
    if (!parts.length) return null;
    const normalized = normalizeRelPath(parts.join("/"), { allowEmpty: false, forWrite: false });
    const anchor = rawHash ? decodeURIComponent(rawHash) : undefined;
    return { name: normalized, ...(anchor ? { anchor } : {}) };
  } catch {
    return null;
  }
}

function extractDocuments(markdown) {
  const seen = new Set();
  const docs = [];
  for (const { href } of extractLinks(markdown)) {
    const resolved = resolveDocHref(href, "decisions.md");
    if (!resolved) continue;
    if (resolved.name.toLowerCase() === "decisions.md") continue;
    if (!/\.(?:md|markdown)$/i.test(resolved.name)) continue;
    const key = `${resolved.name.toLowerCase()}#${resolved.anchor ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    docs.push(resolved);
  }
  return docs;
}

function extractConfirmation(confirmedField, fullMarkdown) {
  if (confirmedField) {
    const links = extractLinks(confirmedField);
    if (links.length) return links;
    const plain = stripMarkdown(confirmedField);
    return plain ? [{ label: plain }] : [];
  }
  const seen = new Set();
  const found = [];
  for (const link of extractLinks(fullMarkdown)) {
    if (!THREAD_HREF.test(link.href) && !TASK_HREF.test(link.href)) continue;
    if (seen.has(link.href)) continue;
    seen.add(link.href);
    found.push(link);
  }
  return found;
}

function buildDecisionEntry({ rawTitle, bodyLines, inProposals, spaceId, usedSlugs }) {
  const title = cleanTitle(rawTitle);
  if (!title) return null;

  const fields = {};
  const keptLines = [];
  let fence = null;
  for (const line of bodyLines) {
    const fm = FENCE_OPEN.exec(line);
    if (fence) {
      if (fm && fm[1][0] === fence[0] && fm[1].length >= fence.length && line.slice(fm[0].length).trim() === "") {
        fence = null;
      }
      keptLines.push(line);
      continue;
    }
    if (fm && !(fm[1][0] === "`" && line.slice(fm[0].length).includes("`"))) {
      fence = fm[1];
      keptLines.push(line);
      continue;
    }
    const parsed = parseFieldLine(line);
    if (parsed) {
      if (parsed.value) {
        fields[parsed.field] = fields[parsed.field]
          ? `${fields[parsed.field]}\n${parsed.value}`
          : parsed.value;
      }
      continue;
    }
    keptLines.push(line);
  }

  const excluded = inProposals
    || PROPOSAL_TITLE.test(title)
    || (fields.status && INACTIVE_STATUS.test(fields.status));
  if (excluded) return { excluded: true };

  const baseSlug = decisionSlug(title) || "decision";
  const count = usedSlugs.get(baseSlug) ?? 0;
  usedSlugs.set(baseSlug, count + 1);
  const slug = count === 0 ? baseSlug : `${baseSlug}-${count}`;

  const text = keptLines.join("\n").replace(/^\n+|\n+$/g, "");
  const fullMarkdown = [rawTitle, ...bodyLines].join("\n");
  const confirmation = extractConfirmation(fields.confirmed, fullMarkdown);
  const documents = extractDocuments(fullMarkdown);

  return {
    excluded: false,
    decision: {
      ...(spaceId ? { spaceId } : {}),
      slug,
      title,
      excerpt: makeExcerpt(text || title),
      text,
      ...(fields.conditions ? { conditions: fields.conditions } : {}),
      ...(fields.exceptions ? { exceptions: fields.exceptions } : {}),
      ...(fields.reason ? { reason: fields.reason } : {}),
      ...(fields.status ? { status: fields.status } : {}),
      confirmation,
      documents,
    },
  };
}

/**
 * Parses a root `decisions.md` file into active decisions without modifying it.
 */
export function parseDecisions(markdown, { spaceId, includeSource = false } = {}) {
  const lines = stripCommentsOutsideFences(markdown);

  // First pass: tokenize top-level headings and bold-lead starts outside code fences.
  let events = [];
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fm = FENCE_OPEN.exec(line);
    if (fence) {
      if (fm && fm[1][0] === fence[0] && fm[1].length >= fence.length && line.slice(fm[0].length).trim() === "") {
        fence = null;
      }
      continue;
    }
    if (fm && !(fm[1][0] === "`" && line.slice(fm[0].length).includes("`"))) {
      fence = fm[1];
      continue;
    }
    const hm = ATX_HEADING.exec(line);
    if (hm) {
      events.push({ type: "heading", index: i, level: hm[1].length, rawTitle: (hm[2] ?? "").trim() });
      continue;
    }
    const bm = matchBoldLead(line);
    if (bm) {
      events.push({ type: "bold", index: i, rawTitle: bm.rawTitle, rest: bm.rest });
    }
  }

  const decisions = [];
  let excludedCount = 0;
  const usedSlugs = new Map();

  // Omit whole inactive subtrees before finding entry boundaries. Keep line offsets for citations.
  if (includeSource) {
    let excluded;
    events = events.filter(event => {
      if (event.type === "heading") {
        if (excluded && event.level <= excluded.level) {
          lines.fill("", excluded.index, event.index);
          excluded = undefined;
        }
        if (!excluded && /^(?:drafts?|szkice?|history|historia|proposals|propozycje)$/i.test(cleanTitle(event.rawTitle))) {
          excluded = event;
          excludedCount++;
        }
      }
      return !excluded;
    });
    if (excluded) lines.fill("", excluded.index);
  }

  // Lookup needs the original wording (including confirmation fields) and the enclosing conditions.
  let groups = [];
  function record(built, event, end) {
    if (!built) return;
    if (built.excluded || (includeSource && (/^(?:draft|disputed|szkic|zakwestionowan[ey])\b/i.test(built.decision.status) ||
        /^(?:draft|szkic)\s*:/i.test(built.decision.title)))) {
      excludedCount++;
      return;
    }
    const decision = built.decision;
    if (includeSource) {
      decision.line = event.index + 1;
      decision.section = groups.filter(group => group.level > 1).map(group => group.title);
      decision.markdown = [...groups.map(group => group.intro), lines.slice(event.index, end).join("\n").trim()]
        .filter(Boolean).join("\n\n");
    }
    decisions.push(decision);
  }
  let proposalsLevel = null;
  let i = 0;
  while (i < events.length) {
    const ev = events[i];
    if (ev.type === "heading") {
      if (includeSource) groups = groups.filter(group => group.level < ev.level);
      if (proposalsLevel !== null && ev.level <= proposalsLevel) {
        proposalsLevel = null;
      }
      if (ev.level === 1) {
        i++;
        continue;
      }
      if (PROPOSALS_HEADING.test(cleanTitle(ev.rawTitle))) {
        proposalsLevel = ev.level;
        i++;
        continue;
      }

      // Find the end of this heading's section (next heading of same or higher level).
      let endEventIdx = i + 1;
      while (endEventIdx < events.length) {
        const next = events[endEventIdx];
        if (next.type === "heading" && next.level <= ev.level) break;
        endEventIdx++;
      }
      const sectionEndLine = endEventIdx < events.length ? events[endEventIdx].index : lines.length;
      const innerEvents = events.slice(i + 1, endEventIdx);
      const hasBoldLeads = innerEvents.some(e => e.type === "bold");
      const ownEndLine = innerEvents.length ? innerEvents[0].index : sectionEndLine;
      const ownText = lines.slice(ev.index + 1, ownEndLine).join("\n").trim();

      if (!hasBoldLeads && ownText) {
        // Heading is a decision entry; deeper headings belong to it.
        const bodyLines = lines.slice(ev.index + 1, sectionEndLine);
        const built = buildDecisionEntry({
          rawTitle: ev.rawTitle,
          bodyLines,
          inProposals: proposalsLevel !== null,
          spaceId,
          usedSlugs,
        });
        record(built, ev, sectionEndLine);
        i = endEventIdx;
        continue;
      }

      // Otherwise this heading only groups entries below it.
      if (includeSource) groups.push({ level: ev.level, title: cleanTitle(ev.rawTitle), intro: ownText });
      i++;
      continue;
    }

    // Bold-lead entry: runs until the next bold-lead or any heading.
    const nextEvent = events[i + 1];
    const endLine = nextEvent ? nextEvent.index : lines.length;
    const bodyLines = [ev.rest, ...lines.slice(ev.index + 1, endLine)];
    const built = buildDecisionEntry({
      rawTitle: ev.rawTitle,
      bodyLines,
      inProposals: proposalsLevel !== null,
      spaceId,
      usedSlugs,
    });
    record(built, ev, endLine);
    i++;
  }

  // Check if the file had non-trivial content (ignoring H1 and whitespace) when nothing was parsed.
  const hasNonTrivialContent = lines.some(line => {
    const trimmed = line.trim();
    if (!trimmed) return false;
    const hm = ATX_HEADING.exec(line);
    if (hm && hm[1].length === 1) return false;
    return true;
  });
  const unparsed = decisions.length === 0 && excludedCount === 0 && hasNonTrivialContent;

  return { decisions, excludedCount, unparsed };
}

/**
 * Extracts `decisions.md#<slug>` targets referenced from a topic document.
 */
export function extractDecisionReferences(markdown, fromPath) {
  const slugs = new Set();
  for (const { href } of extractLinks(markdown)) {
    const resolved = resolveDocHref(href, fromPath);
    if (!resolved) continue;
    if (resolved.name.toLowerCase() === "decisions.md" && resolved.anchor) {
      slugs.add(resolved.anchor.toLowerCase());
    }
  }
  return slugs;
}

export function createSpaceDecisions({ lib, storage, projectsIn, spaceById }) {
  async function readTextFile(space, path, { itemId, signal, recheck }) {
    if (lib.spaceFiles?.enabled) {
      const binding = lib.spaceFiles.effectiveBinding(space);
      const isLocal = lib.spaceFiles.isLocalHost(binding.storageHostId);
      const opts = {
        ...(itemId ? { itemId } : {}),
        allowHydrate: false,
      };
      const file = isLocal
        ? lib.spaceFiles.read(space, itemId ? undefined : path, opts)
        : await storage.call(
            binding.storageHostId,
            client => {
              signal?.throwIfAborted();
              if (recheck && !recheck()) return null;
              return client.read(
                { id: space.id, name: space.name, folderName: space.folderName, storageRootId: binding.storageRootId },
                itemId ? undefined : path,
                opts,
                signal,
              );
            },
          );
      signal?.throwIfAborted();
      if (!file || typeof file.text !== "string") return null;
      if (Buffer.byteLength(file.text, "utf8") > MAX_DOC_BYTES) throw new RangeError("Document too large.");
      return {
        text: file.text,
        itemId: file.itemId,
        name: file.path ?? file.name ?? path,
        revisionId: file.revisionId ?? undefined,
      };
    }
    const items = lib.items(space.id, space.id);
    const matched = (itemId && items.find(item => item.spaceId === space.id && item.id === itemId))
      || items.find(item => item.spaceId === space.id && item.name === path);
    if (!matched || typeof matched.text !== "string") return null;
    return {
      text: matched.text,
      itemId: matched.id,
      name: matched.name,
      revisionId: matched.revisionId ?? undefined,
    };
  }

  function scopesFor(space, { forDocument = false } = {}) {
    if (space.kataProject) {
      const parent = space.parentId ? spaceById(space.parentId) : null;
      return parent ? [space, parent] : [space];
    }
    if (forDocument) return [space];
    return [space, ...projectsIn(space.id, space.archived)];
  }

  async function readScopes(targetSpaces, signal) {
    const scopeSignal = AbortSignal.any([signal, AbortSignal.timeout(READ_DEADLINE_MS)]);
    const results = new Array(targetSpaces.length);
    let partial = false;

    await parallel(targetSpaces, 4, async (target, idx) => {
      try {
        const file = await readTextFile(target, "decisions.md", { signal: scopeSignal });
        if (!file) {
          results[idx] = {
            scope: {
              spaceId: target.id,
              name: target.name,
              kind: target.kataProject ? "project" : "space",
              count: 0,
            },
            decisions: [],
          };
          return;
        }
        const parsed = parseDecisions(file.text, { spaceId: target.id });
        results[idx] = {
          scope: {
            spaceId: target.id,
            name: target.name,
            kind: target.kataProject ? "project" : "space",
            count: parsed.decisions.length,
            ...(file.revisionId ? { revisionId: file.revisionId } : {}),
            ...(parsed.unparsed ? { unparsed: true } : {}),
          },
          decisions: parsed.decisions,
        };
      } catch (error) {
        signal.throwIfAborted();
        if (error?.status === 404) {
          results[idx] = {
            scope: {
              spaceId: target.id,
              name: target.name,
              kind: target.kataProject ? "project" : "space",
              count: 0,
            },
            decisions: [],
          };
        } else {
          partial = true;
          results[idx] = null;
        }
      }
    });

    return { results: results.filter(Boolean), partial };
  }

  function filterAllowed(space, raw, { forDocument = false } = {}) {
    const currentAllowed = new Set(scopesFor(space, { forDocument }).map(s => s.id));
    const scopes = [];
    const decisions = [];
    for (const entry of raw.results) {
      if (!currentAllowed.has(entry.scope.spaceId)) continue;
      scopes.push(entry.scope);
      decisions.push(...entry.decisions);
    }
    return { scopes, decisions, partial: raw.partial };
  }

  async function spaceDecisions(space, signal) {
    const targetSpaces = scopesFor(space, { forDocument: false });
    const raw = await readScopes(targetSpaces, signal);
    signal.throwIfAborted();
    const freshSpace = spaceById(space.id);
    if (!freshSpace) return { scopes: [], decisions: [], partial: false };
    return filterAllowed(freshSpace, raw, { forDocument: false });
  }

  async function documentDecisions(space, { name, itemId } = {}, signal) {
    let docName = typeof name === "string" && name.trim()
      ? normalizeRelPath(name.trim(), { allowEmpty: false, forWrite: false })
      : null;
    let docText = null;

    if (itemId || (docName && /\.(?:md|markdown)$/i.test(docName))) {
      try {
        const scopeSignal = AbortSignal.any([signal, AbortSignal.timeout(READ_DEADLINE_MS)]);
        const file = await readTextFile(space, docName ?? undefined, { itemId, signal: scopeSignal });
        if (file) {
          docName = file.name;
          docText = file.text;
        }
      } catch (error) {
        signal.throwIfAborted();
        // If we couldn't read the document itself, we can still match forward links from decisions.md.
      }
    }

    if (docName && docName.toLowerCase() === "decisions.md") {
      return { scopes: [], linked: [], partial: false };
    }

    const targetSpaces = scopesFor(space, { forDocument: true });
    const raw = await readScopes(targetSpaces, signal);
    signal.throwIfAborted();
    const freshSpace = spaceById(space.id);
    if (!freshSpace) return { scopes: [], linked: [], partial: false };
    const { scopes, decisions, partial } = filterAllowed(freshSpace, raw, { forDocument: true });

    const docLower = docName?.toLowerCase() ?? null;
    const refSlugs = docText && docName ? extractDecisionReferences(docText, docName) : new Set();

    const linked = [];
    for (const d of decisions) {
      if (d.spaceId !== freshSpace.id) continue;
      const forward = docLower && d.documents.some(doc => doc.name.toLowerCase() === docLower);
      const reverse = refSlugs.has(d.slug.toLowerCase());
      if (forward || reverse) {
        linked.push({
          spaceId: d.spaceId,
          slug: d.slug,
          title: d.title,
          excerpt: d.excerpt,
        });
      }
    }

    return { scopes, linked, partial };
  }

  return { spaceDecisions, documentDecisions, readTextFile };
}
