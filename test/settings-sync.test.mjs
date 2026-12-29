// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { hostSettingsSync, installation, requireOwnHome } from "../build/seszat/connect/settings-sync.mjs";
import { createTasksBridge } from "../build/seszat/connect/tasks-bridge.mjs";
import { readPrivateBridgeFile } from "../build/seszat/shared/bridge.mjs";
import { guidanceGrant } from "../build/seszat/shared/guidance.mjs";
import { createSeszatPreferences } from "../build/seszat/tet/seszat-preferences.mjs";

const mode = "server.defaultThreadEnvMode", days = "server.sidebarAutoSettleAfterDays";
const edit = (writerId, sequence, at, seen, changes) => ({ write: { writerId, sequence, at, seen, changes } });

function folder(t) {
  const root = mkdtempSync(join(tmpdir(), "nostreka-settings-sync-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

// An offline computer can return with an old edit, and a lost answer makes it send one again.
test("the later edit stays whichever computer reaches the home first", t => {
  const file = join(folder(t), "tet.sqlite");
  let db = new DatabaseSync(file);
  t.after(() => db.close());
  let now = 1000;
  let preferences = createSeszatPreferences(db, () => now);
  const { record } = preferences({});
  assert.deepEqual(preferences({ record, after: 0 }), null);

  preferences(edit("desk", 1, 500, 0, { [mode]: "worktree", [days]: 5 }));
  // Made before the desk's edit, without having seen it. Only the value nobody else set is taken.
  const late = preferences(edit("laptop", 1, 400, 0, { [mode]: "local", "providers.codex": null }));
  assert.deepEqual(late.values, { [mode]: "worktree", [days]: 5, "providers.codex": null });
  // A reset made with the desk's value in view wins even when that computer's clock is behind.
  assert.equal(preferences(edit("laptop", 2, 100, late.revision, { [mode]: "local" })).values[mode], "local");

  const again = preferences(edit("laptop", 2, 100, late.revision, { [mode]: "worktree" }));
  assert.equal(again.values[mode], "local");
  assert.equal(again.acknowledgedSequence, 2);
  // A clock far ahead does not block everyone's later edits.
  const { revision } = preferences(edit("fast", 1, 9e15, 0, { [days]: 9 }));
  now = 2000;
  assert.equal(preferences(edit("desk", 2, 1500, revision - 1, { [days]: 3 })).values[days], 3);

  db.close();
  db = new DatabaseSync(file);
  preferences = createSeszatPreferences(db, () => now);
  assert.equal(preferences({ record }).values[days], 3);
  assert.equal(preferences({ record, after: preferences({}).revision }), null);
  assert.throws(() => preferences({ record: "other", ...edit("desk", 3, 1600, 9, { [days]: 1 }) }), { status: 409 });
  for (const key of ["client.theme", "server", "keybindings.other", "secrets.token"]) {
    assert.throws(() => preferences(edit("desk", 3, 1600, 9, { [key]: 1 })), { status: 400 });
  }
  assert.throws(() => preferences({ write: { writerId: "desk", sequence: 3, changes: {} } }), { status: 400 });
  assert.equal(preferences({}).values[days], 3);
});

// The engine finds the bridge from its descriptor, and only the approved sync grant reaches the home.
test("a paired computer exchanges preferences over its sync grant and stops when it ends", async t => {
  const home = folder(t), db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const preferences = createSeszatPreferences(db);
  const tet = { homeEnvironmentId: "home", async guidance({ method, spaceId, params }) {
    assert.equal(method, "seszatPreferences");
    assert.equal(spaceId, "personal");
    try { return { status: 200, data: { value: preferences(params) } }; } catch (error) {
      return { status: error.status, data: { error: error.message } };
    }
  } };
  const bridge = createTasksBridge({ home });
  t.after(() => bridge.close());
  const guidance = { access: "sync", homeEnvironmentId: "home", spaceId: "personal", environmentId: "laptop" };
  const grant = { guidance, request: guidanceGrant(tet, { device: "laptop", guidance, current: () => true, signal: t.signal }) };
  await bridge.setSyncRoute("sync", grant);
  const { origin, token: agentToken, preferencesToken: token } = readPrivateBridgeFile(join(home, "userdata/secrets/tasks-bridge.json"));
  const ask = (query = "", body, bearer = token) => fetch(origin + "/v1/preferences" + query, {
    headers: { authorization: "Bearer " + bearer }, ...(body && { method: "POST", body: JSON.stringify(body) }) });

  // An agent's turn holds the other token. Without full access it must not change preferences this way.
  for (const bearer of ["wrong", agentToken]) assert.equal((await ask("", undefined, bearer)).status, 401);
  assert.equal((await fetch(origin + "/models/read", { method: "POST", headers: { authorization: "Bearer " + token } })).status, 401);
  const { record } = await (await ask()).json();
  const saved = await (await ask(`?record=${record}&after=0`, edit("laptop", 1, 5, 0, { [mode]: "worktree" }).write)).json();
  assert.deepEqual(saved, { record, revision: 1, values: { [mode]: "worktree" }, acknowledgedSequence: 1 });
  assert.equal((await ask(`?record=${record}&after=1`)).status, 204);
  assert.equal((await ask(`?record=${record}&after=0`)).status, 200);
  assert.equal((await ask("?record=another")).status, 409);

  await bridge.setSyncRoute("sync", null);
  assert.equal((await ask()).status, 503);
  // Grants to edit rules or run one job must not reach another computer's settings.
  for (const access of ["edit", "import"]) {
    const other = guidanceGrant(tet, { device: "laptop", guidance: { ...guidance, access, sourceId: "source" }, current: () => true, signal: t.signal });
    assert.equal((await other({ method: "seszatPreferences", spaceId: "personal", params: {} })).status, 403);
  }
  await bridge.reconcileActiveRoutes([]);
  await assert.rejects(ask());
});

test("managed settings follow the adopted engine even when the operator has an old environment marker", t => {
  const base = folder(t), operator = join(base, "host"), engine = join(base, "existing");
  const secrets = join(operator, "userdata/secrets");
  mkdirSync(secrets, { recursive: true });
  writeFileSync(join(operator, "userdata/environment-id"), "old");
  const config = join(base, "hosting.json");
  const managed = { operator, home: engine, external: true, role: "agent", environmentId: "active" };
  writeFileSync(config, JSON.stringify(managed), { mode: 0o600 });
  const saved = { home: engine, environmentId: "active" };
  writeFileSync(join(secrets, "seszat.json"), JSON.stringify(saved), { mode: 0o600 });
  assert.deepEqual(installation(operator, config), { engine, saved });
  writeFileSync(config, JSON.stringify({ ...managed, environmentId: "other" }));
  assert.throws(() => installation(operator, config), /binding/);
});

test("only the owner of the engine can share its settings", async t => {
  const home = folder(t), secrets = join(home, "userdata/secrets"), id = "a".repeat(43);
  mkdirSync(secrets, { recursive: true, mode: 0o700 });
  assert.equal(installation(home).engine, undefined);
  const save = (name, value) => writeFileSync(join(secrets, name), JSON.stringify(value), { mode: 0o600 });
  const saved = { managerId: id, accountId: id, environmentId: "engine", home: "/existing",
    person: { accountId: id, subject: "owner" }, credentials: { instance: "i", salt: "s", origin: "https://c", pinnedOrigin: "https://c" } };
  save("seszat.json", saved);
  assert.equal(installation(home).engine, "/existing");
  const roster = { environmentId: "engine", environmentOwnerSubject: "owner", people: [{ subject: "owner" }, { subject: "guest" }] };
  await requireOwnHome(installation(home), async () => roster);
  save("seszat.json", { ...saved, person: { accountId: id, subject: "guest" } });
  await assert.rejects(requireOwnHome(installation(home), async () => roster), /Only the owner/);
  await assert.rejects(requireOwnHome(installation(home), async () => { throw new Error("private detail"); }), /Start Nostreka AI/);

  // An engine of its own needs its own pairing, or a Tet home beside it.
  writeFileSync(join(home, "userdata/environment-id"), "local");
  assert.equal(installation(home).engine, home);
  await assert.rejects(requireOwnHome(installation(home)), /Pair this computer/);
  mkdirSync(join(secrets, "tet"));
  save("tet/config.json", {});
  await requireOwnHome(installation(home));
});

// The page in Settings shows what this answers. It must not turn sharing on for a computer that cannot share.
test("a computer's settings turn sharing on, settle differences and explain when they can't", async t => {
  const home = folder(t), secrets = join(home, "userdata/secrets/tet");
  mkdirSync(secrets, { recursive: true });
  writeFileSync(join(home, "userdata/environment-id"), "local");
  const ran = [];
  let state = { state: "off" };
  const ask = (method, input) => hostSettingsSync(home, method, input, { async run(engine, args) {
    assert.equal(engine, home);
    if (args[0] !== "status") ran.push(args.join(" "));
    return JSON.stringify(state);
  } });
  assert.deepEqual(await ask("settingsSync.state", {}), { state: "unavailable", reason: "home" });
  await assert.rejects(ask("settingsSync.set", { on: true }), /Pair this computer/);
  assert.deepEqual(ran, []);
  writeFileSync(join(secrets, "config.json"), JSON.stringify({ tetOnly: true }));
  assert.deepEqual(await ask("settingsSync.state", {}), { state: "unavailable", reason: "tetOnly" });

  writeFileSync(join(secrets, "config.json"), "{}");
  assert.deepEqual(await ask("settingsSync.state", {}), { state: "off" });
  const rule = { key: "mod+k", command: "chat.new" };
  state = { state: "differs", differences: [{ key: mode, shared: "worktree", local: null },
    { key: "keybindings.rules", shared: [{ command: "chat.new", key: "mod+k" }], local: [rule, { ...rule, key: "mod+j" }] }] };
  assert.deepEqual((await ask("settingsSync.set", { on: true })).differences,
    [state.differences[0], { key: "keybindings.rules", shared: 0, local: 1 }]);
  await ask("settingsSync.set", { on: true, use: "local" });
  await ask("settingsSync.set", { on: false });
  assert.deepEqual(ran, ["connect --host", "connect --host --use local", "disconnect"]);
  for (const input of [{}, { on: 1 }, { on: false, use: "local" }, { on: true, use: "both" }, { on: true, home: "/" }]) {
    await assert.rejects(ask("settingsSync.set", input), /Invalid/);
  }
  await assert.rejects(ask("settingsSync.state", { on: true }), /Invalid/);
  assert.equal(ran.length, 3);
});
