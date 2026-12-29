// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { operator } from "../connect/directory.mjs";
import { encryptedChannel } from "../shared/channel.mjs";
import { routes } from "../shared/routes.mjs";

const id = () => randomBytes(32).toString("base64url");
const encode = data => Buffer.from(data).toString("base64url");

async function signer() {
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const publicKey = encode(await crypto.subtle.exportKey("raw", keys.publicKey));
  const owner = createHash("sha256").update(publicKey).digest("base64url");
  return async (instance, target) => {
    const body = Buffer.from(JSON.stringify(["nostreka/owner-block/1", instance, owner, target]));
    const signature = encode(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, body));
    return { instance, owner, target, publicKey, signature };
  };
}

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "owner-block-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, "connect.json"), instance = id(), target = id(), host = id();
  const sign = await signer(), block = await sign(instance, target);
  const origin = "https://connect.invalid", managerId = block.owner, accountId = id();
  const saved = { managerId, accountId, owner: "test", credentials: { origin, pinnedOrigin: origin, salt: origin, instance } };
  writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
  const services = ["tet"], manager = { id: managerId, manager: true, vaulted: true, publicKey: block.publicKey };
  const devices = [manager, { id: host, operator: true, approvedBy: managerId, services }];
  const grant = (device, service) => ({ id: id(), host, device, service, side: "host", mode: "control", secret: id() });
  const safe = grant(id(), "tet"), lost = grant(target, "tet"), other = grant(target, "guidance");
  const status = { status: "connected", fleet: 1, wire: 2, version: 1, accountId, instance, salt: origin,
    devices, routes: [safe, lost, other] };
  let socket;
  t.mock.property(globalThis, "WebSocket", class {
    readyState = 1;
    constructor() {
      socket = this;
      queueMicrotask(() => {
        this.onopen();
        this.onmessage({ data: JSON.stringify({ type: "ready", wire: 2, version: 1, leaseMs: 15000, maxFrame: 65536 }) });
      });
    }
    send() {}
    close() { this.readyState = 3; }
  });
  const client = {
    id: host, origin, status: async () => status, routes: async snapshot => snapshot.routes,
    attach: () => ({ wire: 2, ticket: id(), instance, relay: "wss://connect.invalid/v2/relay" }),
  };
  function start(update, reconcile) {
    const directory = operator(saved, client, update, { file, services, select: () => true,
      signal: new AbortController().signal, reconcile });
    t.after(() => directory.close());
    return directory;
  }
  return { file, block, sign, manager, safe, lost, other, start, status, socket: () => socket };
}

// Keep the real encrypted channels, replacing their transport with two queues.
function pair(route, options) {
  function link() {
    return { id: 1, nonce: id(), alive: () => true, independent: () => true, useRelay() {},
      forward(packet) { this.peer.receive(packet); }, signal(data) { this.peer.signaled(data); },
      stop() { this.finish(); this.peer.finish(); } };
  }
  const a = link(), b = link(), hosting = Promise.withResolvers(), calling = Promise.withResolvers();
  a.peer = b;
  b.peer = a;
  const host = encryptedChannel(route, a, { ...options, onopen(channel) { hosting.resolve(options.onopen(channel)); } });
  const device = encryptedChannel({ ...route, side: "device" }, b, { Peer: null, onopen: calling.resolve });
  a.relayed(true);
  b.relayed(true);
  a.connected(b.nonce);
  b.connected(a.nonce);
  return { host, device, ready: Promise.all([hosting.promise, calling.promise]) };
}

test("a signed block over a surviving channel closes every target grant and survives restart", { timeout: 10000 }, async t => {
  const { file, block, safe, lost, other, start, socket } = await setup(t);
  const hooks = registerHooks({ resolve: (name, context, next) => name === "werift"
    ? { url: "data:text/javascript,export const RTCPeerConnection=null", shortCircuit: true } : next(name, context) });
  t.after(() => hooks.deregister());
  const channels = new Map(), opened = new Map();
  const update = routes((route, channel) => opened.set(route.id, channel), () => {});
  let control;
  const directory = start(Object.assign((list, source, policy) => {
    control = source;
    update(list, source, policy);
  }, update));
  await directory.tick();
  control.open = (route, options) => {
    const channel = pair(route, options);
    channels.set(route.id, channel);
    return channel.host;
  };
  for (const grant of [safe, lost, other]) {
    await update.incoming(grant.id, 1, control);
    await channels.get(grant.id).ready;
  }
  socket().onclose({ code: 1006 });
  assert.equal(control.active, false);
  assert.equal(await channels.get(safe.id).device.blockDevice(block), true);
  assert.deepEqual([safe, lost, other].map(r => opened.get(r.id).active), [true, false, false]);
  assert.equal(await channels.get(safe.id).device.blockDevice(block), true);
  using db = new DatabaseSync(file + ".fleet.sqlite", { readOnly: true });
  assert.deepEqual(db.prepare("SELECT id FROM blocked").all().map(row => row.id), [block.target]);
  directory.close();
  let listed;
  const restarted = start(Object.assign(list => { listed = list; }, { prune() {} }));
  await restarted.tick();
  assert.deepEqual(listed, [safe]);
});

test("a block of this host ends control and guest access along with all grants", async t => {
  const { block, sign, safe, start, socket } = await setup(t);
  let apply, grants;
  const update = Object.assign((list, _, policy) => {
    grants = list;
    apply = policy?.onOwnerBlock;
  }, { prune(list) { grants = list; } });
  const directory = start(update);
  await directory.tick();
  assert.equal(await apply(await sign(block.instance, safe.host)), true);
  assert.deepEqual(grants, []);
  assert.equal(socket().readyState, 3);
  await assert.rejects(directory.tick(), { status: 403 });
  directory.close();
  await assert.rejects(start(update).tick(), { status: 403 });
});

test("a refresh already reconciling old grants cannot reopen a blocked device", async t => {
  const { block, safe, start, status, socket } = await setup(t);
  let apply;
  const updates = [];
  const update = Object.assign((list, _, policy) => {
    apply = policy?.onOwnerBlock;
    updates.push(list);
  }, { prune() {} });
  const directory = start(update, async () => {
    if (apply) assert.equal(await apply(block), true);
  });
  await directory.tick();
  socket().onmessage({ data: JSON.stringify({ type: "changed", version: ++status.version, sequence: 1 }) });
  await directory.tick();
  assert.deepEqual(updates, [status.routes, [safe]]);
});

test("only the confirmed separate owner can sign for this installation, and failed writes get no acknowledgement", async t => {
  const { file, block, sign, manager, start } = await setup(t);
  let apply;
  const update = Object.assign((_, control, policy) => { apply = policy?.onOwnerBlock; }, { prune() {} });
  for (const vaulted of [undefined, 1, true]) {
    manager.vaulted = vaulted;
    const directory = start(update);
    await directory.tick();
    if (vaulted !== true) {
      assert.equal(await apply(block), false);
      directory.close();
    }
  }
  const foreign = await (await signer())(block.instance, block.target);
  for (const invalid of [null, foreign, { ...foreign, owner: block.owner }, await sign(id(), block.target),
    await sign(block.instance, block.owner), { ...block, target: id() }, { ...block, signature: block.signature + "=" }]) {
    assert.equal(await apply(invalid), false);
  }
  using db = new DatabaseSync(file + ".fleet.sqlite");
  db.exec("CREATE TRIGGER unavailable BEFORE INSERT ON blocked BEGIN SELECT RAISE(FAIL, 'unavailable'); END");
  assert.equal(await apply(block), false);
  assert.deepEqual(db.prepare("SELECT id FROM blocked").all(), []);
});
