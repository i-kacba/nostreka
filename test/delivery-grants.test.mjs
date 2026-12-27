// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deliveryTargets } from "../build/seszat/shared/delivery-targets.mjs";
import { createDeliveryGrants } from "../build/seszat/tet/delivery-grants.mjs";
import { createKata } from "../build/seszat/tet/kata.mjs";
import { createPullHandovers } from "../build/seszat/tet/pull-handovers.mjs";
import { createTasksClient, startTasksDaemon } from "../build/seszat/tet/tasks.mjs";

const url = "https://github.com/studio/app/pull/7", head = "a".repeat(40), repository = "github.com/studio/app";
const refused = status => error => error.status === status;

// A real ledger and real handovers. Only the work computer is pretended.
async function open(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-grants-"));
  const daemon = await startTasksDaemon({ dir });
  const db = new DatabaseSync(join(dir, "home.sqlite"));
  t.after(async () => { db.close(); await daemon.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const tasks = createTasksClient(daemon.endpoint), kata = createKata(tasks);
  const { project } = (await tasks.request("POST", "/api/v1/projects", { body: { name: "app", actor: "agent" } })).data;
  const issues = `/api/v1/projects/${project.id}/issues`;
  const { short_id: ref } = (await tasks.request("POST", issues, { body: { title: "Faster", actor: "agent" } })).data.issue;
  const app = { id: "kata-" + project.uid.toLowerCase(), name: "App", kataProject: "app", parentId: "work" };
  const work = { id: "work", name: "Work" }, home = { id: "home", name: "Home" };
  const clock = { now: Date.now() };
  const host = { environmentId: "host", name: "Desk", ready: true, actions: ["merge", "retry"] };
  const world = { account: "1", during: undefined };
  const handovers = createPullHandovers(db, { kata, getSpace: id => [app, work, home].find(row => row.id === id), findProject: () => app,
    now: () => clock.now, care: () => ({ reviews: true, work: [] }) });
  const grants = createDeliveryGrants(db, { handovers, now: () => clock.now, hosts: () => [host], active: () => !world.archived,
    targets: async (id, { repository }) => ({ repository, accountId: world.account, account: "ada", base: "main", branches: ["main", "next"] }),
    async task(link, signal) {
      const row = await kata.pullTask(app, link.ref, signal);
      await world.during?.();
      return row;
    } });
  return { app, clock, host, world, grants, work, home,
    allow: (more = {}, space = work) => grants.add(space, { repository, base: "main", environmentId: "host", accountId: "1", actions: ["merge"], ...more }, t.signal),
    hand(more) { clock.now += 1000; return handovers.handOverPull(work, { pull: url, head, task: "app#" + ref, environmentId: "host", threadId: "author", ...more }, t.signal); },
    may: async more => {
      const { allowed, reason } = await grants.permits({ pull: url, action: "merge", environmentId: "host", accountId: "1", base: "main", head, ...more }, t.signal);
      return allowed || reason;
    },
    say: state => tasks.request("POST", `${issues}/${ref}/metadata`, { body: { actor: "agent", patch: state } }) };
}

// Catches a switch that adopts work handed over before the person agreed, and one action standing in for another.
test("a consent covers its own action, branch and only what is handed over after it", { timeout: 30000 }, async t => {
  const { hand, may, allow, clock, grants, work } = await open(t);
  await hand();
  assert.equal(await may(), "manual");
  clock.now += 1000;
  await allow();
  assert.equal(await may(), "manual");
  await hand();
  assert.equal(await may(), true);
  assert.equal(await may({ action: "retry" }), "manual");
  assert.equal(await may({ base: "next" }), "manual");
  assert.equal(await may({ head: "b".repeat(40) }), "changed");
  const [{ id }] = grants.read(work).grants;
  clock.now += 1000;
  grants.change(work, { id, action: "retry", on: true });
  assert.equal(await may({ action: "retry" }), "manual");
  assert.equal(await may(), true);
});

// Catches a delayed action that goes on after the person took the consent back, or put the task on hold.
test("a consent taken back or a task on hold stops what still waits", { timeout: 30000 }, async t => {
  const { hand, may, allow, grants, work, world, say, clock } = await open(t);
  await allow();
  await hand();
  const [{ id }] = grants.read(work).grants;
  await say({ "nostreka.paused": true });
  assert.equal(await may(), "on-hold");
  await say({ "nostreka.paused": null, "nostreka.now": { state: "decide", text: "Which one?" } });
  assert.equal(await may(), "on-hold");
  await say({ "nostreka.now": { state: "review" } });
  assert.equal(await may(), true);
  world.archived = true;
  assert.equal(await may(), "on-hold");
  world.archived = false;
  // Taken back while the task is being read.
  world.during = () => grants.change(work, { id, action: "merge", on: false });
  assert.equal(await may(), "manual");
  world.during = undefined;
  clock.now += 1000;
  grants.change(work, { id, action: "merge", on: true });
  assert.equal(await may(), "manual");
  await hand();
  assert.equal(await may(), true);
  world.during = () => { throw Object.assign(new Error("Offline"), { status: 503 }); };
  await assert.rejects(may(), refused(503));
  world.during = undefined;
  grants.remove(work, id);
  assert.equal(await may(), "manual");
});

// Catches an action under another account or on another computer, and a consent an older computer cannot carry out.
test("only the chosen computer and account may act", { timeout: 30000 }, async t => {
  const { hand, may, allow, host, world, grants, work, home } = await open(t);
  world.account = "2";
  await assert.rejects(allow(), refused(409));
  world.account = "1";
  await assert.rejects(allow({ actions: ["merge", "release"] }), refused(400));
  await assert.rejects(allow({ actions: [] }), refused(400));
  await assert.rejects(allow({ base: "gone" }), refused(400));
  assert.deepEqual(grants.read(work).grants, []);
  await allow();
  await assert.rejects(allow(), refused(409));
  await hand();
  assert.equal(await may({ accountId: "2" }), "other-account");
  assert.equal(await may({ environmentId: "laptop" }), "other-computer");
  const [{ id }] = grants.read(work).grants;
  assert.throws(() => grants.change(home, { id, action: "merge", on: false }), refused(404));
  grants.remove(home, id);
  host.actions = [];
  assert.equal(await may(), "unsupported");
  const { grants: [grant], hosts } = grants.read(work);
  assert.deepEqual([grant.actions, grant.supported, hosts], [["merge"], [], []]);
  // It can still be taken back.
  grants.change(work, { id, action: "merge", on: false });
  assert.deepEqual(grants.read(work).grants[0].actions, []);
});

// Catches Nostreka taking over a pull request that another tool merges, or carrying a consent into another Space.
test("another tool's handover and a moved project stay manual", { timeout: 30000 }, async t => {
  const { hand, may, allow, say, app, clock, home } = await open(t);
  await allow();
  await allow({}, home);
  await hand();
  assert.equal(await may(), true);
  app.parentId = "home";
  await hand({ threadId: "other" });
  assert.equal(await may(), "manual");
  app.parentId = "work";
  clock.now += 1000;
  await say({ "nostreka.pulls": { [url]: { head, at: new Date(clock.now).toISOString(), merges: "ship" } } });
  await hand();
  assert.equal(await may(), "manual");
});

test("a computer names its GitHub repositories, its account and the default branch", async () => {
  const project = (key, more) => ({ workspaceRoot: "/code/" + key, repositoryIdentity: key && { canonicalKey: key }, ...more });
  const asked = [];
  const client = { shell: { getSnapshot: async () => ({ projects: [project("github.com/Studio/App"), project("github.com/studio/app"), project("git.example/studio/app"),
    project("github.com/studio/old", { archivedAt: "2026-01-01T00:00:00Z" }), project(null)] }) },
  rpc: async (method, input) => {
    asked.push([method, input.repository ?? input.cwd]);
    return method === "vcs.listRefs" ? { refs: [{ name: "origin/HEAD", remoteName: "origin" }, { name: "origin/next", remoteName: "origin", isDefault: false },
      { name: "origin/main", remoteName: "origin", isDefault: true }] } : { accountId: "1", viewer: "ada" };
  } };
  assert.deepEqual(await deliveryTargets(client), { repositories: [repository] });
  assert.deepEqual(await deliveryTargets(client, { repository }), { repository, accountId: "1", account: "ada", base: "main", branches: ["next", "main"] });
  assert.deepEqual(asked, [["pullRequests.routingIdentity", "studio/app"], ["vcs.listRefs", "/code/github.com/Studio/App"]]);
  await assert.rejects(deliveryTargets(client, { repository: "github.com/other/app" }), refused(404));
});
