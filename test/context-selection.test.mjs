// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { decisionEntries, extractBareFollowUp, selectContext } from "../tet/context-selection.mjs";

const decisions = (text, extra = {}) => ({
  space: "sp-1", name: "decisions.md", itemId: "item-d", revisionId: "r1", kind: "decisions", text, ...extra,
});
const description = (name, text, extra = {}) => ({
  space: "sp-1", name, itemId: `item-${name}`, revisionId: "r1", kind: "description", text, ...extra,
});
const idsIn = index => index.sources.flatMap(source => source.entries.map(entry => entry.id));
const titles = list => list.map(item => item.title);

const GARDEN = `# Decisions

**Water the garden in the evening.** Less water evaporates.

Exceptions: seedlings get water in the morning.

**Keep tools in the shed.** Nobody has to look for them.

**Paint the fence green.** It matches the gate.
`;

function longList(count, { sections = 0 } = {}) {
  return Array.from({ length: count }, (_, i) => {
    const heading = sections && i % Math.ceil(count / sections) === 0 ? `## Part ${i / Math.ceil(count / sections) + 1}\n\n` : "";
    return `${heading}**Rule number ${i + 1} about ordinary garden work.** Text ${i + 1}.\n`;
  }).join("\n");
}

test("a small index is complete, keeps source order and separates scopes with the same name", () => {
  const { status, index, decisions: found } = selectContext({ sources: [
    decisions(GARDEN),
    decisions("**Use the blue gate.** For deliveries.\n", { project: "garden", itemId: "item-p" }),
    decisions("**Use the red gate.** For visitors.\n", { space: "sp-2", project: "garden", itemId: "item-q" }),
  ] });
  assert.equal(status, "ok");
  assert.deepEqual(found, []);
  assert.deepEqual(index.sources.map(source => [source.space, source.project, source.total]),
    [["sp-1", undefined, 3], ["sp-1", "garden", 1], ["sp-2", "garden", 1]]);
  assert.deepEqual(titles(index.sources[0].entries),
    ["Water the garden in the evening", "Keep tools in the shed", "Paint the fence green"]);
  assert.equal(index.total, 5);
  assert.equal(index.omitted, 0);
  assert.equal(index.cursor, null);
  assert.equal(new Set(idsIn(index)).size, 5);
});

test("a query returns full entries with their conditions, and descriptions separately", () => {
  const result = selectContext({ query: "watering the garden", sources: [
    decisions(GARDEN),
    description("garden.md", "# Garden\n\nAn overview.\n\n## Watering\n\nThe hose is by the gate.\n\n## Paths\n\nGravel.\n"),
    description("season.md", "# Season\n\nWatering starts in May.\n", { kind: "plan" }),
  ] });
  assert.equal(result.status, "ok");
  const [first] = result.decisions;
  assert.equal(first.title, "Water the garden in the evening");
  assert.equal(first.complete, true);
  assert.equal(first.reason, "words");
  assert.match(first.text, /seedlings get water in the morning/);
  assert.deepEqual([first.document, first.revisionId, first.itemId, first.line], ["decisions.md", "r1", "item-d", 3]);
  assert.deepEqual(result.descriptions.map(item => [item.document, item.kind]).sort(),
    [["garden.md", "description"], ["season.md", "plan"]]);
  const garden = result.descriptions.find(item => item.document === "garden.md");
  assert.equal(garden.section, "Watering");
  const whole = selectContext({ sources: [description("garden.md", "# Garden\n\nAn overview.\n\n## Watering\n\nThe hose is by the gate.\n\n## Paths\n\nGravel.\n")], ids: [garden.documentId] });
  assert.match(whole.descriptions[0].text, /overview[\s\S]*Gravel/);
});

test("words match across Polish inflection and missing diacritics, and common words alone match nothing", () => {
  const sources = [decisions("**Powiadomienia na telefonie są ciche.** Bez dźwięku.\n\n**Raport ma jedną stronę.** Krótko.\n")];
  assert.deepEqual(titles(selectContext({ sources, query: "powiadomien w telefonach" }).decisions), ["Powiadomienia na telefonie są ciche"]);
  assert.deepEqual(titles(selectContext({ sources, query: "dzwieku" }).decisions), ["Powiadomienia na telefonie są ciche"]);
  for (const query of ["bicycle", "czy to jest na"]) {
    const none = selectContext({ sources, query });
    assert.equal(none.status, "no_match");
    assert.equal(none.index.total, 2);
  }
});

