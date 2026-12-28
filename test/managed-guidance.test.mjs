// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createLibraryStore } from "../build/seszat/shared/library-store.mjs";
import { startManagedGuidance } from "../build/seszat/tet/managed-guidance.mjs";
import { readManagedTree } from "../build/seszat/tet/managed-reader.mjs";

function setup(t) {
  const dir = mkdtempSync("/tmp/managed-home-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "managed");
  const file = join(dir, "managed-status.json");
  const status = () => JSON.parse(readFileSync(file, "utf8"));
  const write = (path, body) => writeFileSync(join(root, path), body);
  const open = () => {
    const db = new DatabaseSync(join(dir, "tet.sqlite"));
    const store = createLibraryStore(db, { defaultsDir: null });
    const source = { snapshot: store.managedSnapshot, accept: store.acceptManaged };
    const start = (env = { NOSTREKA_TET_DATA_ROOT: dir }) =>
      startManagedGuidance(source, dir, () => {}, env);
    return { db, store, start };
  };
  mkdirSync(join(root, "rules"), { recursive: true });
  mkdirSync(join(root, "skills"));
  return { dir, root, file, status, write, open };
}

test("last good generation survives restart, rejected candidates and explicit withdrawal", async t => {
  const { root, file, status, write, open } = setup(t);
  const first = open();
  write("rules/private.md", "Private body");
  assert.equal(await first.start({}), undefined);
  assert.equal(first.store.managedSnapshot(), null);
  await (await first.start({ NOSTREKA_MANAGED_DIR: root }))();
  const original = first.store.managedSnapshot();
  assert.equal(status().state, "accepted");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(status().acceptedDigest, original.digest);
  first.db.close();

  renameSync(root, root + ".offline");
  const { db, store, start } = open();
  t.after(() => db.close());
  await (await start())();
  assert.equal(status().errorCode, "missing_root");
  assert.equal(status().acceptedDigest, original.digest);
  assert.deepEqual(store.managedSnapshot(), original);
  renameSync(root + ".offline", root);
  for (const [body, code] of [["", "invalid_entry"], ["x".repeat(65537), "limit_exceeded"],
    ["x".repeat(62000), "budget_exceeded"]]) {
    write("rules/private.md", body);
    await (await start())();
    assert.equal(status().state, "rejected");
    assert.equal(status().errorCode, code);
    assert.doesNotMatch(JSON.stringify(status()), /private|Private body|managed-home-/);
    assert.equal(store.revision(), original.revision);
    assert.deepEqual(store.managedSnapshot(), original);
  }
  write("rules/private.md", "Fixed");
  await (await start())();
  assert.equal(status().errorCode, null);
  assert.equal(store.managedSnapshot().entries[0].instructions, "Fixed");
  rmSync(join(root, "rules/private.md"));
  await (await start())();
  assert.equal(status().state, "withdrawn");
  assert.equal(status().revision, original.revision + 2);
  assert.deepEqual(store.managedSnapshot().entries, []);
});

test("duplicate effective procedures cannot replace the last generation", async t => {
  const { open, root, write, status } = setup(t);
  const { db, start } = open();
  t.after(() => db.close());
  mkdirSync(join(root, "skills/check"));
  write("skills/check/SKILL.md", "---\nname: check\ndescription: Check it\n---\nRead notes.");
  await (await start())();
  const first = status();
  write("rules/check.md", "---\nwork: skill\ndescription: Check it\n---\nAnother procedure.");
  await (await start())();
  assert.equal(status().errorCode, "duplicate_key");
  assert.equal(status().acceptedDigest, first.acceptedDigest);
  assert.notEqual(status().observedDigest, first.acceptedDigest);
});

test("a personal edit during a read survives a shadowed update and a sibling-only update", async t => {
  const { open, root, write } = setup(t);
  const { db, store } = open();
  t.after(() => db.close());
  mkdirSync(join(root, "skills/check"));
  write("skills/check/SKILL.md", "---\nname: check\ndescription: Check it\n---\nRead notes.");
  write("skills/check/notes.md", "one");
  write("rules/name.md", "Managed");
  const pending = readManagedTree(root);
  store.edit("personal", null, { action: "save", kind: "instruction", name: "name", instructions: "Personal" }, store.revision());
  store.reconcileRepoSource("git", { repoUrl: "https://example.org/repo", commitSha: "abcdef0",
    entries: [{ kind: "instruction", name: "git", instructions: "Git" }] });
  const apply = candidate => store.acceptManaged(candidate, new Date().toISOString());
  const first = apply(await pending);
  assert.deepEqual(apply(await readManagedTree(root)), first);
  write("rules/name.md", "Still shadowed");
  const second = apply(await readManagedTree(root));
  assert.equal(second.revision, first.revision + 1);
  write("skills/check/notes.md", "two");
  const third = apply(await readManagedTree(root));
  assert.equal(third.revision, second.revision + 1);
  assert.deepEqual(third.entries.map(e => e.id), first.entries.map(e => e.id));
  assert.deepEqual(third.entries.map(e => e.revision), [second.revision, third.revision]);
  assert.equal(third.entries[1].files["notes.md"], "two");
  assert.deepEqual(store.list().map(e => e.instructions), ["Git", "Personal"]);
  assert.doesNotMatch(JSON.stringify([store.snapshot(), store.entriesForWorkHost()]), /managed|Read notes/);
});

test("the registered home notices installation at the next minute and stops polling on close", async t => {
  const { root, open, status, write } = setup(t);
  const { db, start } = open();
  t.after(() => db.close());
  t.mock.timers.enable({ apis: ["setInterval"] });
  renameSync(root, root + ".next");
  const stop = await start();
  renameSync(root + ".next", root);
  write("rules/a.md", "New");
  t.mock.timers.tick(59999);
  assert.throws(status, { code: "ENOENT" });
  t.mock.timers.tick(1);
  await stop();
  assert.equal(status().entryCount, 1);
  assert.equal(status().state, "accepted");
});
