// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { operator } from "../connect/directory.mjs";
import { attachControl } from "../shared/control.mjs";

const id = () => randomBytes(32).toString("base64url");

function setup(t, greeting = {}) {
  const dir = mkdtempSync(join(tmpdir(), "operator-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, "connect.json");
  const origin = "https://connect.invalid", instance = id(), managerId = id(), accountId = id();
  const saved = { managerId, accountId, owner: "test", credentials: { origin, pinnedOrigin: origin, salt: origin, instance } };
  writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
  const self = { id: id(), operator: true, services: ["tet"], approvedBy: managerId };
  const host = { id: id() };
  const devices = [self, { id: managerId, manager: true }];
  const a = { id: id(), host: self.id, device: id(), side: "host", service: "tet", mode: "control" };
  const b = { ...a, id: id() };
  const c = { id: id(), device: self.id, host: host.id, side: "device", service: "tools", mode: "control" };
  const status = { status: "connected", fleet: 1, wire: 2, version: 1, accountId, instance, salt: origin };
  let socket;
  t.mock.property(globalThis, "WebSocket", class {
    readyState = 1;
    sent = [];
    send(data) { this.sent.push(JSON.parse(data)); }
    constructor(url) {
      if (!url.endsWith("/v2/control")) return;
      socket = this;
      const ready = { type: "ready", wire: 2, version: 1, leaseMs: 15000, maxFrame: 65536, ...greeting };
      queueMicrotask(() => {
        this.onopen();
        this.onmessage({ data: JSON.stringify(ready) });
      });
    }
    close() { this.readyState = 3; }
  });
  const client = {
    id: self.id, origin,
    attach: () => ({ wire: 2, ticket: id(), instance, relay: "wss://connect.invalid/v2/relay" }),
    routes(snapshot, pin) {
      assert.equal(pin, managerId);
      return snapshot.routes.filter(r => !r.pending);
    },
    retire: async () => { throw new Error("Lost retirement acknowledgement."); },
  };
  return { file, saved, self, host, devices, a, b, c, status, client, socket: () => socket };
}

// A rolled-back directory must not revive deleted, retired or blocked grants after a host restart.
test("an operator remembers withdrawals across restarts, including outbound tools", async t => {
  const { file, saved, self, host, devices, a, b, c, status, client, socket } = setup(t);
  const { managerId } = saved;
  async function restart(routes, peers = devices, change = false) {
    let version = 1, accepted, authorized;
    client.status = async (_signal, options) => {
      assert.equal(options.sessionManage, 1);
      return { ...status, version, devices: peers, routes };
    };
    const update = (list, _control, policy) => { accepted = list; authorized = policy?.authorized; };
    update.prune = update.pause = update.independent = () => {};
    const directory = operator(saved, client, update, {
      file, services: self.services, select: () => true, signal: new AbortController().signal,
    });
    try {
      await directory.tick();
      assert.equal(socket().sent[0].sessionManage, 1);
      if (change) {
        // Pairing another device must not interrupt any already verified channel.
        socket().onmessage({ data: JSON.stringify({ type: "changed", version: ++version, sequence: 1 }) });
        assert.deepEqual(accepted, routes);
        assert.ok(authorized());
        await directory.tick();
      }
      return accepted;
    } finally { directory.close(); }
  }
  assert.deepEqual(await restart([a, b, c], devices, true), [a, b, c]);
  await assert.rejects(restart([{ ...a, pending: true }, c], [...devices, { ...host, blocked: true }]),
    /Lost retirement acknowledgement/);
  const fresh = { ...a, id: id() };
  const edit = { ...a, id: id(), service: "guidance", tetRouteId: a.id };
  assert.deepEqual(await restart([edit, a, b, c, { ...c, id: id() }, fresh]), [fresh]);
});

test("a dedicated operator keeps an existing management grant classified across restarts and withdrawal", async t => {
  const { file, saved, self, devices, a, status, client } = setup(t);
  const grant = { ...a, service: "manage" };
  async function restart(routes) {
    client.status = async () => ({ ...status, devices, routes });
    const update = () => {};
    update.prune = update.pause = update.independent = () => {};
    const directory = operator(saved, client, update, {
      file, services: self.services, select: () => true, signal: new AbortController().signal,
    });
    try { await directory.tick(); } finally { directory.close(); }
    using db = new DatabaseSync(file + ".fleet.sqlite", { readOnly: true });
    return db.prepare("SELECT managed, retired FROM routes JOIN contact_scope USING(operator) WHERE id=?").get(grant.id);
  }
  for (const [routes, retired] of [[[grant], 0], [[grant], 0], [[], 1], [[grant], 1]]) {
    const row = await restart(routes);
    assert.equal(row.managed, 1 - retired);
    assert.equal(row.retired, retired);
  }
});

test("a merged contact retires management and refuses stale routes even on an older directory", async t => {
  const { file, saved, self, devices, a, status, client } = setup(t);
  const grant = { ...a, id: id(), service: "manage" };
  let contactOnly, retirements = 0, accepted;
  client.status = async () => ({ ...status, devices, routes: [a, grant], contactOnly });
  client.retireManagement = async () => { retirements++; contactOnly = [self.id]; };
  const update = list => { accepted = list; };
  update.prune = update.pause = update.independent = () => {};
  for (const support of [undefined, [], [self.id]]) {
    contactOnly = support;
    const directory = operator(saved, client, update, {
      file, contactOnly: true, services: self.services, select: () => true, signal: new AbortController().signal,
    });
    try {
      await directory.tick();
      assert.deepEqual(accepted.map(r => r.id), [a.id]);
    } finally { directory.close(); }
  }
  assert.equal(retirements, 1);
});

// A combined Tet home must not keep dialing peers when its local engine has no bridge.
test("the operator advertises and opens peer routes only while the bridge is available", async t => {
  const { file, saved, self, devices, a, c, status, client, socket } = setup(t);
  delete saved.owner;
  writeFileSync(file, JSON.stringify(saved));
  self.services = ["host", "tet"];
  const routes = [a, { ...c, service: "peer" }];
  client.status = async () => ({ ...status, devices, routes });
  let ready = false, accepted;
  const update = list => { accepted = list; };
  update.prune = update.pause = update.independent = () => {};
  const directory = operator(saved, client, update, {
    file, services: self.services, select: () => true, signal: new AbortController().signal,
    peerAvailable: () => ready,
  });
  t.after(() => directory.close());
  for (ready of [false, true, false]) {
    await directory.tick();
    assert.equal(socket().sent[0].peer, ready ? 1 : undefined);
    assert.deepEqual(accepted, ready ? routes : [a]);
  }
});

// Turning Browser off acts on the confirmed listing, so one that overtakes the control event must not reach it.
test("an operator confirms a listing only at the live control version", async t => {
  const { file, saved, self, devices, a, status, client, socket } = setup(t);
  const seen = [], confirmed = [];
  client.status = async () => ({ ...status, version: 2, devices, routes: [a] });
  const update = () => {};
  update.prune = update.pause = update.independent = () => {};
  const directory = operator(saved, client, update, {
    file, services: self.services, select: () => true, signal: new AbortController().signal,
    reconcile: routes => { seen.push(routes); }, onStatus: (_status, id, routes) => { confirmed.push([id, routes]); },
  });
  t.after(() => directory.close());
  await directory.tick();
  assert.deepEqual([seen[0], confirmed], [[a], []]);
  socket().onmessage({ data: JSON.stringify({ type: "changed", version: 2, sequence: 1 }) });
  await directory.tick();
  assert.deepEqual(confirmed, [[self.id, [a]]]);
});

// Background opens must not renew an idle session, and repeated use must be throttled independently per channel.
test("a session reports foreground use once per hour on each live channel", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const { client, a, socket } = setup(t);
  const control = await attachControl(client.origin, client.attach(), { web: true });
  t.after(() => control.close());
  const uses = () => socket().sent.filter(m => m.type === "use").map(m => m.channel);
  const receive = message => socket().onmessage({ data: JSON.stringify(message) });
  function open(channel, background) {
    const route = { ...a, id: id(), side: "device", origin: client.origin, secret: id(), session: true };
    const result = control.open(route, { Peer: null, background });
    const request = socket().sent.findLast(m => m.type === "open");
    assert.equal(request.background, background || undefined);
    result.recordUse();
    receive({ type: "pending", request: request.nonce, id: route.id, channel });
    receive({ type: "connected", id: route.id, channel, nonce: id() });
    return result;
  }
  const first = open(1, true), second = open(2, true), foreground = open(3, false);
  assert.deepEqual(uses(), []);
  first.recordUse();
  first.recordUse();
  foreground.recordUse();
  now = 3_599_999;
  first.recordUse();
  second.recordUse();
  assert.deepEqual(uses(), [1, 2]);
  now++;
  first.recordUse();
  second.recordUse();
  foreground.recordUse();
  first.close();
  now += 3_600_000;
  first.recordUse();
  assert.deepEqual(uses(), [1, 2, 1, 3]);
});

// A delayed reply must survive the next challenge, but cannot renew from receipt or move a lease backwards.
test("operator leases accept outstanding challenges by send time", async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"] });
  t.mock.method(performance, "now", Date.now);
  const { client, a, socket } = setup(t);
  let channel;
  const control = await attachControl(client.origin, client.attach(), {
    onoffer(_, offer, source) {
      channel = source.open({ ...a, origin: client.origin, secret: id() }, { Peer: null }, offer);
    },
  });
  t.after(() => control.close());
  const receive = message => socket().onmessage({ data: JSON.stringify(message) });
  receive({ type: "open", id: a.id, channel: 1 });
  await Promise.resolve();
  receive({ type: "connected", id: a.id, channel: 1, nonce: id() });
  t.mock.timers.tick(5000);
  t.mock.timers.tick(5000);
  const leases = socket().sent.filter(m => m.type === "lease");
  assert.equal(leases.length, 2);
  t.mock.timers.tick(200);
  receive(leases[0]);
  t.mock.timers.tick(4800);
  // Inspect the per-frame guard independently of the handshake timer.
  t.mock.timers.setTime(15500);
  assert.ok(channel.active);
  receive(socket().sent.filter(m => m.type === "lease")[2]);
  receive(leases[1]);
  t.mock.timers.setTime(29999);
  assert.ok(channel.active);
  t.mock.timers.setTime(30000);
  assert.equal(channel.active, false);
});