test("every page of a long index spans the list, and the pages show each entry once", () => {
  const sources = [
    decisions("**Shared rule.** Applies everywhere.\n"),
    decisions(longList(300, { sections: 3 }), { project: "garden", itemId: "item-p" }),
  ];
  let { index } = selectContext({ sources });
  assert.ok(index.pages > 1);
  assert.deepEqual(index.sources[1].sections, [1, 2, 3].map(n => ({ title: `Part ${n}`, count: 100 })));
  assert.deepEqual(titles(index.sources[0].entries), ["Shared rule"]);
  const numbers = index.sources[1].entries.map(entry => Number(/number (\d+)/.exec(entry.title)[1]));
  assert.deepEqual(numbers, [...numbers].sort((a, b) => a - b));
  assert.ok(numbers[0] <= 100 && numbers.at(-1) > 200);
  assert.equal(index.omitted, index.total - idsIn(index).length);

  const seen = [...idsIn(index)];
  while (index.cursor) {
    const next = selectContext({ sources, cursor: index.cursor });
    assert.equal(next.status, "ok");
    index = next.index;
    seen.push(...idsIn(index));
  }
  assert.equal(seen.length, 301);
  assert.equal(new Set(seen).size, 301);
});

test("search and opening reach entries outside the visible page and the top results", () => {
  const sources = [decisions(`${longList(300)}\n**Lock the greenhouse at night.** Because of frost.\n`)];
  const found = selectContext({ sources, query: "greenhouse" });
  assert.deepEqual(titles(found.decisions), ["Lock the greenhouse at night"]);

  const many = selectContext({ sources, query: "ordinary work" });
  assert.equal(many.decisions.length, 3);
  assert.equal(many.matches.decisions, 300);
  assert.equal(many.more.length, 10);
  const ids = many.more.map(item => item.id);
  const opened = selectContext({ sources, ids });
  assert.deepEqual(opened.decisions.map(item => item.id), ids);
  assert.ok(opened.decisions.every(item => item.complete && item.text));
  assert.equal(opened.index.sources, undefined);
});

test("each scope with a match keeps a place among the full decisions", () => {
  const strong = Array.from({ length: 5 }, (_, i) => `**Ladder storage ${i}.** Ladder ladder.\n`).join("\n");
  const result = selectContext({ query: "ladder storage", sources: [
    decisions(`${GARDEN}\n**Check equipment yearly.** This includes every ladder.\n`),
    decisions(strong, { project: "garden", itemId: "item-p" }),
  ] });
  assert.equal(result.decisions.length, 3);
  assert.ok(titles(result.decisions).includes("Check equipment yearly"));
});

test("text under a grouping heading travels with the entries below it only", () => {
  const sources = [decisions(`# Decisions

## Winter

These rules apply only when it freezes.

**Applies to:** the back garden.

**Cover the roses.** Use straw.

## Summer

**Trim the hedge.** Once a month.

## Proposals

**Sell the mower.** Only an idea.
`)];
  const { index } = selectContext({ sources });
  const { decisions: opened } = selectContext({ sources, ids: idsIn(index) });
  assert.deepEqual(titles(opened), ["Cover the roses", "Trim the hedge"]);
  assert.match(opened[0].text, /only when it freezes[\s\S]*the back garden[\s\S]*Use straw/);
  assert.equal(opened[0].section, "Winter");
  assert.doesNotMatch(opened[1].text, /freezes/);
  assert.equal(selectContext({ sources, query: "mower" }).status, "no_match");
});

test("a file without recognizable entries stays whole and is marked uncertain", () => {
  const result = selectContext({ sources: [decisions("# Notes\n\nThe gate stays closed at night.\n")], query: "gate" });
  assert.equal(result.decisions[0].uncertain, true);
  assert.match(result.decisions[0].text, /closed at night/);
});

test("links bring in related decisions and descriptions in both directions", () => {
  const sources = [
    decisions(`**[Close the gate at dusk](gate.md).** Every day.

**Deliveries may arrive late.** An exception to [this rule](#close-the-gate-at-dusk).

**Feed the birds.** In winter.
`),
    description("gate.md", "# Entrance\n\nThe latch is on the left.\n"),
  ];
  const result = selectContext({ sources, query: "dusk" });
  assert.deepEqual(result.decisions.map(item => [item.title, item.reason]),
    [["Close the gate at dusk", "words"], ["Deliveries may arrive late", "link"]]);
  assert.deepEqual(result.descriptions.map(item => [item.document, item.reason]), [["gate.md", "link"]]);
  assert.deepEqual(titles(result.decisions[0].related).sort(), ["Deliveries may arrive late", "Entrance"]);

  const listed = selectContext({ query: "birds", sources: [
    sources[0], description("feeder.md", "# Feeder\n\nOn the oak.\n", { links: ["decisions.md#feed-the-birds"] }),
  ] });
  assert.deepEqual(listed.descriptions.map(item => item.document), ["feeder.md"]);
});

