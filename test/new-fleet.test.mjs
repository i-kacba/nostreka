// SPDX-License-Identifier: MPL-2.0
// CONNECT_SRC=/path/to/connect node --test test/new-fleet.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createECDH } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { agree, describe, movable } from "../connect/move.mjs";
import { Connect, moveKeys, moveShare } from "../overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";

const real = { skip: !process.env.CONNECT_SRC, timeout: 60_000 };
const oldPhrase = "an old passphrase of this Fleet", newPhrase = "acorn blend crisp daisy elbow frost";

test("only the same code gives both sides the same key", async () => {
  const [a, b, c] = await Promise.all([moveShare("482913", "x"), moveShare("482913", "x"), moveShare("482914", "x")]);
  const keys = (own, peer, transcript = ["t"]) => moveKeys(own, peer.share, transcript).then(k => k.answer + k.confirm);
  assert.equal(await keys(a, b), await keys(b, a));
  assert.notEqual(await keys(a, c), await keys(c, a));
  assert.notEqual(await keys(a, b), await keys(b, a, ["other"]));
  // An x that is on no point must not reach the key derivation.
  const bad = Buffer.alloc(32, 0xff).toString("base64url");
  await assert.rejects(moveKeys(a, bad, ["t"]), { status: 403 });
  const point = createECDH("prime256v1").generateKeys();
  await moveKeys(a, point.subarray(1, 33).toString("base64url"), ["t"]);
});

async function setup(t) {
  const { start } = await import(pathToFileURL(join(process.env.CONNECT_SRC, "test/server.mjs")));
  const srv = await start(t);
  const enroll = async (name, options) => {
    const client = await Connect.begin(srv.origin, name, undefined, options);
    const response = await fetch(srv.origin + "/v1/identify", { method: "POST", body: JSON.stringify({ id: client.id }),
      headers: { Origin: srv.origin, Authorization: "Bearer " + srv.token(), "Content-Type": "application/json" } });
    assert.ok(response.ok);
    return client;
  };
  const owner = await enroll("Mac");
  await owner.start({ tab: { value: 1 } });
  const hosts = [];
  for (const [name, services] of [["Draugr", ["host", "tet"]], ["Hephaistos", ["host", "tools"]]]) {
    const host = await enroll(name, { operator: true, services });
    await owner.status();
    await owner.trustOperator(host.id);
    hosts.push({ client: host, pin: { id: host.id, name, services } });
  }
  await owner.createFleetVault(oldPhrase, hosts.map(h => h.pin));
  await owner.unlockFleet(oldPhrase, undefined, { installed: true });
  const browser = await owner.successor();
  await owner.adopt(browser);
  owner.moveFleet(browser);
  await browser.finishHandOver();
  await browser.status();
  return { srv, enroll, hosts, browser };
}

// What a computer does after someone types the code there.
async function move(host, code, through = host.client, browser) {
  return through.moveComputer(code, { hosts: [host.pin], browser,
    agree: agreement => host.client.agreeToMove(agreement) });
}

