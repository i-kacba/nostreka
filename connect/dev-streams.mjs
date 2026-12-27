// SPDX-License-Identifier: MPL-2.0
import { once } from "node:events";
import { createConnection } from "node:net";
import { duplexPair } from "node:stream";
import { validRequest } from "../shared/browser-protocol.mjs";

// A route is the original open request on this executor grant. Only the local
// Seszat process names a socket. The opposite end can never supply an address.
// Keep every part on Connect's ordered binary lane, including opens and EOF.
export function devStreams(channel, live) {
  const routes = new Map();
  const previous = channel.onbinary, closed = channel.onclose;
  const marker = Buffer.of(1);
  function close(id, notify = true) {
    const route = routes.get(id);
    if (!route) return;
    routes.delete(id);
    route.controller.abort();
    for (const { socket } of route.streams.values()) socket.destroy();
    if (notify && live()) void channel.sendBinary("dev/" + id, marker).catch(() => channel.close());
  }
  channel.onclose = code => {
    for (const id of routes.keys()) close(id, false);
    closed?.(code);
  };
  function bind(route, stream, socket, client) {
    const { id, streams } = route;
    const key = "dev/" + id + "/" + stream;
    streams.set(stream, { socket, client });
    socket.on("error", () => socket.destroy());
    async function pump() {
      for await (const data of socket) {
        for (let i = 0; i < data.length; i += 49152) {
          if (!live() || !routes.has(id) || !streams.has(stream)) return socket.destroy();
          await channel.sendBinary(key + "/data", data.subarray(i, i + 49152));
        }
      }
    }
    // A socket can close while the last read is still being split into frames.
    void pump().catch(() => {}).finally(() => {
      socket.destroy();
      if (streams.delete(stream) && routes.has(id) && live())
        void channel.sendBinary(key + "/end", marker).catch(() => channel.close());
    });
  }
  channel.onbinary = async (key, bytes) => {
    if (typeof key !== "string" || !key.startsWith("dev/")) return previous(key, bytes);
    if (!live()) return channel.close();
    const [, id, stream, action] = key.split("/");
    const route = routes.get(id);
    if (!route) return; // A close and the last bytes can cross in flight.
    if (!stream) return close(id, false);
    const { socket, client } = route.streams.get(stream) ?? {};
    if (action === "open") {
      if (!route.path || !validRequest(stream) || socket || route.streams.size >= 32)
        return channel.close();
      bind(route, stream, createConnection({ path: route.path }));
    } else if (socket && action === "end") {
      route.streams.delete(stream);
      socket.end(() => socket.destroy());
    } else if (socket && action === "data") {
      // Bound the time a stalled port can hold up the grant's binary lane.
      if (!socket.write(bytes)) {
        const signal = AbortSignal.any([route.controller.signal, AbortSignal.timeout(5000)]);
        try { await once(socket, "drain", { signal }); }
        catch {
          // duplexPair may close the other half without forwarding the error.
          client?.destroy(new Error("Development server stalled."));
          socket.destroy();
        }
      }
    }
  };
  function register(id, path) {
    if (!validRequest(id) || routes.has(id) || routes.size >= 36 || !live())
      throw new Error("Development server unavailable.");
    const route = { id, path, streams: new Map(), controller: new AbortController() };
    routes.set(id, route);
    return {
      signal: route.controller.signal,
      close: () => close(id),
      async dial(signal) {
        signal.throwIfAborted();
        if (path || !live() || !routes.has(id) || route.streams.size >= 32)
          throw new Error("Development server disconnected.");
        const stream = crypto.randomUUID();
        const [client, peer] = duplexPair();
        client.on("error", () => client.destroy());
        const stop = () => client.destroy();
        signal.addEventListener("abort", stop, { once: true });
        client.once("close", () => {
          signal.removeEventListener("abort", stop);
          peer.destroy();
        });
        bind(route, stream, peer, client);
        await channel.sendBinary("dev/" + id + "/" + stream + "/open", marker);
        return client;
      },
    };
  }
  return { register };
}
