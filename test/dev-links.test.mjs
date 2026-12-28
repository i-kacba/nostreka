// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { changeDevLink, devLinks } from "../build/seszat/client/dev-links.mjs";
import { devLinks as publishLinks } from "../build/seszat/connect/dev-links.mjs";

function computer(capabilities = { devLinks: true }) {
  const expiresAt = "2026-12-29T08:00:00.000Z", calls = [];
  const links = ["own", "other"].map(threadId => ({ id: "link-" + threadId, threadId, port: 3000, path: "/",
    url: "https://" + threadId + ".example.org/", createdAt: expiresAt, expiresAt }));
  const client = {
    async *subscribe() { yield { available: true, online: true, links }; },
    async rpc(_, input) {
      calls.push(input);
      if (input.port === 1) throw Object.assign(new Error("Nothing is listening."), { _tag: "DevLinkError" });
      return input.port && { ...links[0], port: input.port };
    },
  };
  return { host: { name: "Work", config: { environment: { capabilities } }, client }, calls };
}

test("a conversation shows and stops only its own public links", async () => {
  const { host, calls } = computer(), { signal } = new AbortController();
  const { links } = await devLinks(host, "own", signal);
  assert.deepEqual(links, [{ id: "link-own", url: "https://own.example.org/", port: 3000, expiresAt: "2026-12-29T08:00:00.000Z" }]);
  await changeDevLink(host, "own", { op: "stop", id: "link-other" }, signal);
  assert.deepEqual(calls, []);
  await changeDevLink(host, "own", { op: "stop", id: "link-own" }, signal);
  assert.equal((await changeDevLink(host, "own", { op: "create", port: 8080 }, signal)).port, 8080);
  assert.deepEqual(calls, [{ id: "link-own" }, { threadId: "own", port: 8080 }]);
  await assert.rejects(changeDevLink(host, "own", { op: "create", port: 1 }, signal), { status: 409 });
  await assert.rejects(changeDevLink(host, "own", { op: "create", port: 70000 }, signal), { status: 400 });
});

test("an older computer is never asked about public links", async () => {
  const { host, calls } = computer({});
  assert.equal(await devLinks(host, "own", AbortSignal.timeout(1000)), null);
  await assert.rejects(changeDevLink(host, "own", { op: "create", port: 3000 }, AbortSignal.timeout(1000)), { status: 403 });
  assert.deepEqual(calls, []);
});

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return server.address().port;
}

test("a visitor who leaves takes the connection to the local server along", { timeout: 15000 }, async t => {
  const random = () => randomBytes(32).toString("base64url");
  const site = http.createServer((_, res) => res.write("data: first\n\n"));
  site.on("upgrade", (_, socket) => {
    socket.on("error", () => {});
    socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n");
  });
  const port = await listen(t, site);
  // Connect asks the computer for a connection and gets it as an upgrade.
  const gateway = http.createServer((_, res) => res.writeHead(200, { "content-type": "application/json" })
    .end(JSON.stringify({ ticket: random() })));
  const visits = [];
  gateway.on("upgrade", (_, socket) => {
    socket.on("error", () => {});
    socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: nostreka-link\r\nconnection: upgrade\r\n\r\n");
    visits.shift()(socket);
  });
  const origin = "http://127.0.0.1:" + await listen(t, gateway);
  let control;
  t.mock.property(globalThis, "WebSocket", class {
    constructor() { control = this; setImmediate(() => this.onopen()); }
    send() { setImmediate(() => this.onmessage({ data: JSON.stringify({ type: "ready", host: "link.example.org" }) })); }
    close() {}
  });
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const key = async (format, value) => Buffer.from(await crypto.subtle.exportKey(format, value)).toString("base64url");
  const home = await mkdtemp(join(tmpdir(), "dev-links-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = join(home, "connect.json");
  await writeFile(file, JSON.stringify({ managerId: random(), credentials: { origin, pinnedOrigin: origin, name: "Work",
    instance: random(), salt: origin, access: random(), publicKey: await key("raw", pair.publicKey),
    privateKey: await key("pkcs8", pair.privateKey) } }), { mode: 0o600 });

  const open = new Set();
  const publisher = publishLinks(file, { onStatus() {}, async dial() {
    // Like Seszat, this no longer hears the signal once it has returned the stream.
    const stream = createConnection({ port, host: "127.0.0.1" });
    stream.on("error", () => {});
    open.add(stream);
    stream.once("close", () => open.delete(stream));
    await once(stream, "connect");
    return stream;
  } });
  t.after(() => publisher.close());
  const label = "a".repeat(26);
  await publisher.publish([{ id: "link", label, port, expiresAt: Date.now() + 60_000 }]);
  for (const upgrade of ["", "connection: upgrade\r\nupgrade: websocket\r\n"]) {
    const visit = Promise.withResolvers();
    visits.push(visit.resolve);
    control.onmessage({ data: JSON.stringify({ type: "visit", label, ticket: random() }) });
    const visitor = await visit.promise;
    visitor.write("GET /events HTTP/1.1\r\nhost: " + label + ".link.example.org\r\n" + upgrade + "\r\n");
    await once(visitor, "data");
    assert.equal(open.size, 1);
    visitor.destroy();
    for (let i = 0; i < 40 && open.size; i++) await delay(25);
    assert.equal(open.size, 0, "the local server still serves " + (upgrade ? "a WebSocket" : "an event stream"));
  }
});
