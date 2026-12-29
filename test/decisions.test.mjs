// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { parseDecisions, extractDecisionReferences, createSpaceDecisions } from "../tet/decisions.mjs";

test("parseDecisions parses bold-lead entries, follow-on paragraphs, and keeps 'proposal' in prose", () => {
  const md = `# Project decisions

Introductory paragraph before any decision is ignored.

**[Put every setting on one page](settings.md).** Decided on 23 December 2026 to keep one Settings page. [Confirmed in thread](t3-thread://v1/abc-123).

A follow-on paragraph belongs to the same decision and mentions a proposal in prose without excluding it.

**Legacy decision without attribution.** Existing entries remain in force even without a known confirmation source.
`;
  const { decisions, excludedCount, unparsed } = parseDecisions(md, { spaceId: "proj-a" });
  assert.equal(unparsed, false);
  assert.equal(excludedCount, 0);
  assert.equal(decisions.length, 2);

  assert.equal(decisions[0].spaceId, "proj-a");
  assert.equal(decisions[0].title, "Put every setting on one page");
  assert.equal(decisions[0].slug, "put-every-setting-on-one-page");
  assert.match(decisions[0].text, /follow-on paragraph/);
  assert.deepEqual(decisions[0].confirmation, [{ label: "Confirmed in thread", href: "t3-thread://v1/abc-123" }]);
  assert.deepEqual(decisions[0].documents, [{ name: "settings.md" }]);

  assert.equal(decisions[1].title, "Legacy decision without attribution");
  assert.equal(decisions[1].slug, "legacy-decision-without-attribution");
  assert.deepEqual(decisions[1].confirmation, []);
  assert.deepEqual(decisions[1].documents, []);
});

test("parseDecisions supports heading entries, EN/PL fields, duplicate slugs, and excludes proposals", () => {
  const md = `# Decisions

## Keep export on the report page
The export button stays on this one page.

Applies to: report views in the main app.
Exceptions: the print view has its own button.
Why: people look for it there.
Confirmed: [Conversation, 28 December](t3-thread://v1/dec-1)

## Keep export on the report page
Second entry with the same title gets a numeric suffix.

Zakres: widok mobilny.
Wyjątki: brak na ekranie druku.
Powód: spójność między klientami.
Potwierdzenie: [Zadanie](nostreka://task/01M9Z1FM0W3F4Z70075BM0XTJJ)
Status: custom-review-note

## Proposal: Switch to tabs
This is only a proposal by title.

## Propozycja: Usunąć eksport
Polska propozycja w tytule.

## Superseded rule
Old rule replaced later.
Status: superseded

## Proposals

### Agent idea one
Not yet confirmed by the person.

## Propozycje

**Bold proposal under Propozycje heading.** Also excluded.

## Active after proposals
This heading resets the proposals section and is active again.
`;
  const { decisions, excludedCount, unparsed } = parseDecisions(md);
  assert.equal(unparsed, false);
  assert.equal(excludedCount, 5);
  assert.equal(decisions.length, 3);

  assert.equal(decisions[0].slug, "keep-export-on-the-report-page");
  assert.equal(decisions[0].conditions, "report views in the main app.");
  assert.equal(decisions[0].exceptions, "the print view has its own button.");
  assert.equal(decisions[0].reason, "people look for it there.");
  assert.deepEqual(decisions[0].confirmation, [{ label: "Conversation, 28 December", href: "t3-thread://v1/dec-1" }]);
  assert.doesNotMatch(decisions[0].text, /Exceptions:/);

  assert.equal(decisions[1].slug, "keep-export-on-the-report-page-1");
  assert.equal(decisions[1].conditions, "widok mobilny.");
  assert.equal(decisions[1].exceptions, "brak na ekranie druku.");
  assert.equal(decisions[1].reason, "spójność między klientami.");
  assert.equal(decisions[1].status, "custom-review-note");
  assert.deepEqual(decisions[1].confirmation, [{ label: "Zadanie", href: "nostreka://task/01M9Z1FM0W3F4Z70075BM0XTJJ" }]);

  assert.equal(decisions[2].title, "Active after proposals");
});

test("parseDecisions flags unparsed non-empty files and ignores code fences and HTML comments", () => {
  const unparsedFile = parseDecisions("# Notes\n\nJust plain prose without any bold lead or subheadings.\n");
  assert.equal(unparsedFile.unparsed, true);
  assert.equal(unparsedFile.decisions.length, 0);

  const onlyProposals = parseDecisions("## Proposals\n\n### Maybe later\nJust an idea.\n");
  assert.equal(onlyProposals.unparsed, false);
  assert.equal(onlyProposals.excludedCount, 1);

  const withFenceAndComment = parseDecisions(`
<!-- **Commented decision.** Ignored. -->

\`\`\`markdown
**Fenced bold lead.** Ignored.
\`\`\`

**Real decision.** Kept.
`);
  assert.equal(withFenceAndComment.decisions.length, 1);
  assert.equal(withFenceAndComment.decisions[0].title, "Real decision");
});

