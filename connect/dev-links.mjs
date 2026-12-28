// SPDX-License-Identifier: MPL-2.0
import http from "node:http";
import https from "node:https";
import { addAbortSignal } from "node:stream";
import { forwarder } from "../client/dev-http.mjs";
import { Connect } from "../overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";
import { binding, requireBinding } from "./pair.mjs";

// Rejections matter only to a caller that still waits.
function answer() {
  const waiting = Promise.withResolvers();
  waiting.promise.catch(() => {});
  return waiting;
}

const fail = code => Object.assign(new Error("Could not publish the link."), { code });

// Publishes Seszat's links at Connect, which serves each on its own public
// subdomain. This computer dials out for every connection, and only while a
// link exists. Seszat owns the list and opens the port.
export function devLinks(file, { dial, onStatus }) {
  let links = [], sites = new Map(), session, timer, domain = "", attempts = 0, closed = false;

  // Pages of one link. Its connections end with it, also when Connect is out of reach.
  function site({ id, label, port, expiresAt }) {
    const controller = new AbortController(), { signal } = controller;
    const sockets = new Set();
    let forward;
    const server = http.createServer({ keepAliveTimeout: 60_000, requestTimeout: 0 });
    server.on("request", (req, res) => {
      forward(req, res).catch(() => {
        if (res.headersSent || res.destroyed) return res.destroy();
        // Connect shows its own page for this.
        res.writeHead(502, { "x-nostreka-link": "offline" }).end();
      });
    });
    server.on("upgrade", (req, socket, head) => { forward(req, socket, head).catch(() => socket.destroy()); });
    return {
      label, port, expiresAt,
      accept(socket, host) {
        if (signal.aborted) return socket.destroy();
        const name = label + "." + host;
        forward ??= forwarder({ port, host: name, origin: "https://" + name, signal,
          // Seszat hears the signal only while it dials.
          connect: async stop => addAbortSignal(stop, await dial(id, stop)) });
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
        socket.on("error", () => socket.destroy());
        server.emit("connection", socket);
      },
      close() {
        controller.abort();
        for (const socket of sockets) socket.destroy();
      },
    };
  }

  function visit(current, { label, ticket }) {
    const target = sites.get(label);
    if (!target) return;
    const url = new URL("/v2/links/visit", current.origin);
    const request = (url.protocol === "https:" ? https : http).request(url, { agent: false, timeout: 15_000,
      headers: { connection: "Upgrade", upgrade: "nostreka-link", authorization: "Bearer " + ticket } });
    request.on("upgrade", (_, socket, head) => {
      if (head.length) socket.unshift(head);
      socket.setTimeout(0);
      if (session !== current) return socket.destroy();
      target.accept(socket, domain);
    });
    request.on("timeout", () => request.destroy());
    request.on("response", response => response.destroy());
    request.on("error", () => {});
    request.end();
  }

  const list = () => links.map(({ label, expiresAt }) => ({ label, expires: expiresAt }));

  function open() {
    clearTimeout(timer);
    // Connect answers each list in order. The first one goes out with the ticket.
    const current = session = { answers: [], first: answer() };
    function lost(code) {
      if (session !== current) return;
      session = undefined;
      clearTimeout(current.deadline);
      current.socket?.close();
      for (const waiting of [current.first, ...current.answers]) waiting.reject(fail(code));
      if (current.online) onStatus(false);
      if (closed || !links.length) return;
      // An account that may not publish can be allowed later, without a restart here.
      const wait = code === "forbidden" ? 300_000 : Math.min(1000 * 2 ** attempts++, 60_000);
      timer = setTimeout(open, wait * (0.8 + Math.random() * 0.4));
      timer.unref();
    }
    current.lost = lost;
    current.deadline = setTimeout(() => lost("unavailable"), 20_000);
    void (async () => {
      const saved = binding(file);
      if (!saved) return lost("unavailable");
      requireBinding(saved);
      const operator = await Connect.restore(saved.credentials);
      const { ticket } = await operator.attach(AbortSignal.timeout(15_000));
      if (session !== current) return;
      current.origin = operator.origin;
      const socket = current.socket = new WebSocket(operator.origin.replace(/^http/, "ws") + "/v2/links");
      socket.onopen = () => {
        socket.send(JSON.stringify({ wire: 2, ticket, links: list() }));
        current.sent = true;
      };
      socket.onclose = event => lost(event.code === 4003 ? "forbidden" : "unavailable");
      socket.onerror = () => lost("unavailable");
      socket.onmessage = ({ data }) => {
        const message = JSON.parse(data);
        if (message.type === "visit") return visit(current, message);
        if (message.type !== "ready" || session !== current) return;
        clearTimeout(current.deadline);
        domain = message.host;
        attempts = 0;
        if (!current.online) onStatus(current.online = true);
        (current.greeted ? current.answers.shift() : current.first)?.resolve({ host: domain });
        current.greeted = true;
      };
    })().catch(() => lost("unavailable"));
  }

  async function publish(next) {
    links = [...next];
    const kept = new Map(links.map(link => [link.label, link]));
    for (const [label, old] of sites) {
      const link = kept.get(label);
      if (link?.port === old.port && link.expiresAt === old.expiresAt) continue;
      old.close();
      sites.delete(label);
    }
    for (const link of links) if (!sites.has(link.label)) sites.set(link.label, site(link));
    if (closed) throw fail("unavailable");
    if (!links.length) {
      clearTimeout(timer);
      session?.lost("unavailable");
      return { host: domain };
    }
    if (!session) {
      attempts = 0;
      open();
    } else if (session.sent) {
      const next = answer();
      session.answers.push(next);
      session.socket.send(JSON.stringify({ links: list() }));
      return next.promise;
    }
    return session.first.promise;
  }

  return {
    publish,
    close() {
      closed = true;
      clearTimeout(timer);
      session?.lost("unavailable");
      for (const old of sites.values()) old.close();
      sites.clear();
    },
  };
}
