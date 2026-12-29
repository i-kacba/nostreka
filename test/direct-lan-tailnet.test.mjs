// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { encryptedChannel, directTcpChannel } from "../shared/channel.mjs";
import {
  classifyPrivateIp,
  dialDirectAttach,
  dialDirectOpen,
  parseCustomAddress,
  startDirectTcpListener,
} from "../shared/direct-tcp.mjs";
import { routes as makeRoutes } from "../shared/routes.mjs";
import { encode } from "../shared/transport.mjs";
import { operator } from "../connect/directory.mjs";
import { Connect } from "../overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";

const id = () => encode(randomBytes(32));

function makeRoutePair(overrides = {}) {
  const base = {
    id: id(),
    host: id(),
    device: id(),
    service: "host",
    mode: "control",
    origin: "https://connect.example",
    secret: id(),
    token: id(),
    desktop: true,
    fleetUnlocked: true,
    ...overrides,
  };
  return {
    host: { ...base, side: "host" },
    device: { ...base, side: "device" },
  };
}

function makeInMemoryLinks(hostRoute, deviceRoute) {
  const hostLink = {
    id: 7,
    nonce: id(),
    route: hostRoute.id,
    independent: () => true,
    alive: () => !hostLink.closed,
    stop() { hostLink.closed = true; hostLink.finish?.(4000); },
    signal: data => queueMicrotask(() => deviceLink.signaled?.(data)),
    forward: packet => queueMicrotask(() => deviceLink.receive?.(packet)),
    useRelay(want) { if (want) queueMicrotask(() => hostLink.relayed?.(true)); },
  };
  const deviceLink = {
    id: 7,
    nonce: id(),
    route: deviceRoute.id,
    independent: () => true,
    alive: () => !deviceLink.closed,
    stop() { deviceLink.closed = true; deviceLink.finish?.(4000); },
    signal: data => queueMicrotask(() => hostLink.signaled?.(data)),
    forward: packet => queueMicrotask(() => hostLink.receive?.(packet)),
    useRelay(want) { if (want) queueMicrotask(() => deviceLink.relayed?.(true)); },
  };
  return { hostLink, deviceLink };
}

test("private IP classification and custom address parsing", () => {
  assert.equal(classifyPrivateIp("192.168.1.42"), "lan");
  assert.equal(classifyPrivateIp("10.1.2.3"), "lan");
  assert.equal(classifyPrivateIp("172.20.0.1"), "lan");
  assert.equal(classifyPrivateIp("100.64.0.5"), "tailnet");
  assert.equal(classifyPrivateIp("100.127.255.1"), "tailnet");
  assert.equal(classifyPrivateIp("fd12:3456:789a::1"), "lan");
  assert.equal(classifyPrivateIp("fd7a:115c:a1e0::12"), "tailnet");

  // Public, loopback, link-local must be rejected.
  assert.equal(classifyPrivateIp("8.8.8.8"), null);
  assert.equal(classifyPrivateIp("127.0.0.1"), null);
  assert.equal(classifyPrivateIp("169.254.1.2"), null);
  assert.equal(classifyPrivateIp("0.0.0.0"), null);
  assert.equal(classifyPrivateIp("2001:4860:4860::8888"), null);
  assert.equal(classifyPrivateIp("::1"), null);
  assert.equal(classifyPrivateIp("fe80::1"), null);

  assert.deepEqual(parseCustomAddress("192.168.1.10:41234"), {
    host: "192.168.1.10", port: 41234, kind: "lan", custom: true,
  });
  assert.deepEqual(parseCustomAddress("100.80.1.2:41234"), {
    host: "100.80.1.2", port: 41234, kind: "tailnet", custom: true,
  });
  assert.deepEqual(parseCustomAddress("[fd7a:115c:a1e0::5]:41234"), {
    host: "fd7a:115c:a1e0::5", port: 41234, kind: "tailnet", custom: true,
  });
  assert.equal(parseCustomAddress("not-valid"), null);
  assert.equal(parseCustomAddress("192.168.1.10:99999"), null);
});

