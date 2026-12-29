// SPDX-License-Identifier: MPL-2.0
// Direct encrypted TCP listener and dialer for LAN and tailnet (`nostreka/direct/1`).
// Wire-compatible with `host/src/connect/direct_tcp.rs`.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createConnection, createServer, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { encode, decode } from "./transport.mjs";

const utf8 = new TextEncoder();
const text = new TextDecoder("utf-8", { fatal: true });
const MAGIC = Buffer.from("NSD1");
const HELLO_LEN = 133;
const MAX_MODE_FRAME = 4096;
const MAX_PACKET_FRAME = 65536;
const HANDSHAKE_TIMEOUT = 5000;
const MAX_UNAUTH_GLOBAL = 32;
const MAX_UNAUTH_PER_IP = 4;
const RATE_WINDOW_MS = 10_000;
const MAX_ATTEMPTS_PER_WINDOW = 12;
const ZERO_NONCE = new Uint8Array(12);
const MODE_AAD = utf8.encode("nostreka/direct/1/mode");

export function classifyPrivateIp(ip) {
  const family = isIP(ip);
  if (family === 4) {
    const parts = ip.split(".").map(Number);
    if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const [a, b] = parts;
    // Loopback, link-local, unspecified, multicast, broadcast.
    if (a === 127 || a === 0 || (a === 169 && b === 254) || a >= 224) return null;
    // RFC 6598 CGNAT (100.64.0.0/10) — Tailscale tailnet.
    if (a === 100 && (b & 0xc0) === 64) return "tailnet";
    // RFC 1918 private LAN.
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return "lan";
    return null;
  }
  if (family === 6) {
    const lower = ip.toLowerCase().split("%")[0];
    if (lower === "::1" || lower === "::" || lower.startsWith("fe80:") || lower.startsWith("ff")) return null;
    const firstHex = lower.split(":")[0];
    if (!firstHex) return null;
    const seg0 = parseInt(firstHex, 16);
    if (!Number.isFinite(seg0)) return null;
    // RFC 4193 ULA (fc00::/7).
    if ((seg0 & 0xfe00) === 0xfc00) {
      if (lower.startsWith("fd7a:115c:a1e0:")) return "tailnet";
      return "lan";
    }
    return null;
  }
  return null;
}

export function listPrivateIps() {
  const ifaces = networkInterfaces();
  const seen = new Map();
  for (const entries of Object.values(ifaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal) continue;
      const ip = entry.address.split("%")[0];
      const kind = classifyPrivateIp(ip);
      if (kind && !seen.has(ip)) seen.set(ip, { ip, kind, family: isIP(ip) });
    }
  }
  return [...seen.values()].sort((a, b) => {
    const kr = (a.kind === "tailnet") - (b.kind === "tailnet");
    if (kr) return kr;
    const fr = (a.family === 6) - (b.family === 6);
    if (fr) return fr;
    return a.ip.localeCompare(b.ip);
  });
}

export function parseCustomAddress(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 255) return null;
  let host, portStr;
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    if (end < 2 || trimmed[end + 1] !== ":") return null;
    host = trimmed.slice(1, end);
    portStr = trimmed.slice(end + 2);
  } else {
    const colon = trimmed.lastIndexOf(":");
    if (colon < 1 || trimmed.indexOf(":") !== colon) return null;
    host = trimmed.slice(0, colon);
    portStr = trimmed.slice(colon + 1);
  }
  if (!/^\d{1,5}$/.test(portStr)) return null;
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (!host || /\s/.test(host)) return null;
  const ipKind = classifyPrivateIp(host);
  const kind = ipKind ?? (host.toLowerCase().endsWith(".ts.net") ? "tailnet" : "lan");
  return { host, port, kind, custom: true };
}

export function formatAddress({ host, port }) {
  return host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
}

export async function generateEphemeralKeypair() {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return { privateKey: pair.privateKey, publicKey: pub };
}

function computeLookupTag(secretBytes, clientNonce, clientEphPub) {
  return createHmac("sha256", secretBytes)
    .update("nostreka/direct/1/tag")
    .update(clientNonce)
    .update(clientEphPub)
    .digest();
}

function computeConfirm(keyBytes, label, clientNonce, serverNonce) {
  return createHmac("sha256", keyBytes)
    .update(label)
    .update(clientNonce)
    .update(serverNonce)
    .digest();
}

