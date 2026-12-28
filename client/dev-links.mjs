// SPDX-License-Identifier: MPL-2.0
import { WS_METHODS } from "@seszat/contracts";
import { fail } from "../shared/seszat.mjs";

// The links of one thread, or null where this computer or account can't publish any.
// An address is the whole secret, so it goes only to the open panel and never into saved state.
export async function devLinks(host, threadId, signal) {
  if (!host.config.environment.capabilities.devLinks) return null;
  const { available, online, links } = await snapshot(host, signal);
  return available ? { online, links: links.filter(link => link.threadId === threadId)
    .map(({ id, url, port, expiresAt }) => ({ id, url, port, expiresAt })) } : null;
}

async function snapshot(host, signal) {
  for await (const value of host.client.subscribe(WS_METHODS.devLinksSubscribe, {}, { signal })) return value;
  signal.throwIfAborted();
  fail(503, host.name + " is offline.");
}

export async function changeDevLink(host, threadId, { op, id, port }, signal) {
  if (!host.config.environment.capabilities.devLinks) fail(403, "Public links are unavailable on this computer.");
  if (op === "stop") {
    const { links } = await snapshot(host, signal);
    if (links.some(link => link.id === id && link.threadId === threadId))
      await host.client.rpc(WS_METHODS.devLinksRevoke, { id }, signal);
    return;
  }
  if (op !== "create" || !Number.isInteger(port) || port < 1 || port > 65535) fail(400, "Enter a port from 1 to 65535.");
  try {
    const link = await host.client.rpc(WS_METHODS.devLinksCreate, { threadId, port }, signal);
    return { id: link.id, url: link.url, port: link.port, expiresAt: link.expiresAt };
  } catch (error) {
    if (error?._tag === "DevLinkError") fail(409, error.message);
    throw error;
  }
}