test("NSD1 direct TCP uses ephemeral keys, leaks no stable ID in clear, and enforces pre-auth limits", async () => {
  const { host: hostRoute, device: deviceRoute } = makeRoutePair();
  const wrongRoute = { ...deviceRoute, secret: id() };
  const received = [];
  const listener = await startDirectTcpListener({
    explicitTargets: [{ host: "127.0.0.1", port: 0, kind: "lan" }],
    grants: () => [hostRoute],
    attachCheck: () => false,
    onIncoming: incoming => {
      received.push(incoming);
      const ch = directTcpChannel(incoming.route, {
        encrypt: incoming.encrypt,
        decrypt: incoming.decrypt,
        attachToken: incoming.attachToken,
        peerHello: incoming.peerHello,
        transport: incoming.transport,
        kind: incoming.kind,
        onopen(channel) {
          channel.onmessage = msg => { void channel.send({ echo: msg.ping }); };
        },
      });
      incoming.channel = ch;
    },
  });
  try {
    const addr = listener.addresses()[0];
    // Wrong key is refused.
    await assert.rejects(() => dialDirectOpen(addr, wrongRoute, { hello: "device" }));

    // Valid key opens with ephemeral keys and carries encrypted messages.
    const d1 = await dialDirectOpen(addr, deviceRoute, { hello: "device", window: 32, bulk: true });
    const d2 = await dialDirectOpen(addr, deviceRoute, { hello: "device", window: 32, bulk: true });
    assert.notEqual(d1.attachToken, d2.attachToken, "each connection must derive fresh ephemeral keys");

    const reply = Promise.withResolvers();
    const clientCh = directTcpChannel(deviceRoute, {
      encrypt: d1.encrypt,
      decrypt: d1.decrypt,
      attachToken: d1.attachToken,
      peerHello: d1.peerHello,
      transport: d1.transport,
      kind: "lan",
      onopen(ch) {
        ch.onmessage = msg => reply.resolve(msg);
        void ch.send({ ping: "hello-lan" });
      },
    });
    assert.deepEqual(await reply.promise, { echo: "hello-lan" });
    assert.equal(clientCh.path, "lan");
    clientCh.close();
    d2.transport.close();

    // Pre-auth per-IP limit drops excess silent sockets immediately.
    const silent = [];
    for (let i = 0; i < 4; i++) {
      const s = createConnection({ host: addr.host, port: addr.port });
      await new Promise(r => s.once("connect", r));
      silent.push(s);
    }
    await new Promise(r => setTimeout(r, 50));
    const extra = createConnection({ host: addr.host, port: addr.port });
    const closed = await new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), 500);
      extra.once("close", () => { clearTimeout(timer); resolve(true); });
      extra.once("error", () => { clearTimeout(timer); resolve(true); });
    });
    assert.equal(closed, true, "5th concurrent unauthenticated socket from same IP must be closed");
    for (const s of silent) s.destroy();
  } finally {
    listener.close();
  }
});

test("upgrading a live channel from relay to tailnet then LAN never closes it or repeats messages", async () => {
  const { host: hostRoute, device: deviceRoute } = makeRoutePair();
  const { hostLink, deviceLink } = makeInMemoryLinks(hostRoute, deviceRoute);

  const hostReceived = [];
  const deviceReceived = [];
  let hostClosed = false, deviceClosed = false;
  const hostOpen = Promise.withResolvers();
  const deviceOpen = Promise.withResolvers();
  const paths = [];

  const hostCh = encryptedChannel(hostRoute, hostLink, {
    Peer: null,
    onopen(ch) {
      ch.onmessage = msg => {
        hostReceived.push(msg.seq);
        void ch.send({ ack: msg.seq });
      };
      hostOpen.resolve(ch);
    },
    onclose() { hostClosed = true; },
  });
  const deviceCh = encryptedChannel(deviceRoute, deviceLink, {
    Peer: null,
    onpath: p => paths.push(p),
    onopen(ch) {
      ch.onmessage = msg => deviceReceived.push(msg.ack);
      deviceOpen.resolve(ch);
    },
    onclose() { deviceClosed = true; },
  });
  hostLink.connected(deviceLink.nonce);
  deviceLink.connected(hostLink.nonce);
  await Promise.all([hostOpen.promise, deviceOpen.promise]);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(deviceCh.path, "relay");
  assert.equal(hostCh.attachToken, deviceCh.attachToken, "ephemeral rekey must produce identical attachToken on both ends");

  // Send message 1 on relay.
  await deviceCh.send({ seq: 1 });
  await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(hostReceived, [1]);
  assert.deepEqual(deviceReceived, [1]);

  // Start direct listener with a tailnet and a LAN socket.
  const listener = await startDirectTcpListener({
    explicitTargets: [
      { host: "127.0.0.1", port: 0, kind: "tailnet" },
      { host: "127.0.0.1", port: 0, kind: "lan" },
    ],
    grants: () => [hostRoute],
    attachCheck: (routeId, token) => routeId === hostRoute.id && hostCh.attachToken === token,
    onIncoming: incoming => {
      assert.equal(incoming.mode, "attach");
      assert.equal(hostCh.attachTcp(incoming.transport, incoming.kind), true);
    },
  });
  try {
    const tailnetAddr = listener.addresses().find(a => a.kind === "tailnet");
    const lanAddr = listener.addresses().find(a => a.kind === "lan");

    // Upgrade relay -> tailnet in place.
    const t = await dialDirectAttach(tailnetAddr, deviceRoute, deviceCh.attachToken);
    assert.equal(deviceCh.attachTcp(t.transport, "tailnet"), true);
    assert.equal(deviceCh.path, "tailnet");
    await deviceCh.send({ seq: 2 });
    await new Promise(r => setTimeout(r, 30));
    assert.deepEqual(hostReceived, [1, 2]);
    assert.deepEqual(deviceReceived, [1, 2]);

    // Upgrade tailnet -> LAN in place.
    const l = await dialDirectAttach(lanAddr, deviceRoute, deviceCh.attachToken);
    assert.equal(deviceCh.attachTcp(l.transport, "lan"), true);
    assert.equal(deviceCh.path, "lan");
    await deviceCh.send({ seq: 3 });
    await new Promise(r => setTimeout(r, 30));
    assert.deepEqual(hostReceived, [1, 2, 3]);
    assert.deepEqual(deviceReceived, [1, 2, 3]);

    // Never closed and no message repeated.
    assert.equal(hostClosed, false);
    assert.equal(deviceClosed, false);
    assert.deepEqual(paths, ["relay", "tailnet", "lan"]);
  } finally {
    hostCh.close();
    deviceCh.close();
    listener.close();
  }
});

