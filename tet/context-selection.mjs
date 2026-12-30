// SPDX-License-Identifier: MPL-2.0
// Selects decisions and current descriptions from documents the caller has already authorized and read.
// Pure: ids and cursors carry everything needed to continue, so nothing is stored between calls.
import { createHash } from "node:crypto";
import { decisionSlug, extractDecisionReferences, parseDecisions } from "./decisions.mjs";

// Characters, at roughly 3.5 per token.
const INDEX_CHARS = 5250;
const DECISION_CHARS = 3600;
const DESCRIPTION_CHARS = 1650;
const READ_CHARS = 12_000;
const MAX_DECISIONS = 3;
const MAX_DESCRIPTIONS = 2;
const MAX_MORE = 10;
const EXCERPT_CHARS = 240;
const LINK_WEIGHT = 0.3;
const REFERENCE_SCORE = 1000;
const RRF_K = 20;

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const MD_LINK = /\[((?:\\.|[^[\]\\])+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

// Words too common to show that an entry is about the question.
const STOPWORDS = new Set(`a an and are as at be by can do does for from how i if in is it its my of on or our should
that the their there this to was we what when where which who will with you your
albo ale bo by byc co czy dla do gdy gdzie go i ich ile jak jaka jaki jakie jako jest jego jej juz kiedy kto ktora
ktore ktory lub ma mam mi mnie moge moj na nad nie niz o od oraz po pod przez przy sa sie ta tak tam te tego tej ten
to tu ty tylko w we z za ze zeby`.split(/\s+/));

const fold = value => String(value ?? "").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/ł/g, "l");
const words = value => fold(value).match(/[\p{L}\p{N}]+/gu) ?? [];
const unlink = value => String(value ?? "").replace(MD_LINK, "$1");
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("base64url");
const contentDigest = (title, section, text) => createHash("sha256").update(JSON.stringify([1, title, section ?? [], text])).digest("hex");
const scopeOf = source => JSON.stringify([source.space, source.project ?? null]);
const DECISIONS_DOC_KEY = "decisions.md";
const semanticKeyOf = (sourceId, docKey, entryDigest) => JSON.stringify([sourceId ?? "", docKey ?? DECISIONS_DOC_KEY, entryDigest ?? ""]);

// Extracts the bare short follow-up question when a query pairs a topic hint with a follow-up.
// Returns null for ordinary single-part queries.
export function extractBareFollowUp(query) {
  const trimmed = String(query ?? "").trim();
  if (!trimmed) return null;
  const wordCount = value => words(value).length;
  const meaningful = value => words(value).some(w => w.length > 1 && !STOPWORDS.has(w)) || value.includes("?");

  // Pattern A: short question first, followed by explicit parenthetical or dash-separated non-question context.
  const leadingQuestion = /^([^?\n]{2,140}\?)\s+(?:\([^)?\n]{2,}\)|[—–-]\s*[^?\n]{2,})$/u.exec(trimmed);
  if (leadingQuestion) {
    const candidate = leadingQuestion[1].trim();
    const n = wordCount(candidate);
    if (n >= 1 && n <= 12 && candidate.length < trimmed.length - 2 && meaningful(candidate)) return candidate;
  }

  // Pattern B: topic prefix (or earlier question) followed by a separator and a short follow-up question/clause.
  const separators = [/\n+/g, /\?\s+/g, /:\s+/g, /\s+[—–-]\s+/g, /\s+\|\s+/g, /;\s+/g, /\.\s+/g];
  for (const pattern of separators) {
    let last = null;
    for (const match of trimmed.matchAll(pattern)) {
      // Do not split inside URLs like https:// or t3-thread://.
      if (match[0].startsWith(":") && trimmed.slice(match.index, match.index + 3) === "://") continue;
      last = match;
    }
    if (!last) continue;
    const prefix = trimmed.slice(0, last.index).trim();
    const suffix = trimmed.slice(last.index + last[0].length).trim();
    if (prefix.length < 3 || suffix.length < 3 || suffix.length > 140) continue;
    const n = wordCount(suffix);
    if (n >= 1 && n <= 12 && meaningful(suffix)) return suffix;
  }
  return null;
}

