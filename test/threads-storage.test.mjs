// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";

globalThis.window = { addEventListener() {} };
globalThis.document = { documentElement: { dataset: {} } };
const { previewGroups, removalSummary } = await import("../client/view/threads-storage.js");

// An undecided worktree shown as kept or removed, or one the engine left out of a long list, would mislead the person confirming it.
test("a preview keeps undecided and unlisted worktrees visible", () => {
  const entries = ["remove", "unknown", "keep"].map(outcome => ({ kind: "worktree", outcome }));
  entries.push({ kind: "logs", outcome: "remove" });
  const groups = previewGroups({ entries, categories: [{ kind: "worktree", counts: { remove: 4, unknown: 1, keep: 1 } }] });
  assert.deepEqual(groups.unknown, { listed: [entries[1]], more: 0 });
  assert.deepEqual(groups.keep.listed, [entries[2]]);
  assert.deepEqual(groups.remove, { listed: [entries[0], entries[3]], more: 3 });
});

test("managed previews count only omitted sizes and mark incomplete totals", () => {
  const entries = Array.from({ length: 1000 }, (_, i) => ({ bytes: 1000 - i, bytesComplete: true }));
  assert.deepEqual(removalSummary(entries.slice(0, 50)).more, 0);
  entries[0].bytesComplete = false;
  const summary = removalSummary(entries);
  assert.deepEqual(summary.listed, entries.slice(0, 50));
  assert.equal(summary.more, 950);
  assert.equal(summary.bytes, 950 * 951 / 2);
  assert.equal(summary.bytesComplete, true);
  entries[50].bytesComplete = false;
  assert.equal(removalSummary(entries).bytesComplete, false);
  entries[50] = { bytes: null, bytesComplete: true };
  assert.equal(removalSummary(entries).bytesComplete, false);
  assert.equal(removalSummary(entries).bytes, summary.bytes - 950);
});

// Two sides that read the same leave the person choosing blind.
test("every difference between computers reads differently on both sides", async () => {
  const { differenceRows } = await import("../client/view/settings-sync.js");
  const provider = { driver: "codex", displayName: "Work", enabled: true, accentColor: null, customModels: [] };
  const rows = differenceRows([
    { key: "providers.codex_work", shared: { ...provider, customModels: ["a", { slug: "b" }] }, local: provider },
    { key: "providers.codex_work", shared: { ...provider, later: 1 }, local: provider },
    { key: "providers.old", shared: provider, local: null },
    { key: "server.defaultThreadEnvMode", shared: "worktree", local: null },
    { key: "server.textGenerationModelSelection", shared: { instanceId: "one", model: "m" }, local: { instanceId: "two", model: "m" } },
    { key: "keybindings.rules", shared: 0, local: 2 },
  ]);
  for (const row of rows) assert.ok(row.shared === "different" || row.shared !== row.local, JSON.stringify(row));
  assert.deepEqual(rows[0], { name: "Provider Work", shared: "Work · on · models: a, b", local: "Work · on" });
});

// A lost connection must not leave the switch disabled on a choice the computer never got.
test("a failed save brings the shared settings switch back", async t => {
  const element = () => ({ children: [], listeners: {}, append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; }, setAttribute() {},
    addEventListener(type, run) { this.listeners[type] = run; } });
  const { document } = globalThis;
  globalThis.document = { ...document, createElement: element };
  t.after(() => { globalThis.document = document; });
  const { settingsSync } = await import("../client/view/settings-sync.js");
  let online = true;
  const view = settingsSync({ methods: ["settingsSync.set"], signal: new AbortController().signal,
    async call() { if (!online) throw new Error("Lost"); return { state: "off" }; } });
  await view.load();
  const find = node => node.listeners?.change ? node : node.children?.map(find).find(Boolean);
  const input = find(view.section);
  online = false;
  input.checked = true;
  await input.listeners.change();
  assert.deepEqual([input.checked, input.disabled], [false, false]);
});