async function deriveDirectKeys(route, ownEphPrivate, peerEphPubBytes, serverNonce, clientNonce, serverEphPub, clientEphPub) {
  if (peerEphPubBytes.length !== 65 || peerEphPubBytes[0] !== 0x04) throw new Error("Invalid ephemeral key.");
  const peerKey = await crypto.subtle.importKey("raw", peerEphPubBytes, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: peerKey }, ownEphPrivate, 256));
  const secret = decode(route.secret);
  const ikm = new Uint8Array(secret.length + shared.length);
  ikm.set(secret, 0);
  ikm.set(shared, secret.length);
  const material = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const salt = decode(route.id);
  const base = [
    "nostreka/direct/1",
    route.id,
    route.host,
    route.device,
    route.service,
    encode(serverNonce),
    encode(clientNonce),
    encode(serverEphPub),
    encode(clientEphPub),
  ];
  async function expand(sender) {
    const bits = await crypto.subtle.deriveBits({
      name: "HKDF",
      hash: "SHA-256",
      salt,
      info: utf8.encode(JSON.stringify([...base, sender])),
    }, material, 256);
    return new Uint8Array(bits);
  }
  const [hostKeyBytes, deviceKeyBytes, attachBytes] = await Promise.all([
    expand("host"),
    expand("device"),
    expand("attach-token"),
  ]);
  const [hostCipher, deviceCipher] = await Promise.all([
    crypto.subtle.importKey("raw", hostKeyBytes, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]),
    crypto.subtle.importKey("raw", deviceKeyBytes, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]),
  ]);
  const serverConfirm = computeConfirm(hostKeyBytes, "nostreka/direct/1/server-confirm", clientNonce, serverNonce);
  const clientConfirm = computeConfirm(deviceKeyBytes, "nostreka/direct/1/client-confirm", clientNonce, serverNonce);
  return {
    hostCipher,
    deviceCipher,
    attachToken: encode(attachBytes),
    serverConfirm,
    clientConfirm,
  };
}

class SocketReader {
  #socket;
  #chunks = [];
  #buffered = 0;
  #waiter = null;
  #ended = false;
  #onData;
  #onEnd;