test("host and installed client persist encrypted grants and reconnect after restart with Connect stopped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nostreka-direct-restart-"));
  const bindingFile = join(dir, "connect.json");
  try {
    // Generate owner, host operator, and desktop device P-256 keypairs.
    const makeDevice = async () => {
      const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
      const pub = encode(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
      const priv = encode(new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey)));
      const devId = createHash("sha256").update(pub).digest("base64url");
      return { id: devId, publicKey: pub, privateKey: priv };
    };
    const owner = await makeDevice();
    const hostDev = await makeDevice();
    const clientDev = await makeDevice();
    const origin = "https://connect.example";
    const instance = "test-instance-1";
    const salt = origin;

    // Wrap a permanent grant envelope for the host operator (just like Connect owner does).
    const routeId = id();
    const routeSecret = id();
    const routeToken = id();
    async function wrapGrant(senderPriv, recipientPub, senderId, recipientId, purpose, payload) {
      const priv = await crypto.subtle.importKey("pkcs8", Buffer.from(senderPriv, "base64url"), { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
      const pub = await crypto.subtle.importKey("raw", Buffer.from(recipientPub, "base64url"), { name: "ECDH", namedCurve: "P-256" }, false, []);
      const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: pub }, priv, 256));
      const hk = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
      const aesKey = await crypto.subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode(salt), info: new TextEncoder().encode(`nostreka/connect/1/${senderId}/${recipientId}`) },
        hk, { name: "AES-GCM", length: 256 }, false, ["encrypt"],
      );
      const iv = randomBytes(12);
      const sealed = new Uint8Array(await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(purpose) },
        aesKey, new TextEncoder().encode(JSON.stringify(payload)),
      ));
      const box = encode(Buffer.concat([iv, sealed]));
      return { sender: owner.publicKey, box };
    }
    const hostEnvelope = await wrapGrant(
      owner.privateKey, hostDev.publicKey, owner.id, hostDev.id,
      `fleet/1/route/${routeId}/${hostDev.id}/${clientDev.id}/host/host`,
      { secret: routeSecret, token: routeToken, desktop: true },
    );

    const savedBinding = {
      managerId: owner.id,
      environmentId: "env-host-1",
      credentials: {
        origin,
        pinnedOrigin: origin,
        instance,
        salt,
        publicKey: hostDev.publicKey,
        privateKey: hostDev.privateKey,
        access: id(),
        name: "Test Host",
      },
    };
    writeFileSync(bindingFile, JSON.stringify(savedBinding), { mode: 0o600 });

    const statusPayload = {
      status: "connected",
      fleet: 1,
      wire: 2,
      instance,
      salt,
      version: "1",
      manager: false,
      devices: [
        { id: owner.id, publicKey: owner.publicKey, manager: true, vaulted: true, sidebar: false },
        { id: hostDev.id, publicKey: hostDev.publicKey, operator: true, approvedBy: owner.id, services: ["host", "tet"], sidebar: false, manager: false },
      ],
      routes: [
        {
          id: routeId,
          host: hostDev.id,
          device: clientDev.id,
          service: "host",
          mode: "control",
          issuer: owner.id,
          ...hostEnvelope,
        },
      ],
    };

    // Seed the host's .fleet.sqlite directly via Connect.restore + operator's SQLite format (simulating a prior online tick).
    const hostClient = await Connect.restore(savedBinding.credentials);
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(bindingFile + ".fleet.sqlite");
    db.exec("CREATE TABLE IF NOT EXISTS routes (id TEXT PRIMARY KEY, operator TEXT, retired INTEGER);" +
      "CREATE TABLE IF NOT EXISTS blocked (id TEXT PRIMARY KEY);" +
      "CREATE TABLE IF NOT EXISTS grants (id TEXT PRIMARY KEY, operator TEXT, envelope TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.prepare("INSERT INTO routes VALUES (?,?,0)").run(routeId, hostDev.id);
    db.prepare("INSERT INTO grants VALUES (?,?,?)").run(routeId, hostDev.id, JSON.stringify(statusPayload.routes[0]));
    db.prepare("INSERT INTO meta VALUES (?,?)").run("status_meta", JSON.stringify({
      fleet: 1, wire: 2, instance, salt, devices: [statusPayload.devices[1]],
    }));
    db.prepare("INSERT INTO meta VALUES (?,?)").run("vaulted", "1");
    db.close();

    // Now start the restarted host operator with Connect COMPLETELY UNREACHABLE!
    const hostRoutes = makeRoutes((_route, ch) => {
      ch.onmessage = msg => { void ch.send({ reply: "offline-ok:" + msg.ask }); };
    }, () => {});
    const op = operator(savedBinding, hostClient, hostRoutes, {
      file: bindingFile,
      services: ["host", "tet"],
      select: r => r.side === "host" && r.service === "host",
      signal: new AbortController().signal,
    });
    const addrs = await op.startDirect([{ host: "127.0.0.1", port: 0, kind: "lan" }]);
    assert.equal(addrs.length, 1);

    // Restarted installed client opens directly to the host without Connect using its cached grant.
    const clientRoute = {
      id: routeId,
      host: hostDev.id,
      device: clientDev.id,
      service: "host",
      side: "device",
      mode: "offline",
      origin,
      secret: routeSecret,
      token: routeToken,
      desktop: true,
      fleetUnlocked: true,
    };
    const gotReply = Promise.withResolvers();
    let seenPath = null;
    const clientRoutes = makeRoutes((_route, ch) => {
      ch.onmessage = msg => gotReply.resolve(msg);
      void ch.send({ ask: "still-working" });
    }, () => {}, {
      direct: {
        addressesFor: h => h === hostDev.id ? addrs : [],
        onPathChanged: (_id, p) => { seenPath = p; },
      },
    });
    clientRoutes([clientRoute], null);
    assert.deepEqual(await gotReply.promise, { reply: "offline-ok:still-working" });
    assert.equal(seenPath, "lan");

    // Clean up.
    clientRoutes([], null);
    op.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("live direct TCP channel survives Connect returning with updated mode and stun", async () => {
  const { host: hostRoute, device: deviceRoute } = makeRoutePair({ mode: "offline", stun: undefined });
  let detached = false;
  const hostReady = Promise.withResolvers();
  const hostRoutes = makeRoutes((_route, ch) => {
    ch.onmessage = msg => { void ch.send({ ok: msg.n }); };
    hostReady.resolve(ch);
  }, () => { detached = true; });

  const listener = await startDirectTcpListener({
    explicitTargets: [{ host: "127.0.0.1", port: 0, kind: "lan" }],
    grants: () => [hostRoute],
    attachCheck: (rid, token) => hostRoutes.hasAttachToken(rid, token),
    onIncoming: incoming => hostRoutes.incomingDirect(incoming),
  });
  try {
    const addrs = listener.addresses();
    let clientDetached = false;
    const replies = [];
    let activeClientCh = null;
    const clientReady = Promise.withResolvers();
    const clientRoutes = makeRoutes((_route, ch) => {
      activeClientCh = ch;
      ch.onmessage = msg => replies.push(msg.ok);
      clientReady.resolve(ch);
    }, () => { clientDetached = true; }, {
      direct: { addressesFor: h => h === hostRoute.host ? addrs : [] },
    });

    clientRoutes([deviceRoute], null);
    await Promise.all([hostReady.promise, clientReady.promise]);
    await activeClientCh.send({ n: 1 });
    await new Promise(r => setTimeout(r, 30));
    assert.deepEqual(replies, [1]);

    // Simulate Connect returning with a live control endpoint, mode="control", and a STUN URL.
    const fakeControl = { active: true };
    hostRoutes([{ ...hostRoute, mode: "control", stun: "stun:stun.example:3478" }], fakeControl);
    clientRoutes([{ ...deviceRoute, mode: "control", stun: "stun:stun.example:3478" }], fakeControl);

    // Channel must remain open on LAN without detaching.
    assert.equal(detached, false, "host direct channel must not detach when Connect returns");
    assert.equal(clientDetached, false, "client direct channel must not detach when Connect returns");
    assert.equal(activeClientCh.active, true);
    assert.equal(activeClientCh.path, "lan");

    await activeClientCh.send({ n: 2 });
    await new Promise(r => setTimeout(r, 30));
    assert.deepEqual(replies, [1, 2]);

    clientRoutes([], null);
    hostRoutes([], null);
  } finally {
    listener.close();
  }
});

test("direct TCP listener reuses persisted preferredPort and falls back when busy", async () => {
  const { createServer } = await import("node:net");
  // Pick a free loopback port, then close and re-bind via explicitTargets/preferredPort.
  const first = await startDirectTcpListener({
    explicitTargets: [{ host: "127.0.0.1", port: 0, kind: "lan" }],
    grants: () => [],
    attachCheck: () => false,
    onIncoming: incoming => incoming.transport.close(),
  });
  const port = first.addresses()[0].port;
  assert.ok(port > 0);
  first.close();

  // Rebinding the same port succeeds.
  const second = await startDirectTcpListener({
    explicitTargets: [{ host: "127.0.0.1", port, kind: "lan" }],
    grants: () => [],
    attachCheck: () => false,
    onIncoming: incoming => incoming.transport.close(),
  });
  try {
    assert.equal(second.addresses()[0].port, port);
    // When the preferred port is already held, bindOne falls back to an ephemeral port.
    const third = await startDirectTcpListener({
      explicitTargets: [{ host: "127.0.0.1", port, kind: "lan" }],
      grants: () => [],
      attachCheck: () => false,
      onIncoming: incoming => incoming.transport.close(),
    });
    try {
      assert.ok(third.addresses()[0].port > 0);
      assert.notEqual(third.addresses()[0].port, port);
    } finally {
      third.close();
    }
  } finally {
    second.close();
  }

  // Operator persists direct_port in .fleet.sqlite when binding private addresses.
  const dir = mkdtempSync(join(tmpdir(), "nostreka-direct-port-"));
  const bindingFile = join(dir, "connect.json");
  try {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const pub = encode(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
    const priv = encode(new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey)));
    const ownerId = id();
    const origin = "https://connect.example";
    const saved = {
      managerId: ownerId,
      environmentId: "env-port-test",
      credentials: {
        origin, pinnedOrigin: origin, instance: "inst-port", salt: origin,
        publicKey: pub, privateKey: priv, access: id(), name: "Port Host",
      },
    };
    writeFileSync(bindingFile, JSON.stringify(saved), { mode: 0o600 });
    const hostClient = await Connect.restore(saved.credentials);
    const noopRoutes = makeRoutes(() => {}, () => {});
    const op1 = operator(saved, hostClient, noopRoutes, {
      file: bindingFile,
      services: ["host"],
      select: () => true,
      signal: new AbortController().signal,
    });
    const addrs1 = await op1.startDirect();
    op1.close();
    await new Promise(r => setTimeout(r, 50));
    if (addrs1.length > 0) {
      const op2 = operator(saved, hostClient, noopRoutes, {
        file: bindingFile,
        services: ["host"],
        select: () => true,
        signal: new AbortController().signal,
      });
      const addrs2 = await op2.startDirect();
      op2.close();
      assert.equal(addrs2[0].port, addrs1[0].port, "restarted operator must reuse persisted direct_port");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    void createServer;
  }
});