test("an explicit reference comes first, whatever the other words say", () => {
  const sources = [decisions(GARDEN), description("notes/fence.md", "# Posts\n\nOak posts.\n"), description("tools.md", "# Tools\n\nShed and tools.\n")];
  const bySlug = selectContext({ sources, query: "tools in the shed, see decisions.md#paint-the-fence-green." });
  assert.deepEqual([bySlug.decisions[0].title, bySlug.decisions[0].reason], ["Paint the fence green", "reference"]);
  const byPath = selectContext({ sources, query: "tools (notes/fence.md)" });
  assert.deepEqual([byPath.descriptions[0].document, byPath.descriptions[0].reason], ["notes/fence.md", "reference"]);
});

test("a long entry is never shown as complete and can be read to an explicit end", () => {
  const body = Array.from({ length: 900 }, (_, i) => `Sentence ${i} about the pond 🐟.`).join(" ");
  const sources = [decisions(`**Clean the pond.** ${body}\n\nExceptions: not in spring.\n\n${GARDEN.replace("# Decisions\n\n", "")}`)];
  const hit = selectContext({ sources, query: "pond" });
  assert.equal(hit.decisions[0].complete, false);
  assert.equal(hit.decisions[0].text, undefined);
  assert.ok(hit.cursor);

  const ids = idsIn(hit.index);
  let page = selectContext({ sources, ids });
  let text = "";
  const rest = [];
  for (let guard = 0; guard < 20; guard++) {
    for (const item of page.decisions) {
      if (item.id !== ids[0]) { rest.push(item.id); continue; }
      assert.equal(item.complete, false);
      assert.equal(item.part.from, text.length);
      text += item.text;
      assert.equal(item.part.end, text.length === item.part.length);
    }
    if (!page.cursor) break;
    page = selectContext({ sources, cursor: page.cursor });
    assert.equal(page.status, "ok");
  }
  assert.equal(page.cursor, null);
  assert.ok(text.includes(body));
  assert.match(text, /not in spring\.$/);
  assert.deepEqual(rest, ids.slice(1));
});

test("ids and cursors go stale when text, revision, document or scope changes, and never open another entry", () => {
  const source = decisions(longList(300), { project: "garden" });
  const { index } = selectContext({ sources: [source] });
  const [id] = idsIn(index);
  const read = selectContext({ sources: [source], ids: idsIn(index).concat(idsIn(selectContext({ sources: [source], cursor: index.cursor }).index)) });
  const variants = {
    text: { text: source.text.replace("Text 1.", "Text one.") },
    revision: { revisionId: "r2" },
    document: { itemId: "item-new" },
    space: { space: "sp-2" },
    project: { project: "orchard" },
  };
  for (const [what, change] of Object.entries(variants)) {
    const sources = [{ ...source, ...change }];
    const opened = selectContext({ sources, ids: [id] });
    assert.equal(opened.status, "stale", what);
    assert.deepEqual(opened.staleIds, [id], what);
    assert.deepEqual(opened.decisions, [], what);
    assert.equal(opened.index.total, 300, what);
    assert.equal(selectContext({ sources, cursor: index.cursor }).status, "stale", what);
    assert.equal(selectContext({ sources, cursor: `r:5:${id}` }).status, "stale", what);
  }
  assert.equal(read.status, "ok");
  for (const cursor of ["nonsense", `i:${index.revision}:999`, `r:99999:${id}`]) {
    assert.equal(selectContext({ sources: [source], cursor }).status, "stale", cursor);
  }
});

test("a change elsewhere leaves other ids valid, and valid ids still open next to stale ones", () => {
  const shared = decisions(GARDEN);
  const project = decisions("**Use the blue gate.** For deliveries.\n", { project: "garden", itemId: "item-p" });
  const [a, , , b] = idsIn(selectContext({ sources: [shared, project] }).index);
  const mixed = selectContext({ sources: [shared, { ...project, revisionId: "r2" }], ids: [b, a] });
  assert.equal(mixed.status, "stale");
  assert.deepEqual(mixed.staleIds, [b]);
  assert.deepEqual(mixed.decisions.map(item => item.id), [a]);
  assert.equal(selectContext({ sources: [shared], ids: [a] }).status, "ok");
});

