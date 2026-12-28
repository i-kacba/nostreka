// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// A home beside its own Tet refuses every other session. The worker asked again every five seconds, each time over a new connection.
test("a refused Rules & Skills registration waits for another session, and a lost connection does not", async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-worker-"));
  // The first two sessions are refused, the third loses its connection once. Timers of five seconds fire at once.
  const sdk = `let lost = false;
    export const createSeszatClient = ({ auth: { token } }) => ({
      connect: async () => console.error("CONNECT " + token),
      close: async () => {},
      rpc: async () => ({ people: [], environmentOwnerSubject: null, selfSubject: null }),
      threads: { list: async () => [] },
      async *subscribeState(signal) { yield { phase: "connected" }; await new Promise(() => {}); },
      ownerLibrary: { async register() {
        if (token !== "good") throw Object.assign(new Error("Owner library requires an authenticated owner session."), { _tag: "ApplicationAgentError" });
        if (!lost) { lost = true; throw new Error("Connection lost."); }
        console.error("REGISTERED");
        return { close: async () => {} };
      } },
    });`;
  const hooks = `import { registerHooks } from "node:module";
    const wait = globalThis.setTimeout;
    globalThis.setTimeout = (run, ms, ...rest) => wait(run, ms === 5000 ? 20 : ms, ...rest);
    registerHooks({ resolve: (name, context, next) => name === "@seszat/sdk" && context.parentURL.endsWith("/connect/worker.mjs")
      ? { url: "data:text/javascript," + encodeURIComponent(${JSON.stringify(sdk)}), shortCircuit: true } : next(name, context) });`;
  const child = spawn(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(hooks),
    fileURLToPath(new URL("../build/seszat/connect/worker.mjs", import.meta.url))], { stdio: ["pipe", "ignore", "pipe"], env: { PATH: process.env.PATH, HOME: dir } });
  t.after(async () => {
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let log = "";
  child.stderr.on("data", chunk => { log += chunk; });
  const post = message => {
    const body = Buffer.from(JSON.stringify(message)), head = Buffer.alloc(5);
    head.writeUInt32LE(1 + body.length);
    child.stdin.write(Buffer.concat([head, body]));
  };
  const connects = token => log.split("CONNECT " + token + "\n").length - 1;
  async function until(done) {
    const end = Date.now() + 10_000;
    while (!done()) {
      assert.ok(Date.now() < end, log);
      await delay(10);
    }
  }
  const host = token => ({ t: "local-host", host: { url: "http://127.0.0.1:1", auth: { type: "bearer", token }, personal: true } });
  post({ t: "init", home: dir, saved: { environmentId: "home", credentials: { name: "Home" } } });
  post({ t: "guidance", route: "sync", grant: { guidance: { access: "sync", homeEnvironmentId: "tet" } } });
  post(host("refused"));
  await until(() => connects("refused") === 1);
  // The directory reports the same routes again and again.
  for (let i = 0; i < 5; i++) {
    post({ t: "sync-routes", active: ["sync"], importSources: [] });
    await delay(40);
  }
  assert.equal(connects("refused"), 1, log);
  post(host("other"));
  await until(() => connects("other") === 1);
  post(host("good"));
  await until(() => log.includes("REGISTERED"));
  assert.equal(connects("good"), 2, log);
});
