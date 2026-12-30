// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createLibraryStore } from "../build/seszat/shared/library-store.mjs";
import { createOwnerLibraryController } from "../build/seszat/shared/owner-library.mjs";
import { homeGrant } from "../build/seszat/shared/remote.mjs";
import { createHome } from "../build/seszat/tet/service.mjs";

const signal = AbortSignal.timeout(20000);

function openHome(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-autonomy-"));
  const open = () => createHome(join(dir, "tet.sqlite"), { owner: "owner", homeEnvironmentId: "home", storageDir: dir, hosts: [
    { environmentId: "home", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: "none" } },
  ], libraryOptions: { defaultsDir: null } }, () => {});
  const at = { home: open() };
  const call = (method, params = {}, owner = true, space = "personal") => at.home.call(method, space, params, signal, owner);
  t.after(async () => { await at.home.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const assign = (threadId, spaceId) => at.home.db.prepare("INSERT INTO lib_threads(key,spaceId,placedBy) VALUES (?,?,'person')")
    .run(JSON.stringify({ source: "seszat", environmentId: "home", threadId }), spaceId);
  return { call, assign, async reopen() { await at.home.close(); at.home = open(); } };
}

// Catches a choice that is lost after a restart, half saved, or open to somebody else than the owner.
test("the owner chooses how much agents decide, and a wrong value changes nothing", async t => {
  const { call, reopen } = openHome(t);
  const { id } = await call("createSpace", { name: "Work" });
  const first = await call("autonomySettings");
  assert.deepEqual([first.level, first.changed, first.spaces, first.items.access], ["balanced", [], {}, "ask"]);
  await assert.rejects(call("autonomySettings", {}, false), { status: 403 });
  await assert.rejects(call("autonomySettings", { level: "high" }, false), { status: 403 });

  await call("autonomySettings", { level: "high", spaces: { [id]: "cautious" } });
  await call("autonomySettings", { items: { access: "ask" } });
  for (const wrong of [{ level: "reckless" }, { level: "constructor" }, { level: null }, { items: { access: "maybe" } }, { items: { other: "ask" } }, { items: "ask" },
    { level: "cautious", spaces: { [id]: "reckless" } }, { level: "cautious", spaces: { nowhere: "high" } }]) {
    await assert.rejects(call("autonomySettings", wrong), error => [400, 404].includes(error.status), JSON.stringify(wrong));
  }
  await reopen();
  const saved = await call("autonomySettings");
  assert.deepEqual([saved.level, saved.changed, saved.items.access, saved.items.repair, saved.spaces], ["high", ["access"], "ask", "rollback", { [id]: "cautious" }]);
  // The level's own value is no longer a change, and a level drops the single choices.
  assert.deepEqual((await call("autonomySettings", { items: { access: "act" } })).changed, []);
  await call("autonomySettings", { items: { access: "ask" } });
  assert.deepEqual((await call("autonomySettings", { level: "high", spaces: { [id]: null } })), { ...saved, changed: [], items: saved.levels.high, spaces: {} });

  // A phone or another browser of the owner reaches it through Connect.
  const { request } = homeGrant({ owner: "owner", homeEnvironmentId: "home", request: async () => ({ status: 200, data: {} }) });
  assert.equal((await request({ method: "autonomySettings", spaceId: "personal", params: {} }, signal)).status, 200);
});

// Catches agents that work by an old level, learn the name of a Space hidden from them, or lose the rule while their computer is offline.
test("agents at work get the rule with every change, and only with names that all of them may see", async t => {
  const { call, assign } = openHome(t);
  const work = await call("createSpace", { name: "Work" }), secret = await call("createSpace", { name: "Lawsuit" });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let offline = false;
  const worker = createOwnerLibraryController({ store: createLibraryStore(db, { defaultsDir: null }), environmentId: "laptop", hostName: "laptop", mode: "synced" });
  worker.setSyncRoute("route", { guidance: { homeEnvironmentId: "home", spaceId: "personal", cache: true },
    async request({ method, params }) { return offline ? { status: 503 } : { status: 200, data: { value: await call(method, params) } }; } });
  const rules = async () => (await worker.snapshot({ driver: "codex", signal })).rules;

  assert.match(await rules(), /## agent-autonomy[^]*own rules[^\n]*go before this[^]*Accounts and access[^\n]*ask first/);
  await call("autonomySettings", { level: "high", spaces: { [work.id]: "cautious" } });
  assert.match(await rules(), /Accounts and access[^\n]*change what the work needs[^]*In the Space "Work"[^]*Accounts and access[^\n]*ask first/);

  await call("editSpace", { id: work.id, name: "Office" });
  let text = await rules();
  assert.match(text, /"Office"/);
  assert.doesNotMatch(text, /"Work"/);

  // Hidden, so the rule only says that it is incomplete. The agent in that Space learns its level when it asks.
  await call("autonomySettings", { spaces: { [secret.id]: "cautious", [work.id]: null } });
  assert.match(await rules(), /"Lawsuit"/);
  await call("editSpace", { id: secret.id, visibleToOthers: false });
  text = await rules();
  assert.doesNotMatch(text, /Lawsuit/);
  assert.match(text, /`list_spaces`[^\n]*not named here/);
  assign("inside", secret.id);
  assign("outside", work.id);
  const listed = threadId => call("agentListSpaces", { environmentId: "home", threadId });
  assert.match((await listed("inside")).autonomy, /Accounts and access[^\n]*ask first/);
  const outside = await listed("outside");
  assert.equal(outside.autonomy, undefined);
  assert.doesNotMatch(JSON.stringify(outside), /Lawsuit/);

  offline = true;
  assert.equal(await rules(), text);
  offline = false;

  // The oldest format of paired computers gets it as well, once, and Tet never does.
  const old = await call("syncSnapshot", { environmentId: "old", hostName: "old", afterRevision: -1 });
  assert.equal(old.entries.filter(row => row.name === "agent-autonomy" && row.source === "bundled").length, 1);
  const { preview, revision, workPreview } = await call("getGuidance", { guidanceFormat: 2 });
  assert.doesNotMatch(preview, /agent-autonomy/);
  assert.match(workPreview.rules, /agent-autonomy/);

  // Nothing changed, so a computer keeps what it has.
  assert.equal((await call("syncSnapshot", { environmentId: "old", hostName: "old", afterRevision: old.revision })).unchanged, true);

  await call("editGuidance", { action: "save", kind: "instruction", name: "agent-autonomy", instructions: "Ask me about everything.", forRoles: "work", baseRevision: revision, guidanceFormat: 2 });
  text = await rules();
  assert.match(text, /Ask me about everything/);
  assert.equal(text.split("## agent-autonomy").length, 2);
});
