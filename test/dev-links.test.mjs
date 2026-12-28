// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { changeDevLink, devLinks } from "../build/seszat/client/dev-links.mjs";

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
