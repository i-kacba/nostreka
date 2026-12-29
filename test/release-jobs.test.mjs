// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createReleaseJobs, releaseJobs } from "../build/seszat/connect/release-jobs.mjs";
import { serveWork, workClient } from "../build/seszat/connect/work.mjs";
import { createReleaseJobGrants } from "../build/seszat/tet/release-jobs.mjs";
import { workHosts } from "../build/seszat/tet/work-hosts.mjs";

const refused = status => error => error.status === status;
const commit = "a".repeat(40), space = { id: "work" };

// The operator's command, with one file per request and a line for every time the work was really done.
const tool = `import fs from "node:fs";
const [dir, action, id] = process.argv.slice(2);
const file = name => dir + "/" + name + ".json";
const save = (name, value) => fs.writeFileSync(file(name), JSON.stringify(value));
if (action === "show") {
  if (!fs.existsSync(file(id))) process.exit(1);
  process.stdout.write(fs.readFileSync(file(id)));
} else {
  const ask = JSON.parse(fs.readFileSync(0, "utf8"));
  if (ask.commit === "wrong") process.exit(1);
  if (fs.existsSync(file(ask.id)) && JSON.parse(fs.readFileSync(file(ask.id))).state === "done") process.exit(0);
  const { id: number, job, ...input } = ask, own = { id: number, job, input };
  save(ask.id, { ...own, state: "running", steps: ["private"] });
  if (ask.commit === "killed" && !fs.existsSync(dir + "/repaired")) process.exit(1);
  if (ask.commit === "slow") while (!fs.existsSync(dir + "/go")) await new Promise(next => setTimeout(next, 10));
  fs.appendFileSync(dir + "/log", ask.id + " " + ask.job + "\\n");
  save(ask.id, { ...own, state: "done", result: { tag: "v1" }, steps: ["private"] });
}`;

function computer(t) {
  const home = fs.mkdtempSync(join(tmpdir(), "nostreka-release-jobs-")), dir = join(home, "state"), secrets = join(home, "userdata/secrets");
  const script = join(home, "tool.mjs"), file = join(secrets, "release-jobs.json"), open = [];
  fs.mkdirSync(dir);
  fs.mkdirSync(secrets, { recursive: true });
  fs.writeFileSync(script, tool);
  const write = jobs => fs.writeFileSync(file, JSON.stringify({ command: [process.execPath, script, dir], jobs }), { mode: 0o600 });
  write(["app", "phone"]);
  t.after(() => { for (const db of open) if (db.isOpen) db.close(); fs.rmSync(home, { recursive: true, force: true }); });
  return { home, dir, file, write, done: () => fs.existsSync(join(dir, "log")) ? fs.readFileSync(join(dir, "log"), "utf8").trim().split("\n") : [],
    db(name = "work") { const db = new DatabaseSync(join(home, name + ".sqlite")); open.push(db); return db; },
    run: (db, patience) => createReleaseJobs(db, () => releaseJobs(home), patience) };
}
const ask = more => ({ commandId: randomUUID(), job: "app", inputs: { commit }, confirm: async () => true, ...more });
const until = async check => { while (!await check()) await new Promise(next => setTimeout(next, 10)); };

// Catches a second release after a lost answer or a restart, and an answer that tells more than the result.
test("a job runs once and its result can be read after a lost answer and a restart", { timeout: 30000 }, async t => {
  const host = computer(t), db = host.db(), slow = ask({ inputs: { commit: "slow" } });
  assert.equal(await host.run(db)({ ...slow, lookup: true }), null);
  assert.deepEqual(await host.run(db, 300)(slow), { state: "running" });
  db.close();
  const again = host.run(host.db());
  assert.deepEqual(await again({ ...slow, lookup: true }), { state: "running" });
  fs.writeFileSync(join(host.dir, "go"), "");
  await until(async () => (await again({ ...slow, lookup: true })).state === "done");
  assert.deepEqual(await again({ ...slow, confirm: async () => false }), { state: "done", result: { tag: "v1" } });
  assert.deepEqual(host.done(), [slow.commandId + " app"]);
  await assert.rejects(again({ ...slow, inputs: { commit } }), refused(409));
});