  constructor(socket) {
    this.#socket = socket;
    this.#onData = chunk => {
      this.#chunks.push(chunk);
      this.#buffered += chunk.length;
      this.#flush();
    };
    this.#onEnd = () => {
      this.#ended = true;
      this.#flush();
    };
    socket.on("data", this.#onData);
    socket.on("close", this.#onEnd);
    socket.on("error", this.#onEnd);
  }

  #flush() {
    const w = this.#waiter;
    if (!w) return;
    if (this.#buffered >= w.need) {
      this.#waiter = null;
      w.resolve(this.#take(w.need));
    } else if (this.#ended) {
      this.#waiter = null;
      w.reject(new Error("Closed."));
    }
  }

  #take(n) {
    const out = Buffer.allocUnsafe(n);
    let offset = 0;
    while (offset < n) {
      const head = this.#chunks[0];
      const take = Math.min(head.length, n - offset);
      head.copy(out, offset, 0, take);
      offset += take;
      this.#buffered -= take;
      if (take === head.length) this.#chunks.shift();
      else this.#chunks[0] = head.subarray(take);
    }
    return out;
  }

  readExact(n) {
    if (this.#buffered >= n) return Promise.resolve(this.#take(n));
    if (this.#ended) return Promise.reject(new Error("Closed."));
    return new Promise((resolve, reject) => {
      this.#waiter = { need: n, resolve, reject };
    });
  }

  async readFrame(maxLen) {
    const lenBuf = await this.readExact(4);
    const len = lenBuf.readUInt32BE(0);
    if (!len || len > maxLen) throw new Error("Invalid frame length.");
    return this.readExact(len);
  }

  detach() {
    this.#socket.off("data", this.#onData);
    this.#socket.off("close", this.#onEnd);
    this.#socket.off("error", this.#onEnd);
    const remaining = this.#buffered ? Buffer.concat(this.#chunks, this.#buffered) : null;
    this.#chunks = [];
    this.#buffered = 0;
    return remaining;
  }
}

function writeFrame(socket, bytes) {
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(bytes.length, 0);
  return new Promise((resolve, reject) => {
    if (socket.destroyed) return reject(new Error("Closed."));
    socket.write(Buffer.concat([header, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)]), err => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function createTcpTransport(socket, kind, leftover) {
  let closed = false;
  let chunks = leftover?.length ? [leftover] : [];
  let buffered = leftover?.length ?? 0;
  let onpacket = null;
  let onclose = null;

  function drain() {
    while (!closed && buffered >= 4) {
      const head = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, buffered);
      if (chunks.length > 1) chunks = [head];
      const len = head.readUInt32BE(0);
      if (!len || len > MAX_PACKET_FRAME) {
        close();
        return;
      }
      if (buffered < 4 + len) return;
      const frame = new Uint8Array(head.subarray(4, 4 + len));
      if (buffered === 4 + len) {
        chunks = [];
        buffered = 0;
      } else {
        chunks = [head.subarray(4 + len)];
        buffered -= 4 + len;
      }
      onpacket?.(frame);
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    chunks = [];
    buffered = 0;
    socket.destroy();
    onclose?.();
  }

  socket.on("data", chunk => {
    if (closed) return;
    chunks.push(chunk);
    buffered += chunk.length;
    if (buffered > 1024 * 1024) return close();
    drain();
  });
  socket.on("close", close);
  socket.on("error", close);

  return {
    kind,
    get open() { return !closed && !socket.destroyed; },
    set onpacket(fn) { onpacket = fn; if (fn && buffered) drain(); },
    set onclose(fn) { onclose = fn; if (fn && closed) fn(); },
    send(packet) {
      if (closed || socket.destroyed || packet.length > MAX_PACKET_FRAME) return false;
      const header = Buffer.allocUnsafe(4);
      header.writeUInt32BE(packet.length, 0);
      try {
        socket.write(header);
        socket.write(Buffer.from(packet.buffer, packet.byteOffset, packet.byteLength));
        return true;
      } catch {
        close();
        return false;
      }
    },
    close,
  };
}

function withTimeout(promise, ms, socket) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("Handshake timeout."));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function startDirectTcpListener({ grants, attachCheck, onIncoming, onAddressesChanged, explicitTargets, preferredPort: initialPort = 0 }) {
  let closed = false;
  let unauthGlobal = 0;
  const perIp = new Map();
  const servers = new Map();
  let preferredPort = Number.isInteger(initialPort) && initialPort > 0 && initialPort <= 65535 ? initialPort : 0;
  let currentAddresses = [];

  function enterPreAuth(ip) {
    if (unauthGlobal >= MAX_UNAUTH_GLOBAL) return null;
    const now = Date.now();
    if (perIp.size > 256) {
      for (const [k, v] of perIp) {
        v.attempts = v.attempts.filter(t => now - t <= RATE_WINDOW_MS);
        if (!v.active && !v.attempts.length) perIp.delete(k);
      }
    }
    let entry = perIp.get(ip);
    if (!entry) {
      entry = { active: 0, attempts: [] };
      perIp.set(ip, entry);
    }
    entry.attempts = entry.attempts.filter(t => now - t <= RATE_WINDOW_MS);
    if (entry.active >= MAX_UNAUTH_PER_IP || entry.attempts.length >= MAX_ATTEMPTS_PER_WINDOW) return null;
    unauthGlobal++;
    entry.active++;
    entry.attempts.push(now);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      unauthGlobal = Math.max(0, unauthGlobal - 1);
      entry.active = Math.max(0, entry.active - 1);
      if (!entry.active && !entry.attempts.length) perIp.delete(ip);
    };
  }

  async function handleSocket(socket, kind) {
    const ip = socket.remoteAddress || "unknown";
    const release = enterPreAuth(ip);
    if (!release) {
      socket.destroy();
      return;
    }
    socket.setNoDelay(true);
    const reader = new SocketReader(socket);
    try {
      await withTimeout((async () => {
        const hello = await reader.readExact(HELLO_LEN);
        if (!hello.subarray(0, 4).equals(MAGIC)) throw new Error("Bad magic.");
        const clientNonce = new Uint8Array(hello.subarray(4, 36));
        const clientEphPub = new Uint8Array(hello.subarray(36, 101));
        if (clientEphPub[0] !== 0x04) throw new Error("Invalid key.");
        const tag = hello.subarray(101, 133);

        const list = grants();
        let matched = null;
        for (const route of list) {
          if (route.side !== "host" || route.web === true || route.expires !== undefined) continue;
          const expected = computeLookupTag(decode(route.secret), clientNonce, clientEphPub);
          if (timingSafeEqual(expected, tag)) {
            matched = route;
            break;
          }
        }
        if (!matched) throw new Error("Unknown grant.");

        const serverNonce = new Uint8Array(randomBytes(32));
        const serverEph = await generateEphemeralKeypair();
        const derived = await deriveDirectKeys(
          matched,
          serverEph.privateKey,
          clientEphPub,
          serverNonce,
          clientNonce,
          serverEph.publicKey,
          clientEphPub,
        );

        const serverHello = Buffer.concat([
          MAGIC,
          Buffer.from(serverNonce),
          Buffer.from(serverEph.publicKey),
          derived.serverConfirm,
        ]);
        await new Promise((resolve, reject) => socket.write(serverHello, err => err ? reject(err) : resolve()));

        const sealedMode = await reader.readFrame(MAX_MODE_FRAME);
        const plainMode = new Uint8Array(await crypto.subtle.decrypt({
          name: "AES-GCM",
          iv: ZERO_NONCE,
          additionalData: MODE_AAD,
        }, derived.deviceCipher, sealedMode));
        const modeVal = JSON.parse(text.decode(plainMode));
        const confirmBytes = typeof modeVal.confirm === "string" ? decode(modeVal.confirm) : null;
        if (!confirmBytes || confirmBytes.length !== 32 || !timingSafeEqual(confirmBytes, derived.clientConfirm)) {
          throw new Error("Bad confirm.");
        }

        if (modeVal.mode === "open") {
          const peerHello = modeVal.hello;
          if (peerHello?.hello !== "device") throw new Error("Bad hello.");
          const reply = utf8.encode(JSON.stringify({
            ok: true,
            hello: {
              hello: "host",
              ownerBlock: true,
              window: 32,
              bulk: true,
              addresses: currentAddresses,
            },
          }));
          const sealedReply = new Uint8Array(await crypto.subtle.encrypt({
            name: "AES-GCM",
            iv: ZERO_NONCE,
            additionalData: MODE_AAD,
          }, derived.hostCipher, reply));
          await writeFrame(socket, sealedReply);
          const leftover = reader.detach();
          release();
          const transport = createTcpTransport(socket, kind, leftover);
          onIncoming({
            mode: "open",
            route: matched,
            kind,
            encrypt: derived.hostCipher,
            decrypt: derived.deviceCipher,
            attachToken: derived.attachToken,
            peerHello,
            transport,
          });
        } else if (modeVal.mode === "attach") {
          const token = typeof modeVal.token === "string" ? modeVal.token : "";
          if (!token || !attachCheck(matched.id, token)) throw new Error("Unknown attach token.");
          const reply = utf8.encode(JSON.stringify({ ok: true, addresses: currentAddresses }));
          const sealedReply = new Uint8Array(await crypto.subtle.encrypt({
            name: "AES-GCM",
            iv: ZERO_NONCE,
            additionalData: MODE_AAD,
          }, derived.hostCipher, reply));
          await writeFrame(socket, sealedReply);
          const leftover = reader.detach();
          release();
          const transport = createTcpTransport(socket, kind, leftover);
          onIncoming({
            mode: "attach",
            route: matched,
            kind,
            token,
            transport,
          });
        } else {
          throw new Error("Unsupported mode.");
        }
      })(), HANDSHAKE_TIMEOUT, socket);
    } catch {
      release();
      reader.detach();
      socket.destroy();
    }
  }

  async function bindOne(host, port, kind) {
    const server = createServer(socket => { void handleSocket(socket, kind); });
    const tryListen = p => new Promise((resolve, reject) => {
      const onErr = err => { server.off("listening", onOk); reject(err); };
      const onOk = () => { server.off("error", onErr); resolve(server.address().port); };
      server.once("error", onErr);
      server.once("listening", onOk);
      server.listen(p, host);
    });
    let boundPort;
    try {
      boundPort = await tryListen(port);
    } catch {
      if (port === 0) { server.close(); return null; }
      try { boundPort = await tryListen(0); } catch { server.close(); return null; }
    }
    if (!preferredPort) preferredPort = boundPort;
    return { server, addr: { host, port: boundPort, kind } };
  }

  function updateAddresses() {
    currentAddresses = [...servers.values()].map(s => s.addr).sort((a, b) => {
      const kr = (a.kind === "tailnet") - (b.kind === "tailnet");
      if (kr) return kr;
      return a.host.localeCompare(b.host) || a.port - b.port;
    });
  }

  if (explicitTargets) {
    for (const target of explicitTargets) {
      const bound = await bindOne(target.host, target.port ?? 0, target.kind ?? "lan");
      if (bound) servers.set(`${bound.addr.host}:${bound.addr.port}`, bound);
    }
    updateAddresses();
  } else {
    for (const { ip, kind } of listPrivateIps()) {
      const bound = await bindOne(ip, preferredPort, kind);
      if (bound) servers.set(ip, bound);
    }
    updateAddresses();
  }

  let refreshTimer = null;
  if (!explicitTargets) {
    refreshTimer = setInterval(async () => {
      if (closed) return;
      const ips = listPrivateIps();
      const ipSet = new Set(ips.map(i => i.ip));
      let changed = false;
      for (const [ip, entry] of servers) {
        if (!ipSet.has(ip)) {
          entry.server.close();
          servers.delete(ip);
          changed = true;
        }
      }
      for (const { ip, kind } of ips) {
        if (closed) return;
        if (!servers.has(ip)) {
          const bound = await bindOne(ip, preferredPort, kind);
          if (bound) {
            servers.set(ip, bound);
            changed = true;
          }
        }
      }
      if (changed && !closed) {
        updateAddresses();
        onAddressesChanged?.(currentAddresses);
      }
    }, 20_000);
    refreshTimer.unref?.();
  }

  return {
    addresses: () => currentAddresses.slice(),
    close() {
      if (closed) return;
      closed = true;
      if (refreshTimer) clearInterval(refreshTimer);
      for (const entry of servers.values()) entry.server.close();
      servers.clear();
      currentAddresses = [];
    },
  };
}

async function connectHandshake(addr, route, buildMode) {
  const socket = createConnection({ host: addr.host, port: addr.port });
  socket.setNoDelay(true);
  const reader = new SocketReader(socket);
  try {
    return await withTimeout((async () => {
      await new Promise((resolve, reject) => {
        const onErr = err => { socket.off("connect", onOk); reject(err); };
        const onOk = () => { socket.off("error", onErr); resolve(); };
        socket.once("error", onErr);
        socket.once("connect", onOk);
      });
      const clientNonce = new Uint8Array(randomBytes(32));
      const clientEph = await generateEphemeralKeypair();
      const tag = computeLookupTag(decode(route.secret), clientNonce, clientEph.publicKey);
      const clientHello = Buffer.concat([
        MAGIC,
        Buffer.from(clientNonce),
        Buffer.from(clientEph.publicKey),
        tag,
      ]);
      await new Promise((resolve, reject) => socket.write(clientHello, err => err ? reject(err) : resolve()));

      const serverHello = await reader.readExact(HELLO_LEN);
      if (!serverHello.subarray(0, 4).equals(MAGIC)) throw new Error("Bad magic.");
      const serverNonce = new Uint8Array(serverHello.subarray(4, 36));
      const serverEphPub = new Uint8Array(serverHello.subarray(36, 101));
      const serverConfirm = serverHello.subarray(101, 133);

      const derived = await deriveDirectKeys(
        route,
        clientEph.privateKey,
        serverEphPub,
        serverNonce,
        clientNonce,
        serverEphPub,
        clientEph.publicKey,
      );
      if (!timingSafeEqual(derived.serverConfirm, serverConfirm)) throw new Error("Server confirm mismatch.");

      const modeMsg = utf8.encode(JSON.stringify(buildMode(derived)));
      const sealedMode = new Uint8Array(await crypto.subtle.encrypt({
        name: "AES-GCM",
        iv: ZERO_NONCE,
        additionalData: MODE_AAD,
      }, derived.deviceCipher, modeMsg));
      await writeFrame(socket, sealedMode);

      const sealedReply = await reader.readFrame(MAX_MODE_FRAME);
      const plainReply = new Uint8Array(await crypto.subtle.decrypt({
        name: "AES-GCM",
        iv: ZERO_NONCE,
        additionalData: MODE_AAD,
      }, derived.hostCipher, sealedReply));
      const reply = JSON.parse(text.decode(plainReply));
      if (reply?.ok !== true) throw new Error("Refused.");
      const leftover = reader.detach();
      const transport = createTcpTransport(socket, addr.kind || "lan", leftover);
      return { derived, reply, transport };
    })(), HANDSHAKE_TIMEOUT, socket);
  } catch (err) {
    reader.detach();
    socket.destroy();
    throw err;
  }
}

export async function dialDirectOpen(addr, route, clientHello) {
  const { derived, reply, transport } = await connectHandshake(addr, route, d => ({
    mode: "open",
    confirm: encode(d.clientConfirm),
    hello: clientHello,
  }));
  const peerHello = reply.hello ?? {};
  const addresses = Array.isArray(peerHello.addresses) ? peerHello.addresses : [];
  return {
    encrypt: derived.deviceCipher,
    decrypt: derived.hostCipher,
    attachToken: derived.attachToken,
    peerHello,
    addresses,
    transport,
  };
}

export async function dialDirectAttach(addr, route, token) {
  const { reply, transport } = await connectHandshake(addr, route, d => ({
    mode: "attach",
    confirm: encode(d.clientConfirm),
    token,
  }));
  const addresses = Array.isArray(reply.addresses) ? reply.addresses : [];
  return { addresses, transport };
}