async function serve(device, action) {
  let done = false;
  const moved = [];
  const loop = (async () => {
    while (!done) {
      moved.push(...(await device.checkMoves()).moved);
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  })();
  try { return { result: await action(), moved }; } finally { done = true; await loop; }
}

for (const session of ["web", "mobile", undefined]) {
  test(`a new Fleet started in ${session ?? "an installed browser"} takes over a computer with the code`, real, async t => {
    const { srv, enroll, hosts, browser } = await setup(t);
    const [draugr, hephaistos] = hosts;
    const pending = await enroll("New device");
    let saved;
    const device = await pending.startNewFleet(newPhrase, "words",
      { session, installed: !session, save: next => { saved = next.id; } });
    assert.equal(saved, device.id);
    assert.equal((await browser.status()).replacement.restored, false);
    const { revision, state } = await browser.read(0);
    state.items.later = { value: 2 };
    await browser.write(revision, state);
    await browser.status();
    assert.deepEqual((await browser.read(0)).state.items, { tab: { value: 1 }, later: { value: 2 } });
    assert.equal((await browser.status()).routes.filter(r => r.device === browser.id && !r.pending).length > 0, true);

    const code = await device.showMoveCode(newPhrase);
    const joining = await Connect.begin(srv.origin, "Draugr");
    const { result, moved } = await serve(device, () =>
      move(draugr, code.slice(0, 3) + " " + code.slice(3), browser, { id: joining.id, name: "Draugr", system: "Linux" }));
    assert.deepEqual(moved, [{ id: draugr.pin.id, name: "Draugr" }]);
    await joining.status();
    const fleet = await joining.joinMovedFleet(result);
    assert.deepEqual(fleet.hosts.map(h => h.id), [draugr.pin.id]);
    const routes = await joining.routes(await joining.status());
    assert.deepEqual(routes.map(r => r.service).sort(), ["host", "manage", "tet"]);
    const own = await device.routes(await device.status(undefined, session === "web" ? { sessionManage: 1 } : {}));
    assert.ok(own.some(r => r.service === "host" && r.host === draugr.pin.id));

    // Someone can finish on a server later. The host itself runs the exchange.
    assert.equal((await serve(device, () => move(hephaistos, code))).moved[0].name, "Hephaistos");
    assert.deepEqual((await browser.status()).routes.filter(r => !r.pending), []);
    const again = await enroll("Later");
    const { hosts: all } = await again.unlockFleet(newPhrase, undefined, { installed: true });
    assert.equal(all.length, 2);
  });
}

test("a wrong code moves nothing and three of them change it", real, async t => {
  const { enroll, hosts: [draugr] } = await setup(t);
  const device = await (await enroll("Phone")).startNewFleet(newPhrase, "words", { session: "mobile" });
  const first = await device.showMoveCode(newPhrase);
  const wrong = first === "111111" ? "222222" : "111111";
  await serve(device, async () => {
    for (let i = 0; i < 3; i++) await assert.rejects(move(draugr, wrong), { code: "wrong-code" });
    await assert.rejects(move(draugr, first), { code: "wrong-code" });
  });
  const { code } = await device.checkMoves();
  assert.notEqual(code, first);
  await serve(device, () => move(draugr, code));
});

// Connect relays the exchange, so it can put its own key in it.
test("a Connect that swaps the owner key gets no computer", real, async t => {
  const { enroll, hosts: [draugr] } = await setup(t);
  const device = await (await enroll("Phone")).startNewFleet(newPhrase, "words", { session: "mobile" });
  const code = await device.showMoveCode(newPhrase);
  const evil = createECDH("prime256v1").generateKeys("base64url");
  const fetching = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const response = await fetching(url, options);
    if (!url.endsWith("/v1/move") || !String(options.body).includes('"get"')) return response;
    const state = await response.json();
    if (state.answer) state.answer = JSON.stringify({ ...JSON.parse(state.answer), publicKey: evil });
    return Response.json(state);
  });
  let agreed = false;
  await serve(device, () => assert.rejects(draugr.client.moveComputer(code, { hosts: [draugr.pin], agree() { agreed = true; } }),
    { code: "wrong-code" }));
  assert.equal(agreed, false);
});

test("the old passphrase restores the old Fleet for a device outside and inside it", real, async t => {
  const { srv, enroll, hosts: [draugr], browser } = await setup(t);
  const phone = await (await enroll("Phone")).startNewFleet(newPhrase, "words", { session: "mobile" });
  const code = await phone.showMoveCode(newPhrase);
  await serve(phone, () => move(draugr, code));
  const [{ id }] = (await browser.status()).oldFleets;
  await assert.rejects(browser.restoreFleet(newPhrase, id), { status: 403 });
  assert.equal(await browser.restoreFleet(oldPhrase, id), browser);
  assert.equal((await browser.status()).replacement, undefined);
  assert.equal((await phone.status()).replacement.restored, true);
  // The moved computer waits in the other Fleet until someone moves it back.
  await browser.unlockFleet(oldPhrase, undefined, { installed: true });
  const back = await browser.showMoveCode(oldPhrase);
  assert.equal((await serve(browser, () => move(draugr, back))).moved.length, 1);

  const newer = await (await enroll("Web")).startNewFleet(newPhrase, "words", { session: "web" });
  const [old] = (await newer.status()).oldFleets;
  const inside = await newer.restoreFleet(oldPhrase, old.id, { session: "web" });
  assert.notEqual(inside.id, newer.id);
  assert.ok((await inside.routes(await inside.status(undefined, { sessionManage: 1 }))).some(r => r.host === draugr.pin.id));
  assert.ok(srv);
});