// Two inflected forms of one word usually share most of their beginning.
function sameWord(a, b) {
  if (a === b) return true;
  const longest = Math.max(a.length, b.length);
  if (Math.min(a.length, b.length) < 4) return false;
  let shared = 0;
  while (shared < a.length && a[shared] === b[shared]) shared++;
  return shared >= 4 && shared >= longest * 0.7;
}

/** Splits Markdown at headings, ignoring code fences and comments. */
function blocksOf(markdown) {
  const lines = String(markdown ?? "").replace(/\r\n?/g, "\n")
    .replace(/<!--[\s\S]*?(?:-->|$)/g, comment => comment.replace(/[^\n]/g, ""))
    .split("\n");
  const blocks = [{ line: 1, level: 0, title: "", lines: [] }];
  let fence = null;
  lines.forEach((line, i) => {
    const mark = FENCE.exec(line);
    if (fence) {
      if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) fence = null;
    } else if (mark && !(mark[1][0] === "`" && mark[2].includes("`"))) {
      fence = mark[1];
    } else {
      const heading = HEADING.exec(line);
      if (heading) {
        blocks.push({ line: i + 1, level: heading[1].length, title: unlink(heading[2]).replace(/[*`]/g, "").trim(), lines: [] });
      }
    }
    blocks.at(-1).lines.push(line);
  });
  return blocks.map(block => ({ ...block, text: block.lines.join("\n").trim() }));
}

// The revision is part of the link, so a line in it always means the same entry.
function linkTo({ sourceId, itemId, revisionId }, line) {
  if (!sourceId || !itemId || !revisionId || revisionId.startsWith("ext:")) return null;
  return `nostreka://document/${sourceId}/${itemId}/${revisionId}${line ? "#L" + line : ""}`;
}

/** The entry that a link names in the revision it was read from. */
export function entryAt(name, text, line, spaceId) {
  if (!line) return {};
  if (/^decisions\.md$/i.test(name)) {
    const found = parseDecisions(text, { spaceId, includeSource: true }).decisions.find(decision => decision.line === line);
    if (!found) return {};
    const { markdown: _, section: __, line: ___, ...decision } = found;
    return { decision };
  }
  const heading = blocksOf(text).find(block => block.level && block.line === line);
  return heading ? { anchor: decisionSlug(heading.title), section: { title: heading.title, text: heading.text } } : {};
}

export function decisionEntries(source) {
  const { decisions, unparsed } = parseDecisions(source.text, { includeSource: true });
  const items = unparsed
    // Entry boundaries are unknown, so keep the whole file together instead of guessing.
    ? [{ title: source.title || source.name, text: String(source.text ?? "").trim(), body: String(source.text ?? ""), line: 1, uncertain: true }]
    : decisions.map(({ title, slug, markdown, section, line, documents, confirmation }) => ({
      title, slug, text: markdown, body: markdown, section, line, documents, confirmation,
    }));
  return items.map(item => ({
    ...item,
    digest: contentDigest(item.title, item.section, item.text),
    embedText: [item.section?.length ? item.section.join(" › ") : "", unlink(item.text)].filter(Boolean).join("\n").trim(),
  }));
}

function decisionItems(source) {
  return decisionEntries(source);
}

function descriptionItems(source) {
  const blocks = blocksOf(source.text);
  const title = source.title || blocks.find(block => block.level === 1)?.title || source.name;
  const items = [{ title, text: source.text.trim(), whole: true, line: 1 }];
  let path = [];
  for (const block of blocks) {
    path = path.filter(parent => parent.level < block.level);
    if (block.level > 1) path.push(block);
    const body = (block.level ? block.lines.slice(1) : block.lines).join("\n").trim();
    if (!body) continue;
    items.push({
      title,
      text: block.text,
      body,
      section: path.map(parent => parent.title).filter(Boolean),
      anchor: decisionSlug(block.title),
      line: block.line,
    });
  }
  return items;
}

function load(sources) {
  const docs = new Map();
  for (const source of sources) {
    const text = String(source.text ?? "");
    // The leading number changes whenever the text built from a document changes, since read cursors point into it.
    const key = digest([1, source.owner, source.sourceId, source.space, source.project ?? null, source.name, source.itemId ?? null,
      source.revisionId ?? null, source.kind, text]).slice(0, 12);
    // A file can be listed under several topics. Rank all their labels against the same sections.
    let doc = docs.get(key);
    if (!doc) {
      doc = { key, source: { ...source, text, links: new Set() }, scope: scopeOf(source),
        titles: new Set(), descriptions: new Set() };
      docs.set(key, doc);
    }
    if (source.title) doc.titles.add(source.title);
    if (source.description) doc.descriptions.add(source.description);
    for (const link of source.links ?? []) doc.source.links.add(link);
  }
  const all = [...docs.values()];
  for (const doc of all) {
    const { source } = doc;
    const decisions = source.kind === "decisions";
    doc.items = (decisions ? decisionItems(source) : descriptionItems(source)).map((item, i) => ({
      ...item,
      id: `${doc.key}.${decisions ? i + 1 : i}`,
      kind: decisions ? "decision" : source.kind,
      doc,
      links: new Set(),
    }));
  }
  linkItems(all);
  return all;
}

function linkItems(docs) {
  const join = (a, b) => {
    if (!a || !b || a === b) return;
    a.links.add(b);
    b.links.add(a);
  };
  for (const doc of docs) {
    const nearby = docs.filter(other => other.scope === doc.scope);
    const decisions = nearby.filter(other => other.source.kind === "decisions").flatMap(other => other.items);
    const bySlug = slug => decisions.find(item => item.slug?.toLowerCase() === slug);
    const document = ({ name, anchor }) => {
      const target = nearby.find(other => other.source.kind !== "decisions" && other.source.name.toLowerCase() === name.toLowerCase());
      const sections = target?.items.filter(item => !item.whole) ?? [];
      return sections.find(item => anchor && item.anchor === anchor.toLowerCase()) ?? sections[0];
    };
    const { source } = doc;
    for (const item of doc.items) {
      if (item.whole) continue;
      for (const slug of extractDecisionReferences(item.text, source.name)) join(item, bySlug(slug));
      if (item.kind === "decision") {
        for (const [, , href] of item.text.matchAll(MD_LINK)) {
          if (href.startsWith("#")) join(item, bySlug(href.slice(1).toLowerCase()));
        }
        for (const target of item.documents ?? []) join(item, document(target));
      }
    }
    // Links listed for a document, rather than written in its text, belong to its first section.
    const first = doc.items.find(item => !item.whole);
    for (const href of source.links ?? []) {
      const [name, anchor] = href.replace(/^\.\//, "").split("#");
      if (/(?:^|\/)decisions\.md$/i.test(name) && anchor) join(first, bySlug(anchor.toLowerCase()));
      else if (name) join(first, document({ name, anchor }));
    }
  }
}

function referencesIn(query) {
  return (query.match(/[^\s()<>[\]"'„”`]+/g) ?? []).map(raw => {
    const value = raw.replace(/[.,;:!?]+$/, "");
    try {
      return decodeURIComponent(value).toLowerCase();
    } catch {
      return value.toLowerCase();
    }
  });
}

function isReferenced(item, references, query) {
  const { source } = item.doc;
  const name = source.name.toLowerCase();
  const paths = [name, `${source.space}/${name}`.toLowerCase(), ...(source.project ? [`${source.project}/${name}`.toLowerCase()] : [])];
  const anchor = item.slug ?? item.anchor;
  const title = words(item.title).join(" ");
  const links = [...item.text.matchAll(MD_LINK)].map(match => match[2].toLowerCase());
  return references.some(reference => {
    if (reference === item.id.toLowerCase() || links.includes(reference)) return true;
    if (item.kind !== "decision" && reference === source.itemId?.toLowerCase()) return true;
    const [path, hash] = reference.split("#");
    if (!paths.includes(path)) return false;
    return hash ? hash === anchor?.toLowerCase() : item.kind !== "decision";
  }) || (item.kind === "decision" && title.includes(" ") && ` ${words(query).join(" ")} `.includes(` ${title} `));
}

/** Ranks items by words (BM25 with heavier titles), fuses optional semantic decision lists, then carries matches over links. */
function rank(items, query, semantic) {
  const terms = [...new Set(words(query))].filter(word => word.length > 1 && !STOPWORDS.has(word));
  const references = referencesIn(query);
  const entries = items.map(item => {
    const { source } = item.doc;
    const counts = new Map();
    const add = (value, weight) => {
      for (const word of words(value)) counts.set(word, (counts.get(word) ?? 0) + weight);
    };
    if (item.kind === "decision" || !item.doc.titles.size) add(item.title, 4);
    else for (const title of item.doc.titles) add(title, 4);
    add((item.section ?? []).join(" "), 3);
    if (item.kind !== "decision") add([source.name, ...item.doc.descriptions, ...(source.links ?? [])].join(" "), 2);
    add(unlink(item.body), 1);
    const matches = terms.map(term => {
      let count = 0;
      for (const [word, weight] of counts) if (sameWord(term, word)) count += word === term ? weight : weight * 0.7;
      return count;
    });
    return { item, matches, length: words(item.body).length, score: 0, reason: null, referenced: false };
  });
  const average = entries.reduce((sum, entry) => sum + entry.length, 0) / entries.length || 1;
  const rarity = terms.map((_, t) => {
    const found = entries.filter(entry => entry.matches[t]).length;
    return Math.log(1 + (entries.length - found + 0.5) / (found + 0.5));
  });
  for (const entry of entries) {
    const drag = 1.2 * (0.25 + 0.75 * entry.length / average);
    entry.score = entry.matches.reduce((sum, count, t) => sum + rarity[t] * count * 2.2 / (count + drag), 0);
    if (entry.score) entry.reason = "words";
    if (isReferenced(entry.item, references, query)) {
      entry.referenced = true;
      entry.score += REFERENCE_SCORE;
      entry.reason = "reference";
    }
  }
  const semanticLists = semantic?.used && Array.isArray(semantic.lists) ? semantic.lists : [];
  const descRrf = new Map();
  if (semanticLists.length) {
    const semanticRanks = semanticLists.map(list => {
      const ranks = new Map();
      list.forEach((hit, i) => {
        const key = semanticKeyOf(hit.sourceId, hit.docKey, hit.digest);
        if (!ranks.has(key)) ranks.set(key, i);
      });
      return ranks;
    });
    const wordDecisions = entries
      .filter(entry => entry.item.kind === "decision" && (entry.score - (entry.referenced ? REFERENCE_SCORE : 0)) > 0)
      .sort((a, b) => (b.score - (b.referenced ? REFERENCE_SCORE : 0)) - (a.score - (a.referenced ? REFERENCE_SCORE : 0)));
    const wordRank = new Map(wordDecisions.map((entry, i) => [entry, i]));
    const wordDescriptions = entries
      .filter(entry => entry.item.kind !== "decision" && entry.score > 0)
      .sort((a, b) => b.score - a.score);
    wordDescriptions.forEach((entry, i) =>
      descRrf.set(entry.item, (entry.referenced ? REFERENCE_SCORE : 0) + 1 / (RRF_K + i + 1)));

    for (const entry of entries) {
      if (entry.item.kind !== "decision") continue;
      const { source } = entry.item.doc;
      const key = semanticKeyOf(source.sourceId ?? source.space, DECISIONS_DOC_KEY, entry.item.digest);
      const hasWords = wordRank.has(entry);
      let fused = hasWords ? 1 / (RRF_K + wordRank.get(entry) + 1) : 0;
      let hasSemantic = false;
      for (const ranks of semanticRanks) {
        if (!ranks.has(key)) continue;
        fused += 1 / (RRF_K + ranks.get(key) + 1);
        hasSemantic = true;
      }
      if (entry.referenced) fused += REFERENCE_SCORE;
      entry.score = fused;
      entry.reason = entry.referenced ? "reference"
        : hasWords && hasSemantic ? "words+semantic"
        : hasSemantic ? "semantic"
        : hasWords ? "words" : null;
    }
  }
  const direct = new Map(entries.map(entry => [entry.item, entry.score]));
  for (const entry of entries) {
    const linked = Math.max(0, ...[...entry.item.links].map(other => {
      if (semanticLists.length && entry.item.kind === "decision" && other.kind !== "decision") {
        return descRrf.get(other) ?? 0;
      }
      return direct.get(other) ?? 0;
    }));
    if (!linked) continue;
    entry.score += linked * LINK_WEIGHT;
    entry.reason ??= "link";
  }
  return entries.filter(entry => entry.score > 0).sort((a, b) => b.score - a.score);
}

/** Takes the best entry of each group first, then fills up by rank. */
function pickAcross(ranked, limit, groupOf) {
  const seen = new Set();
  const best = ranked.filter(entry => {
    const group = groupOf(entry.item);
    return !seen.has(group) && seen.add(group);
  });
  const picked = new Set(best.slice(0, limit));
  for (const entry of ranked) {
    if (picked.size >= limit) break;
    picked.add(entry);
  }
  return ranked.filter(entry => picked.has(entry));
}

function describe(item) {
  const { source, key } = item.doc;
  const link = linkTo(source, item.whole || item.uncertain ? undefined : item.line);
  return {
    id: item.id,
    kind: item.kind,
    title: item.title,
    ...(item.section?.length ? { section: item.section.join(" › ") } : {}),
    space: source.space,
    ...(source.project ? { project: source.project } : {}),
    document: source.name,
    ...(source.itemId ? { itemId: source.itemId } : {}),
    revisionId: source.revisionId,
    ...(link ? { link } : {}),
    ...(item.line ? { line: item.line } : {}),
    ...(item.kind === "decision" ? {} : { documentId: `${key}.0` }),
    ...(item.uncertain ? { uncertain: true } : {}),
    ...(item.confirmation?.length ? { confirmation: item.confirmation } : {}),
    ...(item.links.size ? { related: [...item.links].map(({ id, kind, title }) => ({ id, kind, title })) } : {}),
  };
}

// Ends a part at a paragraph, line or word, unless that would waste more than half of the space.
function cutAt(text, from, size) {
  const limit = from + size;
  if (limit >= text.length) return text.length;
  for (const separator of ["\n\n", "\n", " "]) {
    const at = text.lastIndexOf(separator, limit - separator.length);
    if (at > from + size / 2) return at + separator.length;
  }
  return /[\uD800-\uDBFF]/.test(text[limit - 1]) ? limit - 1 : limit;
}

const readCursor = (items, offset = 0) => (items.length ? `r:${offset}:${items.map(item => item.id).join(",")}` : null);

/** Returns whole items while they fit. Only an item too long for a response of its own is split. */
function readItems(items, offset) {
  const results = [];
  let room = READ_CHARS;
  for (let i = 0; i < items.length; i++) {
    const { text } = items[i];
    const from = i === 0 ? offset : 0;
    const left = text.length - from;
    if (left > room && results.length) return { results, cursor: readCursor(items.slice(i)) };
    const to = cutAt(text, from, room);
    const complete = from === 0 && to === text.length;
    results.push({
      ...describe(items[i]),
      complete,
      ...(complete ? {} : { part: { from, to, length: text.length, end: to === text.length } }),
      text: text.slice(from, to),
    });
    if (to < text.length) return { results, cursor: readCursor(items.slice(i), to) };
    room -= to - from;
  }
  return { results, cursor: null };
}

function buildIndex(docs, revision, page) {
  const lists = docs.filter(doc => doc.source.kind === "decisions" && doc.items.length);
  const total = lists.reduce((sum, doc) => sum + doc.items.length, 0);
  const longest = Math.max(1, ...lists.map(doc => doc.items.length));

  // With several pages, each takes every n-th entry of every list. Even the first page then
  // spans all scopes and all parts of a long list, and the pages together show each entry once.
  const groupsOn = (number, pages) => lists.map(doc => {
    const { source } = doc;
    const sections = new Map();
    for (const { section } of doc.items) if (section?.[0]) sections.set(section[0], (sections.get(section[0]) ?? 0) + 1);
    return {
      space: source.space,
      ...(source.project ? { project: source.project } : {}),
      document: source.name,
      revisionId: source.revisionId,
      total: doc.items.length,
      ...(pages > 1 && number === 0 && sections.size
        ? { sections: [...sections].map(([title, count]) => ({ title, count })) } : {}),
      entries: doc.items.filter((_, i) => i % pages === number).map(({ id, title }) => ({ id, title })),
    };
  }).filter(group => group.entries.length);
  // Count each title once per pass even when a large book needs hundreds of pages.
  const sizes = lists.map(doc => doc.items.map(({ id, title }) => JSON.stringify({ id, title }).length + 1));
  let pages = 1;
  while (pages < longest) {
    const lengths = new Array(pages).fill(0);
    for (const list of sizes) list.forEach((size, i) => { lengths[i % pages] += size; });
    const largest = lengths.reduce((max, length) => Math.max(max, length), 0);
    if (largest <= INDEX_CHARS) break;
    pages = Math.min(longest, Math.ceil(pages * largest / INDEX_CHARS));
  }
  if (page >= pages) return null;
  const sources = groupsOn(page, pages);
  const shown = sources.reduce((sum, group) => sum + group.entries.length, 0);
  return {
    revision,
    total,
    omitted: total - shown,
    page: page + 1,
    pages,
    cursor: page + 1 < pages ? `i:${revision}:${page + 1}` : null,
    sources,
  };
}

/**
 * Lists, finds or opens decisions and descriptions. Precedence: cursor, ids, query, then the index alone.
 * `sources` must contain only documents the reader may see now, in the order they should be listed.
 * `whole` reads all of them from the beginning.
 */
export function selectContext({ sources = [], membership, query, ids, cursor, revision, semantic, whole } = {}) {
  const docs = load(sources);
  const current = digest([membership, ...docs.filter(doc => doc.source.kind === "decisions").map(doc => doc.key)]).slice(0, 12);
  const changed = Boolean(revision) && revision !== current;
  const fullIndex = () => ({ ...buildIndex(docs, current, 0), ...(changed ? { changed: true } : {}) });
  const result = fields => ({ status: "ok", semantic: false, index: { revision: current }, decisions: [], descriptions: [], cursor: null, ...fields });

  let wanted = ids?.length ? [...new Set(ids)] : whole ? docs.map(doc => doc.items[0].id) : null;
  let offset = 0;
  if (cursor) {
    const list = /^i:([\w-]+):(\d+)$/.exec(cursor);
    const read = /^r:(\d+):(.+)$/.exec(cursor);
    const index = list?.[1] === current ? buildIndex(docs, current, Number(list[2])) : null;
    if (index) return result({ index });
    if (!read) return result({ status: "stale", index: fullIndex() });
    offset = Number(read[1]);
    wanted = [...new Set(read[2].split(","))];
  }

  if (wanted) {
    const byId = new Map(docs.flatMap(doc => doc.items).map(item => [item.id, item]));
    const items = wanted.map(id => byId.get(id)).filter(Boolean);
    const staleIds = wanted.filter(id => !byId.has(id));
    const start = byId.get(wanted[0]);
    if (!start) offset = 0;
    else if (offset && offset >= start.text.length) return result({ status: "stale", staleIds: [wanted[0]], index: fullIndex() });
    const { results, cursor: next } = readItems(items, offset);
    return result({
      ...(staleIds.length ? { status: "stale", staleIds } : {}),
      ...(staleIds.length || changed ? { index: fullIndex() } : {}),
      decisions: results.filter(item => item.kind === "decision"),
      descriptions: results.filter(item => item.kind !== "decision"),
      cursor: next,
    });
  }

  const index = revision === current ? { revision: current, unchanged: true } : fullIndex();
  const question = typeof query === "string" ? query.trim() : "";
  if (!question) return result({ index });

  // Ranked separately, so that many descriptions cannot push decisions out.
  const itemsOf = decisions => docs.filter(doc => (doc.source.kind === "decisions") === decisions)
    .flatMap(doc => doc.items).filter(item => !item.whole);
  const semanticUsed = Boolean(semantic?.used);
  const ranked = rank([...itemsOf(true), ...itemsOf(false)], question, semantic);
  const decisions = ranked.filter(({ item }) => item.kind === "decision");
  const seen = new Set();
  const descriptions = ranked.filter(({ item }) => item.kind !== "decision" && !seen.has(item.doc) && seen.add(item.doc));
  if (!decisions.length && !descriptions.length) return result({ status: "no_match", semantic: semanticUsed, index });

  const pickedDecisions = pickAcross(decisions, MAX_DECISIONS, item => item.doc.scope);
  // For a short follow-up with a topic hint, guarantee the top bare-question hit a slot so a wrong topic cannot crowd it out.
  const bareTop = semantic?.used && semantic.lists?.length > 1 ? semantic.lists[1]?.[0] : null;
  if (bareTop) {
    const bareKey = semanticKeyOf(bareTop.sourceId, bareTop.docKey, bareTop.digest);
    const bareEntry = decisions.find(({ item }) => semanticKeyOf(
      item.doc.source.sourceId ?? item.doc.source.space,
      DECISIONS_DOC_KEY,
      item.digest,
    ) === bareKey);
    if (bareEntry && !pickedDecisions.includes(bareEntry)) {
      if (pickedDecisions.length < MAX_DECISIONS) {
        pickedDecisions.push(bareEntry);
      } else {
        const replaceAt = pickedDecisions.findLastIndex(entry => entry.reason !== "reference");
        if (replaceAt !== -1) pickedDecisions[replaceAt] = bareEntry;
      }
    }
  }
  const pickedDescriptions = descriptions.slice(0, MAX_DESCRIPTIONS);
  const unread = [];
  const present = (entries, budget) => {
    let room = budget;
    return entries.map(({ item, reason }) => {
      const complete = item.text.length <= room;
      if (complete) room -= item.text.length;
      else unread.push(item);
      return {
        ...describe(item),
        reason,
        complete,
        ...(complete ? { text: item.text } : { excerpt: item.text.slice(0, cutAt(item.text, 0, EXCERPT_CHARS)).trim() + "…" }),
      };
    });
  };
  const shown = new Set([...pickedDecisions, ...pickedDescriptions]);
  return result({
    semantic: semanticUsed,
    index,
    decisions: present(pickedDecisions, DECISION_CHARS),
    descriptions: present(pickedDescriptions, DESCRIPTION_CHARS),
    matches: { decisions: decisions.length, descriptions: descriptions.length },
    more: [...decisions, ...descriptions].filter(entry => !shown.has(entry)).slice(0, MAX_MORE)
      .map(({ item: { id, kind, title } }) => ({ id, kind, title })),
    cursor: readCursor(unread),
  });
}
