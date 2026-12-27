// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from "node:crypto";
import { listenDevServer } from "./dev-http.mjs";
import { Duplex } from "node:stream";
import { WS_METHODS } from "@seszat/contracts";

const servers = new Map();

// The SDK stream runs on the browser's authenticated socket. The host resolves
// requestId to a port from the original agent action, never from an HTTP URL.
async function dial(client, route, signal) {
  const key = { ...route, streamId: randomUUID() };
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  const source = client.stream(WS_METHODS.subscribeBrowserDevServer, key, combined)[Symbol.asyncIterator]();
  const ready = await source.next();
  if (ready.done || ready.value.length) {
    controller.abort();
    throw new Error("Development server unavailable.");
  }
  const socket = new Duplex({
    signal,
    read() {
      source.next().then(({ done, value }) => this.push(done ? null : value),
        () => this.destroy(new Error("Development server disconnected.")));
    },
    write(bytes, _, callback) {
      const send = async () => {
        for (let offset = 0; offset < bytes.length; offset += 65536) {
          const data = bytes.subarray(offset, offset + 65536);
          await client.rpc(WS_METHODS.writeBrowserDevServer, { ...key, data }, combined);
        }
      };
      send().then(() => callback(), callback);
    },
    destroy(error, callback) {
      controller.abort();
      callback(error);
    },
  });
  return socket;
}

export function closeDevServer(id) {
  servers.get(id)?.();
}

export async function openDevServer(client, { threadId, requestId, input }, lifetime, onClose) {
  const route = { threadId, requestId };
  const controller = new AbortController();
  const server = await listenDevServer(input.target, AbortSignal.any([lifetime, controller.signal]),
    signal => dial(client, route, signal), id => {
      servers.delete(id);
      void client.rpc(WS_METHODS.closeBrowserDevServer, route, AbortSignal.timeout(5000)).catch(() => {});
      onClose?.(id);
    });
  if (!lifetime.aborted) servers.set(server.id, () => controller.abort());
  return server;
}
