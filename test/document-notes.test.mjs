// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { parseCheckBlock, parseSourcesBlock } from "../shared/document-notes.mjs";

test("parseCheckBlock parses Polish browser restart example with all sections", () => {
  const raw = `27 grudnia po restarcie wróciły cztery karty. Niezapisany tekst przepadł.

Niepewne: Próba nie potwierdza, że każda kolejna wersja zainstaluje się poprawnie.

Przebieg:
1. Otwarto cztery karty i wpisano tekst bez zapisywania.
2. Zainstalowano aktualizację i uruchomiono przeglądarkę ponownie.

Źródła:
- \`nostreka/nostreka\`, \`updates/\`: jak powstaje i trafia do ludzi aktualizacja
- [Notatka z próby](proba-aktualizacji.md): pełny zapis obserwacji

Wersje:
- browser-0.1a48 (commit 7c2598dc)`;

  const parsed = parseCheckBlock(raw);
  assert.ok(parsed);
  assert.equal(parsed.result, "27 grudnia po restarcie wróciły cztery karty. Niezapisany tekst przepadł.");
  assert.equal(parsed.uncertain, "Próba nie potwierdza, że każda kolejna wersja zainstaluje się poprawnie.");
  assert.match(parsed.steps, /^1\. Otwarto cztery karty/);
  assert.match(parsed.sources, /proba-aktualizacji\.md/);
  assert.equal(parsed.versions, "- browser-0.1a48 (commit 7c2598dc)");
});

test("parseCheckBlock returns null when result text is missing and allows missing uncertainty", () => {
  assert.equal(parseCheckBlock("Uncertain: nothing checked"), null);
  assert.equal(parseCheckBlock("   \n  "), null);

  const minimal = parseCheckBlock("Checked offline mode on desktop.");
  assert.deepEqual(minimal, {
    result: "Checked offline mode on desktop.",
    uncertain: null,
    steps: null,
    sources: null,
    versions: null,
  });
});

test("parseSourcesBlock counts top-level list items for code and non-code sources", () => {
  const raw = `- \`nostreka/nostreka\`, \`tet/document-links.mjs\`, \`createDocumentLinks\`: how a task keeps its source
- [Badanie nawigacji](badanie.md#wyniki): dlaczego spis zaczyna się od obszarów
  - podpunkt nie zwiększa liczby źródeł`;
  const parsed = parseSourcesBlock(raw);
  assert.ok(parsed);
  assert.equal(parsed.count, 2);
  assert.equal(parsed.markdown, raw);

  assert.equal(parseSourcesBlock("   "), null);
});