test("a known index revision skips the list until a decision source changes", () => {
  const source = decisions(GARDEN);
  const { index: { revision } } = selectContext({ sources: [source] });
  const same = selectContext({ sources: [source, description("a.md", "# A\n\nNew.\n")], revision, query: "fence" });
  assert.deepEqual(same.index, { revision, unchanged: true });
  assert.equal(same.decisions[0].title, "Paint the fence green");
  const edited = { ...source, text: GARDEN.replace("matches the gate", "matches the door") };
  for (const request of [{}, { ids: idsIn(selectContext({ sources: [edited] }).index) }]) {
    const next = selectContext({ sources: [edited], revision, ...request });
    assert.equal(next.status, "ok");
    assert.equal(next.index.changed, true);
    assert.equal(next.index.total, 3);
    assert.notEqual(next.index.revision, revision);
  }
});

test("empty sources and results are plain JSON", () => {
  assert.equal(selectContext({ sources: [] }).status, "ok");
  assert.equal(selectContext({ sources: [], query: "gate" }).status, "no_match");
  const result = selectContext({ sources: [decisions(GARDEN)], query: "fence" });
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
});

test("nested history and drafts subtrees are excluded from heading decisions while keeping current subsections and line numbers", () => {
  const md = `# Decisions

## Gate

Close the gate at 22:00.

### History

Previously closed at 20:15 (old curfew).

#### 2024

Earlier at 19:45.

### Exceptions

Deliveries may arrive until 23:00.

### Drafts

Maybe switch to an automatic latch.

## Shed

Lock the shed at dusk.
`;
  const sources = [decisions(md)];
  const { index } = selectContext({ sources });
  const ids = idsIn(index);
  assert.deepEqual(titles(index.sources[0].entries), ["Gate", "Shed"]);

  for (const excludedQuery of ["curfew", "20:15", "19:45", "automatic latch"]) {
    assert.equal(selectContext({ sources, query: excludedQuery }).status, "no_match", excludedQuery);
  }

  for (const activeQuery of ["22:00", "deliveries"]) {
    const found = selectContext({ sources, query: activeQuery });
    assert.equal(found.status, "ok", activeQuery);
    assert.deepEqual(titles(found.decisions), ["Gate"]);
    assert.equal(found.decisions[0].line, 3);
    assert.match(found.decisions[0].text, /Close the gate at 22:00[\s\S]*### Exceptions[\s\S]*Deliveries may arrive until 23:00/);
    assert.doesNotMatch(found.decisions[0].text, /History|20:15|curfew|19:45|Drafts|automatic latch/);
  }

  const opened = selectContext({ sources, ids });
  assert.equal(opened.status, "ok");
  assert.deepEqual(opened.decisions.map(item => [item.title, item.line]), [["Gate", 3], ["Shed", 23]]);
  assert.match(opened.decisions[0].text, /### Exceptions[\s\S]*Deliveries may arrive until 23:00/);
  assert.doesNotMatch(opened.decisions[0].text, /History|20:15|curfew|19:45|Drafts|automatic latch/);
});

test("a document attached to multiple current topics ranks with all titles and descriptions and is returned once in either order", () => {
  const body = "# Garden\n\n## Care\n\nBasic seasonal notes.\n";
  const watering = description("garden.md", body, { title: "Watering", description: "Evening hose schedule" });
  const frost = description("garden.md", body, { title: "Frost protection", description: "Winter straw covers" });

  for (const sources of [[watering, frost], [frost, watering]]) {
    for (const query of ["watering", "evening hose", "frost protection", "winter straw", "watering frost"]) {
      const result = selectContext({ sources, query });
      assert.equal(result.status, "ok", query);
      assert.equal(result.descriptions.length, 1, query);
      assert.equal(result.matches.descriptions, 1, query);
      assert.equal(result.descriptions[0].document, "garden.md", query);
    }
  }
});

test("extractBareFollowUp splits topic-prefixed and context-suffixed short follow-ups without splitting ordinary queries", () => {
  assert.equal(extractBareFollowUp("Garden fence: a na telefonie?"), "a na telefonie?");
  assert.equal(extractBareFollowUp("Link expiry — what about mobile?"), "what about mobile?");
  assert.equal(extractBareFollowUp("Public preview\nA na telefonie?"), "A na telefonie?");
  assert.equal(extractBareFollowUp("A na telefonie? (kontekst: ogrodzenie)"), "A na telefonie?");
  assert.equal(extractBareFollowUp("A na telefonie? — temat ogrodzenie"), "A na telefonie?");
  assert.equal(extractBareFollowUp("Kiedy wygasa link? A na telefonie?"), "A na telefonie?");
  assert.equal(extractBareFollowUp("Where do guests pick up a pass? And on mobile?"), "And on mobile?");
  assert.equal(extractBareFollowUp("Kiedy wygasa link?\nA na telefonie?"), "A na telefonie?");
  assert.equal(extractBareFollowUp("Kiedy wygasa podgląd aplikacji?"), null);
  assert.equal(extractBareFollowUp("See https://example.com/guide for rules"), null);
});

test("semantic decision lists fuse with words, keep explicit references first, protect short follow-ups and separate descriptions", () => {
  const md = `# Decisions

**Water the garden in the evening.** Less water evaporates.

**Keep tools in the shed.** Nobody has to look for them.

**Paint the fence green.** It matches the gate.

**Mute phone alerts overnight.** Quiet hours run from 22:00 to 07:00.
`;
  const decSource = decisions(md, { sourceId: "sp-1" });
  const descSource = description("fence.md", "# Fence\n\nGreen paint for the garden fence.\n", { sourceId: "sp-1" });
  const entries = decisionEntries(decSource);
  const byTitle = title => entries.find(e => e.title === title);
  const hit = (title, score) => ({ sourceId: "sp-1", docKey: "decisions.md", digest: byTitle(title).digest, score });

  // Colloquial Polish query with zero word overlap matches English decision via semantics, keeping semantic: true.
  const crossLang = selectContext({
    sources: [decSource, descSource],
    query: "czy w nocy powiadomienia brzęczą?",
    semantic: { used: true, lists: [[hit("Mute phone alerts overnight", 0.91)]] },
  });
  assert.equal(crossLang.status, "ok");
  assert.equal(crossLang.semantic, true);
  assert.deepEqual(crossLang.decisions.map(d => [d.title, d.reason]), [["Mute phone alerts overnight", "semantic"]]);
  assert.deepEqual(crossLang.descriptions, []);

  // Short follow-up with a misleading topic: bare-question semantic list still surfaces the right decision in top 3.
  const followUp = selectContext({
    sources: [decSource, descSource],
    query: "Paint the fence green, water the garden, keep tools in the shed: a na telefonie?",
    semantic: {
      used: true,
      lists: [
        [hit("Paint the fence green", 0.88), hit("Water the garden in the evening", 0.72), hit("Keep tools in the shed", 0.65)],
        [hit("Mute phone alerts overnight", 0.93)],
      ],
    },
  });
  assert.equal(followUp.semantic, true);
  assert.ok(titles(followUp.decisions).includes("Mute phone alerts overnight"));
  assert.equal(followUp.descriptions[0].document, "fence.md");

  // Explicit reference stays #1 ahead of semantic hits.
  const explicit = selectContext({
    sources: [decSource],
    query: "nocna cisza, patrz decisions.md#keep-tools-in-the-shed",
    semantic: { used: true, lists: [[hit("Mute phone alerts overnight", 0.95)]] },
  });
  assert.deepEqual(explicit.decisions.map(d => [d.title, d.reason]), [
    ["Keep tools in the shed", "reference"],
    ["Mute phone alerts overnight", "semantic"],
  ]);

  // Reading by ids reports semantic: false.
  const opened = selectContext({
    sources: [decSource],
    ids: [explicit.decisions[0].id],
    semantic: { used: true, lists: [[hit("Mute phone alerts overnight", 0.95)]] },
  });
  assert.equal(opened.semantic, false);

  // Explicitly referencing a description carries REFERENCE_SCORE to its linked decision even when absent from semantic hits.
  const guide = description("guide.md", "# Guide\n\nSee [decisions.md#water-the-garden-in-the-evening](decisions.md#water-the-garden-in-the-evening).\n", { sourceId: "sp-1" });
  const fromGuide = selectContext({
    sources: [decSource, guide],
    query: "co ustalono w guide.md",
    semantic: {
      used: true,
      lists: [[
        hit("Mute phone alerts overnight", 0.95),
        hit("Paint the fence green", 0.90),
        hit("Keep tools in the shed", 0.85),
      ]],
    },
  });
  assert.equal(fromGuide.semantic, true);
  assert.equal(fromGuide.descriptions[0].document, "guide.md");
  assert.equal(fromGuide.descriptions[0].reason, "reference");
  assert.deepEqual([fromGuide.decisions[0].title, fromGuide.decisions[0].reason], ["Water the garden in the evening", "link"]);
});
