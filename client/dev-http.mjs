// SPDX-License-Identifier: MPL-2.0
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, request } from "node:http";

const header = "x-nostreka-preview";

// One request or WebSocket of a page to its local server, which sees its own loopback address.
// `connect` opens the connection and `allowed` checks the caller.
export function forwarder({ port, host, origin, signal, connect, allowed = () => true }) {
  const upstream = "localhost:" + port;
  return async function forward(req, res, head) {
    const upgrade = head !== undefined;
    if (signal.aborted || req.headers.host !== host || !allowed(req.headers) ||
        !req.url.startsWith("/") || req.url.startsWith("//") || req.url.includes("\\") ||
        (upgrade && req.headers.upgrade?.toLowerCase() !== "websocket")) {
      if (upgrade) return res.destroy();
      return res.writeHead(403).end();
    }
    const stop = new AbortController();
    res.once("close", () => stop.abort());
    const socket = await connect(AbortSignal.any([signal, stop.signal]));
    if (signal.aborted || res.destroyed) return socket.destroy();
    const headers = { ...req.headers, host: upstream };
    delete headers[header];
    delete headers["proxy-authorization"];
    delete headers["proxy-connection"];
    if (headers.origin === origin) headers.origin = "http://" + upstream;
    if (headers.referer?.startsWith(origin + "/"))
      headers.referer = "http://" + upstream + headers.referer.slice(origin.length);
    if (!upgrade) headers.connection = "close";
    const out = request({ createConnection: () => socket, method: req.method, headers, path: req.url });
    out.on("error", () => res.destroy());
    out.on("response", reply => {
      if (upgrade) return res.destroy();
      const { headers } = reply;
      if (headers.location) {
        const url = URL.parse(headers.location);
        if (url && url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
            Number(url.port || 80) === port)
          headers.location = origin + url.pathname + url.search + url.hash;
      }
      if (headers["access-control-allow-origin"] === "http://" + upstream)
        headers["access-control-allow-origin"] = origin;
      res.writeHead(reply.statusCode, headers);
      reply.on("error", () => res.destroy()).pipe(res);
    });
    out.on("upgrade", (reply, peer, first) => {
      if (!upgrade) return peer.destroy();
      res.write("HTTP/1.1 101 Switching Protocols\r\n");
      for (let i = 0; i < reply.rawHeaders.length; i += 2)
        res.write(reply.rawHeaders[i] + ": " + reply.rawHeaders[i + 1] + "\r\n");
      res.write("\r\n");
      if (first.length) res.write(first);
      if (head.length) peer.write(head);
      peer.on("error", () => res.destroy());
      res.pipe(peer).pipe(res);
    });
    req.pipe(out);
  };
}

// Both desktop Gecko and remote Firefox attest the originating tab in browser chrome.
export async function listenDevServer({ port, protocol = "http" }, lifetime, connect, onClose) {
  const id = randomUUID();
  const proof = randomBytes(32).toString("base64url");
  const server = createServer();
  const connections = new Set();
  const controller = new AbortController();
  const { signal } = controller;
  function close() {
    if (signal.aborted) return;
    lifetime.removeEventListener("abort", close);
    controller.abort();
    server.close();
    for (const socket of connections) socket.destroy();
    onClose?.(id);
  }
  lifetime.addEventListener("abort", close, { once: true });
  try {
    lifetime.throwIfAborted();
    if (protocol !== "http" || !Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error("Only HTTP development servers are supported.");
    server.on("connection", socket => {
      connections.add(socket);
      socket.once("close", () => connections.delete(socket));
      socket.on("error", () => socket.destroy());
    });
    server.maxConnections = 32;
    server.listen({ host: "127.0.0.1", port: 0, signal });
    await once(server, "listening", { signal });
    const host = "nostreka-" + id + ".localhost:" + server.address().port;
    const origin = "http://" + host;
    const forward = forwarder({ port, host, origin, signal, connect,
      allowed: headers => headers[header] === proof });
    server.on("request", (req, res) => {
      forward(req, res).catch(() => {
        if (res.headersSent || res.destroyed) return res.destroy();
        res.writeHead(502, { "content-type": "text/plain", "cache-control": "no-store" });
        res.end("The development server is unavailable.");
      });
    });
    server.on("upgrade", (req, socket, head) => {
      forward(req, socket, head).catch(() => socket.destroy());
    });
    return { id, origin, proof };
  } catch (error) {
    close();
    throw error;
  }
}
