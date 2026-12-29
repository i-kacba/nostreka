// SPDX-License-Identifier: MPL-2.0
// Parses fragment-level `check` and `sources` fenced blocks in Markdown documents.

const CHECK_LABELS = new Map([
  ["uncertain", "uncertain"],
  ["niepewne", "uncertain"],
  ["steps", "steps"],
  ["przebieg", "steps"],
  ["sources", "sources"],
  ["źródła", "sources"],
  ["zrodla", "sources"],
  ["versions", "versions"],
  ["wersje", "versions"],
]);

const LABEL_LINE = /^([A-Za-zĄąĆćĘęŁłŃńÓóŚśŹźŻż]+)\s*:\s*(.*)$/;

/**
 * Parses a `check` fenced block body.
 * Text before the first recognized label is the check result.
 * Returns null if there is no result text (caller leaves it as an ordinary code block).
 */
export function parseCheckBlock(raw) {
  const lines = String(raw ?? "").replace(/\r\n?/g, "\n").split("\n");
  const sections = {
    result: [],
    uncertain: [],
    steps: [],
    sources: [],
    versions: [],
  };
  let current = "result";

  for (const line of lines) {
    const trimmed = line.trim();
    const match = LABEL_LINE.exec(trimmed);
    if (match) {
      const key = CHECK_LABELS.get(match[1].toLowerCase());
      if (key) {
        current = key;
        if (match[2].trim()) sections[current].push(match[2].trim());
        continue;
      }
    }
    sections[current].push(line);
  }

  const trimBlock = arr => arr.join("\n").trim();
  const result = trimBlock(sections.result);
  if (!result) return null;

  const uncertain = trimBlock(sections.uncertain);
  const steps = trimBlock(sections.steps);
  const sources = trimBlock(sections.sources);
  const versions = trimBlock(sections.versions);

  return {
    result,
    uncertain: uncertain || null,
    steps: steps || null,
    sources: sources || null,
    versions: versions || null,
  };
}

/**
 * Parses a `sources` fenced block body (an ordinary Markdown list).
 * Returns `{ markdown, count }` or null if empty.
 */
export function parseSourcesBlock(raw) {
  const text = String(raw ?? "").replace(/\r\n?/g, "\n").trim();
  if (!text) return null;
  let count = 0;
  for (const line of text.split("\n")) {
    if (/^(?:[-*+]|\d+[.)])\s+\S/.test(line)) count++;
  }
  if (count === 0) count = text.split(/\n\s*\n/).filter(p => p.trim()).length;
  return { markdown: text, count };
}