// Catches an interrupted job that can neither go on nor be told from a refused one.
test("an interrupted job goes on under its ID, and a refused one says so", { timeout: 30000 }, async t => {
  const host = computer(t), act = host.run(host.db()), killed = ask({ inputs: { commit: "killed" } });
  assert.deepEqual(await act(killed), { state: "running" });
  await assert.rejects(act({ ...killed, confirm: async () => false }), refused(403));
  fs.writeFileSync(join(host.dir, "repaired"), "");
  assert.equal((await act(killed)).state, "done");
  assert.deepEqual(host.done(), [killed.commandId + " app"]);
  const wrong = ask({ inputs: { commit: "wrong" } });
  assert.deepEqual(await act(wrong), { state: "refused" });
  assert.deepEqual(await act({ ...wrong, lookup: true }), { state: "refused" });
});

// Catches a computer that starts what its operator did not list, or trusts a list that others can change.
test("only the names on this computer's own list start", async t => {
  const host = computer(t), act = host.run(host.db());
  await assert.rejects(act(ask({ job: "other" })), refused(403));
  for (const bad of [{ job: "../app" }, { commandId: "1" }, { inputs: { job: "phone" } }, { inputs: { commit: { a: 1 } } }, { inputs: [] }])
    await assert.rejects(act(ask(bad)), refused(400));
  for (const confirm of [undefined, async () => false]) await assert.rejects(act(ask({ confirm })), refused(403));
  // Taken off the list, or given another command, while the home confirms.
  await assert.rejects(act(ask({ confirm: async () => { host.write(["phone"]); return true; } })), refused(403));
  host.write(["app"]);
  await assert.rejects(act(ask({ confirm: async () => { fs.writeFileSync(host.file, JSON.stringify({ command: [process.execPath], jobs: ["app"] })); return true; } })), refused(403));
  host.write(["phone"]);
  await assert.rejects(act(ask()), refused(403));
  host.write(["app"]);
  fs.chmodSync(host.file, 0o666);
  assert.deepEqual(releaseJobs(host.home), { jobs: [] });
  fs.rmSync(host.file);
  assert.deepEqual(releaseJobs(host.home), { jobs: [] });
  assert.deepEqual(host.done(), []);
});

// Catches the result of other work that the command already knows under the same ID.
test("a result counts only for the job and inputs that were asked for", async t => {
  const host = computer(t), db = host.db(), act = host.run(db), mine = ask();
  const record = more => fs.writeFileSync(join(host.dir, mine.commandId + ".json"),
    JSON.stringify({ id: mine.commandId, job: "app", input: { commit }, state: "done", result: { tag: "v0" }, ...more }));
  let asked = 0;
  const confirm = async () => { asked++; return true; };
  for (const other of [{ input: { commit: "b".repeat(40) } }, { job: "phone" }, { id: randomUUID() }]) {
    record(other);
    await assert.rejects(act({ ...mine, confirm }), refused(409));
  }
  assert.equal(asked, 0);
  assert.equal(await act({ ...mine, lookup: true }), null);
  record();
  assert.deepEqual(await act(mine), { state: "done", result: { tag: "v0" } });
  record({ input: { commit: "b".repeat(40) } });
  await assert.rejects(act({ ...mine, lookup: true }), refused(409));
  await assert.rejects(act(mine), refused(409));
  assert.deepEqual(host.done(), []);
});

// The home and a computer over the real channel. `cut` loses the answer of the computer.
async function pair(t, more) {
  const host = computer(t), link = { cut: false };
  const client = { getState: async () => ({ phase: "connected", environmentId: "host", generation: 1 }), getDescriptor: async () => ({ environmentId: "host" }),
    getSessionState: async () => ({ authenticated: true, scopes: ["orchestration:read"] }), getConfig: async () => null };
  let open, server;
  const hosts = workHosts(undefined, { environmentId: "home", tetOnly: true, name: "Home" }, () => {}, null, null, null, null, use => { open = use; return {}; });
  t.after(() => { server?.onclose(); hosts.close(); });
  link.connect = async () => {
    server?.onclose();
    const own = server = { onclose() {}, close() {}, async send(message) {
      if (link.cut && message.id !== undefined && !message.confirm) return device.onclose();
      queueMicrotask(() => device.onmessage(structuredClone(message)));
    } };
    const device = { close() {}, onclose() {}, async send(message) { queueMicrotask(() => own.onmessage(structuredClone(message))); } };
    serveWork(own, join(host.home, "work.sqlite"), "grant", { client, ready: true, environmentId: "host", name: "Desk", environmentOwnerSubject: "ada",
      releaseJobs: { names: () => releaseJobs(host.home).jobs, run: db => host.run(db) }, ...more });
    await open({ id: "route", side: "device", service: "tools", host: "desk" }, device, () => true);
  };
  await link.connect();
  const grants = () => createReleaseJobGrants(host.db("home"), { hosts: () => hosts.deliveryHosts(), active: id => id === "work",
    perform: (...args) => hosts.releaseJob(...args) });
  return { host, link, hosts, grants };
}
const order = more => ({ commandId: randomUUID(), environmentId: "host", job: "app", inputs: { commit }, ...more });