// An unavailable status endpoint must neither disconnect a valid route nor authorize a new one from stale state.
test("directory retries preserve only current leases and apply withdrawals immediately", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  t.mock.method(performance, "now", Date.now);
  const { file, saved, self, devices, a, status, client, socket } = setup(t);
  let policy, routes, failure, calls = 0, incoming = 0;
  client.status = async () => {
    calls++;
    if (failure) throw Object.assign(new Error(), { status: failure });
    return { ...status, devices, routes: [a] };
  };
  const update = (list, _, next) => { routes = list; policy = next; };
  update.prune = list => { routes = list; };
  update.pause = () => { routes = []; };
  update.independent = () => false;
  update.incoming = () => { incoming++; };
  const directory = operator(saved, client, update, {
    file, services: self.services, select: () => true, signal: new AbortController().signal,
  });
  t.after(() => directory.close());
  await directory.tick();
  const initial = socket();
  failure = 503;
  t.mock.timers.tick(6000);
  await directory.tick();
  assert.equal(calls, 2);
  assert.ok(policy.authorized());
  assert.deepEqual(routes, [a]);
  initial.onmessage({ data: JSON.stringify({ type: "open", id: a.id, channel: 1 }) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(incoming, 0);
  failure = null;
  t.mock.timers.tick(1500);
  await directory.tick();
  assert.equal(calls, 3);
  assert.equal(socket(), initial);
  initial.onmessage({ data: JSON.stringify({ type: "open", id: a.id, channel: 2 }) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(incoming, 1);
  failure = 503;
  t.mock.timers.tick(8000);
  await directory.tick();
  assert.ok(policy.authorized());
  t.mock.timers.tick(7000);
  assert.equal(policy.authorized(), false);
  await assert.rejects(directory.tick(), { status: 503 });
  assert.deepEqual(routes, []);
  failure = null;
  t.mock.timers.tick(2000);
  await directory.tick();
  socket().onclose({ code: 4000 });
  assert.deepEqual(routes, []);
  await directory.tick();
  failure = 403;
  t.mock.timers.tick(6000);
  await assert.rejects(directory.tick(), { status: 403 });
  assert.deepEqual(routes, []);
});

// Connect used to take a working direct channel down with it. A withdrawal on this host must still end it at once,
// even while Connect accepts requests and never answers them.
test("an operator keeps independent channels through an outage until a local withdrawal", async t => {
  const { file, saved, self, devices, a, b, status, client, socket } = setup(t);
  let hang = false, control;
  const live = new Set(), ended = [];
  client.status = signal => hang ? new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))
    : { ...status, devices, routes: [a, b] };
  const update = (list, next) => { control = next; if (list.length) list.forEach(r => live.add(r.id)); else live.clear(); };
  update.prune = list => { for (const id of live) if (!list.some(r => r.id === id)) { live.delete(id); ended.push(id); } };
  update.pause = options => { assert.deepEqual(options, { removed: true }); };
  update.independent = id => live.has(id);
  const directory = operator(saved, client, update, {
    file, services: self.services, select: () => true, signal: new AbortController().signal,
  });
  t.after(() => directory.close());
  await directory.tick();
  hang = true;
  socket().onclose({ code: 1006 });
  assert.equal(control.active, false);
  assert.deepEqual([...live], [a.id, b.id]);
  void directory.tick();
  using db = new DatabaseSync(file + ".fleet.sqlite", { timeout: 1000 });
  db.prepare("UPDATE routes SET retired=1 WHERE id=?").run(a.id);
  const deadline = Date.now() + 5000;
  while (!ended.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual([ended, [...live]], [[a.id], [b.id]]);
  writeFileSync(file, JSON.stringify({ ...saved, managerId: id() }));
  while (live.size && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(live.size, 0);
});

// Both ends run the real protocol. Connect only passes their messages on, and the data channel is a pair of queues.
test("only an installed device's direct channel outlives Connect", async t => {
  const origin = "https://connect.invalid";
  const sockets = [], peers = [];
  const deliver = (socket, message) => queueMicrotask(() => socket.onmessage?.({ data: JSON.stringify(message) }));
  t.mock.property(globalThis, "WebSocket", class {
    readyState = 1;
    bufferedAmount = 0;
    constructor(url) {
      if (!url.endsWith("/v2/control")) return;
      const side = sockets.push(this) - 1;
      this.other = () => sockets[1 - side];
      queueMicrotask(() => this.onopen());
    }
    send(data) {
      const v = JSON.parse(data);
      if (v.ticket) deliver(this, { type: "ready", wire: 2, version: 1, leaseMs: 15000, maxFrame: 65536 });
      else if (v.type === "open") {
        this.nonce = v.nonce;
        deliver(this, { type: "pending", request: v.nonce, id: v.id, channel: 1 });
        deliver(this.other(), { type: "open", id: v.id, channel: 1 });
      } else if (v.type === "accept") {
        deliver(this, { type: "connected", id: v.id, channel: 1, nonce: this.other().nonce });
        deliver(this.other(), { type: "connected", id: v.id, channel: 1, nonce: v.nonce });
      } else if (v.type === "signal") deliver(this.other(), v);
    }
    close() { this.readyState = 3; }
  });
  class Peer {
    iceGatheringState = "complete";
    connectionState = "connected";
    constructor() { peers.push(this); }
    createDataChannel() {
      const peer = this;
      return this.data = { readyState: "open", send(buffer) {
        const other = peers.find(p => p !== peer);
        queueMicrotask(() => other.data.onmessage?.({ data: buffer }));
      } };
    }
    createOffer() { return { type: "offer", sdp: "" }; }
    createAnswer() { return { type: "answer", sdp: "" }; }
    setLocalDescription(value) { this.localDescription = value; }
    setRemoteDescription() { return Promise.resolve(); }
    close() { peers.find(p => p !== this)?.data.onclose?.(); }
  }
  for (const [name, grant, direct, survives] of [
    ["installed", {}, true, true],
    ["installed, relay only", {}, false, false],
    ["web", { web: true }, true, false],
    ["temporary", { expires: Date.now() + 60_000 }, true, false],
  ]) {
    sockets.length = peers.length = 0;
    const route = { id: id(), host: id(), device: id(), service: "host", secret: id(), token: id(), origin, ...grant };
    const info = { wire: 2, ticket: id(), relay: "wss://connect.invalid/v2/relay" };
    let host;
    const hosting = await attachControl(origin, info, { services: ["host"], onoffer(_, offer, control) {
      host = control.open({ ...route, side: "host" }, { Peer }, offer);
    } });
    const using = await attachControl(origin, info);
    const opened = Promise.withResolvers();
    const device = using.open({ ...route, side: "device" }, { Peer, onopen: opened.resolve });
    await opened.promise;
    while (!host.active || peers.length < 2) await new Promise(setImmediate);
    if (direct) {
      peers.forEach(peer => peer.data.onopen());
      assert.deepEqual([host.path, device.path], ["direct", "direct"], name);
    }
    sockets.forEach(socket => socket.onclose({ code: 1006 }));
    assert.deepEqual([hosting.active, using.active], [false, false], name);
    assert.deepEqual([host.active, device.active], [survives, survives], name);
    if (survives) {
      const received = Promise.withResolvers();
      host.onmessage = received.resolve;
      await device.send({ id: 1, text: "still here" });
      assert.deepEqual(await received.promise, { id: 1, text: "still here" });
      const ended = Promise.withResolvers();
      device.onclose = ended.resolve;
      host.close();
      await ended.promise;
      assert.equal(device.active, false);
    }
    hosting.close();
    using.close();
  }
});

// An older server closes the connection of an operator that sends it a message it does not know.
for (const [server, greeting] of [["a server that knows them", { links: 1 }], ["an older server", {}]]) {
  test("an operator's links and their withdrawal with " + server, async t => {
    const { file, saved, devices, status, client, socket } = setup(t, greeting);
    client.status = async () => ({ ...status, devices, routes: [] });
    const update = Object.assign(() => {}, { prune() {}, incoming() {} });
    const first = [{ id: id(), auth: id(), expires: Date.now() + 60_000 }];
    let list = first, origin, changed;
    const links = { find() {}, announced: () => list, connected(value) { origin = value; },
      subscribe(listener) { changed = listener; return () => { changed = null; }; } };
    const directory = operator(saved, client, update, {
      file, services: ["tet"], select: () => true, signal: new AbortController().signal, links,
    });
    t.after(() => directory.close());
    await directory.tick();
    list = [];
    changed();
    assert.deepEqual(socket().sent.filter(m => m.type === "links").map(m => m.links), greeting.links ? [first, []] : []);
    assert.equal(origin, greeting.links ? client.origin : null);
    directory.close();
    assert.deepEqual([origin, changed], [null, null]);
  });
}