test("extractDecisionReferences finds decisions.md#slug links from root and subfolders", () => {
  const rootRefs = extractDecisionReferences("See [our rule](decisions.md#keep-export) and [other](other.md#x).", "guide.md");
  assert.deepEqual([...rootRefs], ["keep-export"]);

  const subRefs = extractDecisionReferences("See [rule](../decisions.md#space-rule).", "sub/topic.md");
  assert.deepEqual([...subRefs], ["space-rule"]);
});

test("createSpaceDecisions links two topics to one decision, preserves scope, and drops revoked projects", async () => {
  const space = { id: "sp-1", name: "Area", kataProject: null, parentId: null, archived: false };
  const projA = { id: "pr-a", name: "Alpha", kataProject: "alpha", parentId: "sp-1", archived: false };
  const projB = { id: "pr-b", name: "Beta", kataProject: "beta", parentId: "sp-1", archived: false };
  let spaces = [space, projA, projB];

  const files = new Map([
    ["sp-1/decisions.md", "**Shared area rule.** Applies to the whole Space.\n"],
    ["pr-a/decisions.md", "**[One rule for two topics](topic-one.md).** Also covers [topic two](topic-two.md).\n\nExceptions: test mode.\n"],
    ["pr-a/topic-one.md", "# Topic One\nDetails here.\n"],
    ["pr-a/topic-two.md", "# Topic Two\nAlso links [back](decisions.md#one-rule-for-two-topics).\n"],
    ["pr-a/plain.md", "# Plain document\nNo code and no metadata.\n"],
    ["pr-b/decisions.md", "**Secret Beta decision.** Must never leak when moved out.\n"],
  ]);

  const lib = {
    spaceFiles: { enabled: false },
    items(spaceId) {
      const out = [];
      for (const [k, text] of files) {
        if (k.startsWith(spaceId + "/")) {
          const name = k.slice(spaceId.length + 1);
          out.push({ id: `id:${k}`, spaceId, name, text, revisionId: `rev:${k}` });
        }
      }
      return out;
    },
  };

  const svc = createSpaceDecisions({
    lib,
    storage: null,
    projectsIn: (id) => spaces.filter(s => s.parentId === id),
    spaceById: (id) => spaces.find(s => s.id === id),
  });

  const controller = new AbortController();

  // Both topics resolve to the exact same decision slug & spaceId.
  const d1 = await svc.documentDecisions(projA, { name: "topic-one.md" }, controller.signal);
  const d2 = await svc.documentDecisions(projA, { name: "topic-two.md" }, controller.signal);
  assert.equal(d1.linked.length, 1);
  assert.equal(d2.linked.length, 1);
  assert.deepEqual(d1.linked[0], d2.linked[0]);
  assert.equal(d1.linked[0].spaceId, "pr-a");
  assert.equal(d1.linked[0].slug, "one-rule-for-two-topics");
  // Scopes include project + parent Space.
  assert.deepEqual(d1.scopes.map(s => [s.spaceId, s.kind, s.count]), [
    ["pr-a", "project", 1],
    ["sp-1", "space", 1],
  ]);

  // Plain document has no linked decisions, still shows counts of applicable scopes.
  const plain = await svc.documentDecisions(projA, { name: "plain.md" }, controller.signal);
  assert.equal(plain.linked.length, 0);
  assert.equal(plain.scopes.length, 2);

  // decisions.md itself returns empty panel.
  const selfDoc = await svc.documentDecisions(projA, { name: "decisions.md" }, controller.signal);
  assert.deepEqual(selfDoc, { scopes: [], linked: [], partial: false });

  // Partial update keeping the same title preserves slug, exception, and updates revisionId.
  files.set("pr-a/decisions.md", "**[One rule for two topics](topic-one.md).** Updated wording for [topic two](topic-two.md).\n\nExceptions: test mode and offline preview.\n");
  const afterEdit = await svc.spaceDecisions(projA, controller.signal);
  const edited = afterEdit.decisions.find(d => d.spaceId === "pr-a" && d.slug === "one-rule-for-two-topics");
  assert.ok(edited);
  assert.equal(edited.exceptions, "test mode and offline preview.");
  assert.match(edited.text, /Updated wording/);

  // Revoking / moving projB out drops its decisions and scope completely.
  spaces = [space, projA];
  const afterRevoke = await svc.spaceDecisions(space, controller.signal);
  assert.equal(afterRevoke.scopes.some(s => s.spaceId === "pr-b"), false);
  assert.equal(afterRevoke.decisions.some(d => d.spaceId === "pr-b"), false);
});
