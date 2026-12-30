// SPDX-License-Identifier: MPL-2.0
// Two clean copies of the packaged app side by side. NOSTREKA_AI_PACKAGE names an unpacked nostreka-ai directory.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { FIXTURE, webClient } from "../kottos/nostreka.mjs";

const script = fileURLToPath(new URL("../kottos/nostreka.mjs", import.meta.url));
const root = process.env.NOSTREKA_AI_PACKAGE;
const options = { skip: !root && "Set NOSTREKA_AI_PACKAGE to an unpacked package.", timeout: 120_000 };

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), "kottos-n03-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Processes that belong to a copy have its directory in their environment.
function processes(data) {
  return readdirSync("/proc").filter(pid => {
    try { return /^\d+$/.test(pid) && readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes("HOME=" + data); }
    catch { return false; }
  });
}

async function ended(data) {
  for (let i = 0; i < 100 && processes(data).length; i++) await delay(100);
  assert.deepEqual(processes(data), []);
}

function launch(t, data) {
  const child = spawn(process.execPath, [script, "run", "--data", data, "--package", root],
    { env: { PATH: process.env.PATH }, stdio: ["ignore", "pipe", "pipe"] });
  child.log = "";
  child.stderr.on("data", chunk => { child.log += chunk; });
  child.done = once(child, "exit");
  t.after(async () => { child.kill("SIGTERM"); await child.done; });
  return child;
}

async function open(t, data) {
  const child = launch(t, data);
  const [line] = await Promise.race([once(child.stdout, "data"), child.done.then(() => assert.fail(child.log))]);
  return { ...JSON.parse(line), child };
}

function web(data, ...args) {
  return spawnSync(process.execPath, [script, "web", "--data", data, "--package", root, ...args], { encoding: "utf8" });
}

test("a clean copy never starts on existing data", async t => {
  const data = folder(t);
  writeFileSync(join(data, "mine.txt"), "keep");
  const { status, stderr } = spawnSync(process.execPath, [script, "run", "--data", data, "--package", "/nonexistent"], { encoding: "utf8" });
  assert.equal(status, 1);
  assert.match(stderr, /is not empty/);
  assert.deepEqual(readdirSync(data), ["mine.txt"]);
});

test("a package that cannot start fails at once", { timeout: 20_000 }, async t => {
  const { status, stderr } = spawnSync(process.execPath, [script, "run", "--data", folder(t), "--package", "/nonexistent"],
    { encoding: "utf8", timeout: 15_000 });
  assert.equal(status, 1);
  assert.match(stderr, /ENOENT/);
});

test("two copies approve only their own browser and keep their own data", options, async t => {
  const [a, b] = await Promise.all([open(t, folder(t)), open(t, folder(t))]);
  for (const { data } of [a, b]) assert.match(web(data, "list").stdout, /No active web clients/);

  const [clientA, clientB] = [webClient(a.origin), webClient(b.origin)];
  const [requestA, requestB] = [await clientA("begin"), await clientB("begin")];
  assert.match(web(a.data, "list").stdout, new RegExp(`^${requestA.id} pending ${a.origin} `));
  assert.notEqual(web(a.data, "approve", requestB.id).status, 0);
  assert.equal(web(a.data, "approve", requestA.id).status, 0);
  await assert.rejects(clientB("open", { mode: "spaces" }), { status: 403 });
  assert.equal(web(b.data, "approve", requestB.id).status, 0);

  const read = async (client, { id, projectId, document }) => {
    const { id: view } = await client("open", { mode: "space", spaceId: id });
    const call = (method, params) => client("call", { id: view, method, params });
    const { text, revisionId } = await call("spaceFilesRead", { path: document });
    const { tasks } = await call("taskBoard", {});
    return { text, revisionId, tasks: tasks.map(task => [task.project, task.title]), call, projectId };
  };
  for (const [copy, client] of [[a, clientA], [b, clientB]]) {
    for (const [i, space] of copy.spaces.entries()) {
      const { text, tasks } = await read(client, space);
      assert.equal(text, FIXTURE[i].text);
      assert.deepEqual(tasks, [[space.projectId, FIXTURE[i].task]]);
    }
  }

  const { call, revisionId } = await read(clientA, a.spaces[0]);
  await call("spaceFilesWrite", { path: "notatki.md", text: "Zmiana tylko w A", baseRevisionId: revisionId });
  a.child.kill("SIGTERM");
  await a.child.done;
  await ended(a.data);
  assert.equal((await read(clientB, b.spaces[0])).text, FIXTURE[0].text);
});

test("an interrupted start leaves no process behind", options, async t => {
  const data = folder(t);
  const child = launch(t, data);
  while (!/host ready/.test(child.log)) await once(child.stderr, "data");
  child.kill("SIGINT");
  assert.deepEqual(await child.done, [1, null]);
  await ended(data);
});

test("replacing the test package during startup fails instead of reporting a stale manifest", options, async t => {
  const pkg = join(folder(t), "nostreka-ai");
  cpSync(root, pkg, { recursive: true, verbatimSymlinks: true });
  writeFileSync(join(pkg, "test-package.json"), JSON.stringify({
    version: 1,
    kind: "nostreka-test-package",
    revision: "aaaa11111111",
    inputs_sha256: "1111",
  }) + "\n");

  const data = folder(t);
  const child = spawn(process.execPath, [script, "run", "--data", data, "--package", pkg],
    { env: { PATH: process.env.PATH }, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  const done = once(child, "exit");
  t.after(async () => { child.kill("SIGTERM"); await done; });

  while (!/host ready/.test(stderr)) await once(child.stderr, "data");
  // Swap manifest after serve() read it at startup and before final web starts.
  writeFileSync(join(pkg, "test-package.json"), JSON.stringify({
    version: 1,
    kind: "nostreka-test-package",
    revision: "bbbb22222222",
    inputs_sha256: "2222",
  }) + "\n");

  const [code] = await done;
  assert.equal(code, 1);
  assert.match(stderr, /Test package at .* changed during startup \(aaaa11111111 -> bbbb22222222\)/);
  await ended(data);
});