test("the home starts an allowed job once and reads it after a lost answer and restarts on both sides", { timeout: 30000 }, async t => {
  const { host, link, grants } = await pair(t);
  let home = grants();
  assert.deepEqual(home.read(space).hosts, [{ environmentId: "host", name: "Desk", jobs: ["app", "phone"] }]);
  home.allow(space, { environmentId: "host", job: "app" });
  const mine = order();
  link.cut = true;
  await assert.rejects(home.run(space, mine, t.signal), refused(503));
  link.cut = false;
  await link.connect();
  home = grants();
  assert.deepEqual(await home.outcome(space, mine.commandId, t.signal), { state: "done", result: { tag: "v1" } });
  assert.deepEqual(await home.run(space, mine, t.signal), { allowed: true, state: "done", result: { tag: "v1" } });
  assert.deepEqual(host.done(), [mine.commandId + " app"]);
  assert.equal(await home.outcome({ id: "other" }, mine.commandId, t.signal), null);
  await assert.rejects(home.run(space, { ...mine, inputs: {} }, t.signal), refused(409));
});

// Catches one consent that stands in for another job, computer or Space, and one that outlives its end.
test("nothing starts without the consent for this Space, computer and job", { timeout: 30000 }, async t => {
  const { host, grants, hosts } = await pair(t), home = grants();
  const say = async (more, where = space) => (await home.run(where, order(more), t.signal)).reason;
  assert.equal(await say(), "manual");
  assert.throws(() => home.allow(space, { environmentId: "host", job: "other" }), refused(409));
  assert.throws(() => home.allow(space, { environmentId: "laptop", job: "app" }), refused(409));
  home.allow(space, { environmentId: "host", job: "app" });
  assert.equal(await say({ job: "phone" }), "manual");
  assert.equal(await say({ job: "other" }), "manual");
  assert.equal(await say({ environmentId: "laptop" }), "manual");
  assert.equal(await say({}, { id: "archived" }), "on-hold");
  // Taken back while the computer already prepares the job.
  const late = createReleaseJobGrants(host.db("home"), { hosts: () => hosts.deliveryHosts(), active: () => true,
    perform: (id, input, signal) => hosts.releaseJob(id, { ...input, confirm() { home.revoke(space, { environmentId: "host", job: "app" }); return input.confirm(); } }, signal) });
  assert.deepEqual(await late.run(space, order(), t.signal), { allowed: false, reason: "manual" });
  assert.equal(await say(), "manual");
  assert.deepEqual(host.done(), []);
});

// Catches an older computer or a guest's channel that offers jobs.
test("a computer without jobs and a guest offer none", async t => {
  const old = await pair(t, { releaseJobs: undefined });
  assert.deepEqual(old.grants().read(space), { grants: [], hosts: [] });
  await assert.rejects(old.hosts.releaseJob("host", ask(), t.signal), refused(400));
  const guest = await pair(t, { person: { subject: "bob", expiresAt: new Date(Date.now() + 60_000).toISOString() } });
  assert.deepEqual(guest.grants().read(space).hosts, []);
  await assert.rejects(guest.hosts.releaseJob("host", ask(), t.signal), refused(400));
});

// Catches a home that can direct other computers but not the one it runs on.
test("a home that is also the work computer runs its own jobs", async t => {
  const host = computer(t), home = { environmentId: "home", name: "Home", ready: true };
  const hosts = workHosts(join(host.home, "userdata/secrets/connect.json"), home, () => {}, null, null, null, null, () => ({}), { db: host.db("home") });
  t.after(() => hosts.close());
  const jobs = createReleaseJobGrants(host.db("home"), { hosts: () => hosts.deliveryHosts(), active: () => true, perform: (...args) => hosts.releaseJob(...args) });
  jobs.allow(space, { environmentId: "home", job: "app" });
  const mine = order({ environmentId: "home" });
  assert.deepEqual(await jobs.run(space, mine, t.signal), { allowed: true, state: "done", result: { tag: "v1" } });
  jobs.revoke(space, mine);
  assert.deepEqual(await jobs.outcome(space, mine.commandId, t.signal), { state: "done", result: { tag: "v1" } });
  assert.deepEqual(host.done(), [mine.commandId + " app"]);
});