// One computer can have a personal binding and another person's. Only this account's owner may change.
// The desktop pairs a computer without writing the account to its binding.
for (const known of [true, false]) test(`connect move changes only the owner of a binding ${known ? "with" : "without"} an account and finishes after an interruption`, real, async t => {
  const { enroll, hosts: [draugr], browser } = await setup(t);
  const home = mkdtempSync(join(tmpdir(), "connect-move-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const secrets = join(home, "userdata/secrets");
  mkdirSync(secrets, { recursive: true, mode: 0o700 });
  const file = join(secrets, "connect.json");
  const before = await draugr.client.status();
  const saved = { environmentId: "e", managerId: before.devices.find(d => d.id === draugr.pin.id).approvedBy,
    ...(known && { accountId: before.accountId }), hostOnly: false, credentials: draugr.client.credentials() };
  writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
  const run = async (...lines) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("../connect/move.mjs", import.meta.url))],
      { env: { ...process.env, NOSTREKA_HOME: home, LANG: "pl_PL.UTF-8", LC_ALL: "" }, stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", data => {
      out += data;
      if (/Kod: $/.test(out)) child.stdin.write((lines.shift() ?? "") + "\n");
    });
    const [code] = await once(child, "exit");
    return { code, out };
  };
  assert.match((await run()).out, /należy już do Twojej obecnej Floty/);
  const device = await (await enroll("Phone")).startNewFleet(newPhrase, "words", { session: "mobile" });
  const code = await device.showMoveCode(newPhrase);
  const { result } = await serve(device, () => run("12", code === "111111" ? "222222" : "111111", code));
  assert.match(result.out, /założono nową Flotę, dzisiaj o/);
  assert.match(result.out, /Kod ma sześć cyfr/);
  assert.match(result.out, /Kod nie pasuje. Pozostałe próby: 2/);
  assert.match(result.out, /Draugr przeniesiony/);
  assert.equal(result.code, 0);
  const after = JSON.parse(readFileSync(file, "utf8"));
  const { managerId } = after;
  assert.notEqual(managerId, saved.managerId);
  assert.deepEqual(after, { ...saved, managerId });

  // Connect moved the computer back, but the process ended before it saved that.
  const [{ id }] = (await browser.status()).oldFleets;
  await browser.restoreFleet(oldPhrase, id);
  await browser.unlockFleet(oldPhrase, undefined, { installed: true });
  const back = await browser.showMoveCode(oldPhrase);
  const { waiting, restored } = await movable([home]);
  assert.equal(restored, true);
  await serve(browser, () => waiting[0].client.moveComputer(back, { hosts: waiting.map(describe), agree: move => agree(waiting, move) }));
  assert.equal(JSON.parse(readFileSync(file, "utf8")).managerId, managerId);
  assert.match((await run()).out, /przeniesiony/);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).managerId, saved.managerId);

  // Connect names an owner that this computer never accepted. Nobody may call that moved.
  writeFileSync(file, JSON.stringify({ ...saved, managerId }), { mode: 0o600 });
  writeFileSync(file + ".move", JSON.stringify({ owner: managerId }), { mode: 0o600 });
  await assert.rejects(movable([home]), { code: "move-unfinished" });
  assert.equal((await run()).code, 1);
});
