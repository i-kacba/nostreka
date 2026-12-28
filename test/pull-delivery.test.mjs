// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDeliveryGrants } from "../build/seszat/tet/delivery-grants.mjs";
import { createKata } from "../build/seszat/tet/kata.mjs";
import { createPullDelivery } from "../build/seszat/tet/pull-delivery.mjs";
import { createPullHandovers } from "../build/seszat/tet/pull-handovers.mjs";
import { createTasksClient, startTasksDaemon } from "../build/seszat/tet/tasks.mjs";

const url = "https://github.com/studio/app/pull/7", repository = "github.com/studio/app", minute = 60_000;
const head = "a".repeat(40), next = "b".repeat(40), tip = "c".repeat(40), landed = "d".repeat(40);
const check = (status, more) => ({ name: "test", status, url: "https://github.com/studio/app/actions/runs/1/job/2", ...more });
const wait = { timeout: 30000 };

// A real ledger, real handovers and real consents. Only GitHub and the work computer in front of it are pretended.
async function open(t, { reviews = true, actions = ["merge", "update", "retry"], title = "Szybszy start przeglądarki" } = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-delivery-"));
  const daemon = await startTasksDaemon({ dir });
  const file = join(dir, "home.sqlite");
  let db = new DatabaseSync(file), delivery;
  t.after(async () => { delivery.close(); db.close(); await daemon.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const tasks = createTasksClient(daemon.endpoint), kata = createKata(tasks);
  const { project } = (await tasks.request("POST", "/api/v1/projects", { body: { name: "app", actor: "agent" } })).data;
  const issues = `/api/v1/projects/${project.id}/issues`;
  const { short_id: ref } = (await tasks.request("POST", issues, { body: { title, actor: "agent" } })).data.issue;
  const app = { id: "kata-" + project.uid.toLowerCase(), name: "App", kataProject: "app", parentId: "work" }, work = { id: "work", name: "Work" };
  const clock = { now: Date.now() };
  const github = { state: "open", draft: false, head, branch: "main", mergeability: "mergeable", mergedAt: null, fork: false, approvals: 0, checks: [check("success")],
    base: { mergeState: "clean", mergeQueue: false, baseSha: tip, headParents: [tip], baseChecks: [check("success")], overlap: [], overlapComplete: true } };
  const world = { github, sent: [], receipts: new Map(), account: "1", offline: false,
    merge() { Object.assign(github, { state: "merged", mergedAt: new Date(clock.now).toISOString() }); Object.assign(github.base, { mergeCommitSha: landed, mergeChecks: [check("success")] }); } };
  const away = () => { if (world.offline) throw Object.assign(new Error("Offline"), { status: 503 }); };
  let handovers, grants;
  function start() {
    handovers = createPullHandovers(db, { kata, getSpace: id => [app, work].find(row => row.id === id), findProject: () => app, now: () => clock.now,
      care: () => ({ reviews, work: [] }), automatic: op => grants.automatic(op), enrolled: (...args) => grants.enrolled(...args) });
    const task = (link, signal) => kata.pullTask(app, link.ref, signal);
    grants = createDeliveryGrants(db, { handovers, task, now: () => clock.now, hosts: () => [{ environmentId: "host", name: "Desk", ready: !world.offline, actions: ["merge", "update", "retry", "release"] }],
      releases: (_, input) => input.selection ? world.observe(input) : examples,
      active: () => true, targets: async () => ({ repository, accountId: "1", account: "ada", base: "main", branches: ["main", "next"] }),
      // As connect/pull-actions.mjs answers: once per request, and only for the account, commit and branch it names.
      async perform(environmentId, { commandId, action, accountId, head, base, checkUrl, lookup, confirm }) {
        away();
        const known = world.receipts.get(commandId);
        if (known) return { state: known === "done" || (action === "merge" && github.state === "merged") ? "done" : "unconfirmed" };
        if (lookup) return null;
        if (action === "release" && world.beforeDispatch) return world.beforeDispatch();
        if (accountId !== world.account || github.head !== head || github.branch !== base || github.state !== (action === "release" ? "merged" : "open")) throw Object.assign(new Error("Changed"), { status: 409 });
        await world.reading?.();
        if (await confirm() !== true) throw Object.assign(new Error("No consent"), { status: 403 });
        world.sent.push(checkUrl ? [action, checkUrl] : [action, head]);
        world.receipts.set(commandId, "sent");
        world[action]?.();
        if (world.lost) { world.lost = false; throw Object.assign(new Error("Lost"), { status: 503 }); }
        if (world.refused) return { state: "unconfirmed" };
        world.receipts.set(commandId, "done");
        return { state: "done", ...(action === "release" && { runId: world.runId }) };
      } });
    delivery = createPullDelivery(db, { handovers, grants, task, now: () => clock.now, every: 1e9,
      async look(op, { accountId }, { base, since }) {
        away();
        if (accountId !== world.account) throw Object.assign(new Error("Another account"), { status: 409 });
        world.since = since ?? world.since;
        world.looks = (world.looks ?? 0) + 1;
        if (op.id === repository + "#8") return { base: { baseBranch: "main", mergeCommitSha: next, mergeChecks: [check(world.tipCheck)] } };
        const { base: around, ...row } = structuredClone(github);
        return { ...row, ...(base && { base: { state: row.state, headSha: row.head, baseBranch: row.branch, ...around } }) };
      } });
  }
  start();
  const allow = more => grants.add(work, { repository, base: "main", environmentId: "host", accountId: "1", actions, ...more }, t.signal);
  const metadata = async () => (await tasks.request("GET", `${issues}/${ref}`)).data.issue.metadata;
  return { world, github, clock, allow, metadata,
    grants: () => grants, space: work,
    secondMerge({ over = true, hold, ci = "passed", branch = "main", problem } = {}) {
      const row = { id: repository + "#8", merged: { sha: next, branch, over, hold }, ci, problem };
      db.prepare("INSERT OR REPLACE INTO tet_pull_delivery VALUES (?,?)").run(row.id, JSON.stringify(row));
    },
    async earlierOverlap({ sameTask = false } = {}) {
      const earlier = sameTask ? ref : (await tasks.request("POST", issues, { body: { title: "Earlier change", actor: "agent" } })).data.issue.short_id;
      const link = await kata.pullTask(app, earlier, t.signal);
      const id = repository + "#8", at = new Date(clock.now - minute).toISOString();
      const op = { id, spaceId: work.id, handedAt: at, pull: { url: "https://github.com/studio/app/pull/8", head: tip },
        tasks: [{ project: app.id, ref: earlier, uid: link.uid, closed: true }] };
      db.prepare("INSERT INTO tet_pull_handovers VALUES (?,?)").run(id, JSON.stringify(op));
      const row = { id, head: tip, handedAt: at, merged: { sha: next, branch: "main", at, over: true, hold: ["app.js"] }, problem: { kind: "late_overlap" } };
      db.prepare("INSERT INTO tet_pull_delivery VALUES (?,?)").run(id, JSON.stringify(row));
      return () => tasks.request("POST", `${issues}/${earlier}/actions/close`, { body: { actor: "agent", reason: "done",
        message: "Both changes were verified together on the target branch.", evidence: [{ type: "external", account: "Checked the overlapping changes." }] } });
    },
    hand(more) { clock.now += 1000; return handovers.handOverPull(work, { pull: url, head: github.head, task: "app#" + ref, environmentId: "host", threadId: "author", ...more }, t.signal); },
    judge: (verdict = "ok", more) => handovers.recordReview(work, { pull: url, head: github.head, verdict, text: "Seen.", threadId: "reviewer", ...more }, t.signal),
    async round(minutes = 16) { clock.now += minutes * minute; await delivery.check(); },
    problems: () => delivery.problems(t.signal),
    restart() { delivery.close(); db.close(); db = new DatabaseSync(file); start(); },
    say: patch => tasks.request("POST", `${issues}/${ref}/metadata`, { body: { actor: "agent", patch } }),
    // What the person sees on the task.
    async shown() {
      const data = await metadata(), { state, ci, reason, releasedAt } = data["nostreka.delivery"]?.pulls[0] ?? {};
      return { task: data["nostreka.now"]?.state, state, ci, reason, released: !!releasedAt, handed: !!Object.keys(data["nostreka.pulls"] ?? {}).length };
    } };
}
const examples = { runs: [{ runId: 10, workflowId: 20, name: "Publish", steps: [{ job: "build", step: "Upload" }], assets: ["app.zip"] }],
  environments: ["prod"] };
const published = { state: "published", runId: 11, sha: next, releaseId: 12, assetId: 13 };

async function publishing(t, options = {}, actions, reviews) {
  const setup = await open(t, { actions, reviews });
  await setup.allow();
  const { grants, space } = setup;
  const [{ id, supported, canPublish }] = grants().read(space).grants;
  assert.equal(canPublish, true);
  assert(!supported.includes("release"));
  const choice = { id, runId: 10, job: "build", step: "Upload", asset: "app.zip", ...options };
  await assert.rejects(grants().configure(space, { ...choice, asset: "other.zip" }), { status: 400 });
  await assert.rejects(grants().add(space, { environmentId: "host", actions: ["release"], base: "main" }), { status: 400 });
  await grants().configure(space, choice);
  const answer = await setup.hand();
  if (reviews !== false) await setup.judge();
  return { ...setup, answer, revoke: () => grants().configure(space, { id, remove: true }) };
}

test("a new release setup does not adopt a previously handed over change", wait, async t => {
  const { allow, space, hand, judge, round, grants, clock, world, shown } = await open(t);
  await allow();
  await hand();
  await judge();
  clock.now += 1000;
  const [{ id }] = grants().read(space).grants;
  await grants().configure(space, { id, runId: 10, job: "build", step: "Upload", asset: "app.zip", inputs: {} });
  world.observe = () => ({ state: "missing", baseSha: next });
  await round();
  assert.equal((await shown()).state, "done");
  assert.equal((await shown()).released, false);
  assert.deepEqual(world.sent, [["merge", head]]);
});

test("dispatch waits for the later merge and its fresh checks, including holds on the same branch", wait, async t => {
  const { world, round, secondMerge, shown } = await publishing(t, { inputs: {} });
  world.observe = () => ({ state: "missing", baseSha: next });
  world.tipCheck = "success";
  await round();
  assert.equal((await shown()).reason, "release_checks");
  for (const other of [{ over: false }, { ci: "failed" }, { hold: ["app.js"] }, { problem: { kind: "main_ci_failed" } }]) {
    secondMerge(other);
    await round();
    assert.equal((await shown()).reason, "release_checks");
  }
  secondMerge();
  for (const status of ["pending", "failure", "success"]) {
    assert.deepEqual(world.sent, [["merge", head]]);
    world.tipCheck = status;
    await round();
  }
  assert.deepEqual(world.sent, [["merge", head], ["release", head]]);
});

test("a green repair can ship after an older failed or cancelled check", wait, async t => {
  for (const problem of [{ kind: "main_ci_failed" }, undefined]) {
    const { world, round, secondMerge } = await publishing(t, { inputs: {} });
    secondMerge({ ci: "failed", problem });
    world.observe = () => ({ state: "missing", baseSha: landed });
    await round();
    await round();
    assert.deepEqual(world.sent, [["merge", head], ["release", head]]);
  }
});

test("an older overlap blocks until its task closes, even after the PR leaves the review queue", wait, async t => {
  const { world, round, earlierOverlap, restart, shown } = await publishing(t, { inputs: {} });
  const close = await earlierOverlap();
  world.observe = () => ({ state: "missing", baseSha: landed });
  await round();
  assert.equal((await shown()).reason, "release_checks");
  assert.deepEqual(world.sent, [["merge", head]]);
  await close();
  restart();
  await round();
  await round();
  assert.deepEqual(world.sent, [["merge", head], ["release", head]]);
});

test("a later green repair for the same task resolves its overlap before the task closes", wait, async t => {
  const { world, round, earlierOverlap } = await publishing(t, { inputs: {} });
  await earlierOverlap({ sameTask: true });
  world.observe = () => ({ state: "missing", baseSha: landed });
  await round();
  await round();
  assert.deepEqual(world.sent, [["merge", head], ["release", head]]);
});

test("a failed dispatch alerts the person and a replacement run can publish both merges", wait, async t => {
  const { world, restart, round, shown, metadata } = await publishing(t, { inputs: {} });
  world.observe = () => ({ state: "missing", baseSha: landed });
  world.runId = 11;
  await round();
  restart();
  const failed = { state: "failed", runId: 11 };
  world.observe = () => failed;
  await round();
  assert.equal((await shown()).task, "decide");
  assert.match((await metadata())["nostreka.now"].next, /actions\/runs\/11/);
  const asked = [];
  world.observe = query => {
    asked.push(query.runId);
    return query.runId ? failed : { ...published, runId: 22 };
  };
  await round();
  assert.deepEqual(asked, [11, undefined]);
  assert.equal((await shown()).task, "check");
  assert.equal((await metadata())["nostreka.delivery"].pulls[0].publication.runId, 22);
  assert.deepEqual(world.sent, [["merge", head], ["release", head]]);
});

test("an unsent request and a moved branch are reconsidered, a rejected request is not repeated", wait, async t => {
  for (const reason of ["offline", "branch_moved", "rejected"]) {
    const { world, round, restart, shown } = await publishing(t, { inputs: {} });
    world.observe = () => ({ state: "missing", baseSha: landed });
    world.beforeDispatch = () => {
      if (reason === "offline") throw new Error("Offline before send");
      return { state: "refused", reason };
    };
    await round();
    delete world.beforeDispatch;
    restart();
    await round();
    if (reason === "rejected") {
      assert.equal((await shown()).reason, "dispatch_refused");
      assert.equal((await shown()).task, "decide");
      assert.deepEqual(world.sent, [["merge", head]]);
    } else assert.deepEqual(world.sent, [["merge", head], ["release", head]]);
  }
});

test("a failed publication does not take over a different question", wait, async t => {
  const { world, round, say, metadata, shown } = await publishing(t);
  world.observe = () => ({ state: "failed", runId: 12 });
  await round();
  const question = { ...(await metadata())["nostreka.now"], text: "Które pliki zachować?" };
  await say({ "nostreka.now": question });
  world.observe = () => published;
  await round();
  assert.equal((await shown()).released, true);
  assert.deepEqual((await metadata())["nostreka.now"], question);
});

test("taking back merge permission leaves the PR to the person and still follows publication", wait, async t => {
  const { world, github, grants, space, round, shown } = await publishing(t);
  github.checks = [check("pending")];
  await round();
  grants().change(space, { id: grants().read(space).grants[0].id, action: "merge", on: false });
  await round();
  assert.equal((await shown()).task, "accept");
  world.merge();
  world.observe = () => published;
  await round();
  assert.equal((await shown()).released, true);
  assert.deepEqual(world.sent, []);
});

test("a manual merge can be tracked without automatic reviews or merge permission", wait, async t => {
  const { answer, world, round, shown } = await publishing(t, {}, [], false);
  assert.match(answer.next, /manual merge/);
  assert.doesNotMatch(answer.next, /Nostreka merges/);
  assert.ok(answer.task);
  world.merge();
  world.observe = () => published;
  await round();
  assert.equal((await shown()).released, true);
  assert.deepEqual(world.sent, []);
});

test("a later release covers the merge, but only a separate deployment read finishes a runtime request", wait, async t => {
  const { round, metadata, restart, world, shown } = await publishing(t, { environment: "prod" });
  world.observe = ({ mergeSha, selection }) => {
    assert.equal(mergeSha, landed);
    assert.deepEqual(selection, { workflowId: 20, job: "build", step: "Upload", asset: "app.zip", environment: "prod" });
    return published;
  };
  await round();
  assert.equal((await shown()).reason, "deployment_waiting");
  assert.equal((await shown()).released, false);
  assert.equal((await metadata())["nostreka.delivery"].pulls[0].publication.assetId, 13);
  restart();
  world.observe = () => ({ ...published, live: true, deploymentSha: next });
  await round();
  assert.equal((await shown()).reason, "deployed");
  assert.equal((await shown()).released, true);
  assert.deepEqual((await metadata())["nostreka.delivery"].pulls[0].places, ["GitHub Releases", "prod"]);
});

test("observation without merge permission or dispatch consent follows a manual merge", wait, async t => {
  const { round, world, shown } = await publishing(t, {}, []);
  world.merge();
  world.observe = () => ({ state: "missing", baseSha: landed });
  await round();
  assert.equal((await shown()).reason, "publication_waiting");
  world.observe = () => published;
  await round();
  assert.equal((await shown()).reason, "published");
  assert.equal((await shown()).released, true);
  assert.deepEqual(world.sent, []);
});

test("a lost dispatch reply survives restart and never sends again, even if the ref moves", wait, async t => {
  const { round, world, restart, shown } = await publishing(t, { inputs: { channel: "stable" } });
  world.observe = () => ({ state: "missing", baseSha: landed });
  world.release = () => { world.lost = true; };
  await round();
  restart();
  world.observe = () => ({ state: "missing", baseSha: tip });
  await round();
  assert.equal((await shown()).reason, "dispatch_unknown");
  assert.equal((await shown()).task, "decide");
  restart();
  world.observe = () => ({ ...published, sha: tip });
  await round();
  assert.equal((await shown()).task, "check");
  assert.equal((await shown()).reason, "published");
  assert.deepEqual(world.sent, [["merge", head], ["release", head]]);
});

test("revoking a release while the computer reads the PR prevents dispatch", wait, async t => {
  const { round, world, revoke, shown } = await publishing(t, { inputs: {} });
  world.observe = () => {
    world.reading = revoke;
    return { state: "missing", baseSha: landed };
  };
  await round();
  await round();
  assert.deepEqual(world.sent, [["merge", head]]);
  assert.equal((await shown()).reason, "release_revoked");
  assert.equal((await shown()).released, false);
});

test("missing source, a failed publication and a revert never count as a release", wait, async t => {
  const { round, world, shown } = await publishing(t, { inputs: {} });
  for (const [result, reason] of [[{ ...published, sha: undefined }, "release_unknown"], [{ state: "failed" }, "publication_failed"],
    [{ state: "superseded" }, "superseded"]]) {
    world.observe = () => result;
    await round();
    assert.equal((await shown()).reason, reason);
    assert.equal((await shown()).released, false);
  }
  assert.deepEqual(world.sent, [["merge", head]]);
});

const merges = world => world.sent.filter(([action]) => action === "merge").length;

// Catches a merge without the person's consent, without a review or before the checks, and one that is sent twice.
test("a reviewed change merges once after the person agreed, and ends without a release", wait, async t => {
  const { hand, judge, round, allow, world, github, shown, metadata } = await open(t);
  await hand();
  await judge();
  await round();
  assert.deepEqual([world.looks, (await shown()).task], [undefined, "accept"]);
  await allow();
  await round();
  assert.equal(world.looks, undefined);
  await hand();
  github.checks = [check("pending")];
  await round();
  assert.deepEqual(await shown(), { task: "accept", state: "queued", ci: "pending", reason: undefined, released: false, handed: true });
  github.checks = [check("success"), check("skipped", { name: "docs" })];
  await round();
  assert.equal(merges(world), 1);
  await round();
  assert.deepEqual(await shown(), { task: "check", state: "done", ci: "passed", reason: undefined, released: false, handed: false });
  const { "nostreka.now": now, "nostreka.delivery": { pulls: [pull] } } = await metadata();
  assert.match(now.text, /Scalone/);
  assert.deepEqual([pull.merge, pull.head, pull.review], [landed, head, "ok"]);
  await round();
  assert.equal(world.sent.length, 1);
});

// Catches a missing, skipped or older verdict that passes for a good one.
test("nothing merges without a good verdict for exactly this commit", wait, async t => {
  const { hand, judge, round, allow, world, github, shown } = await open(t);
  await allow();
  await hand();
  await round();
  await judge("faults");
  await round();
  assert.equal(merges(world), 0);
  await judge();
  assert.equal((await shown()).task, "waiting");
  // The author pushed once more. The verdict was about the commit before.
  github.head = next;
  await round();
  await hand();
  await round();
  assert.equal(merges(world), 0);
  await judge();
  // A second reviewer finds something while the computer reads the pull request.
  world.reading = () => judge("faults", { threadId: "second" });
  await round();
  assert.equal(merges(world), 0);
  world.reading = undefined;
  await judge("ok", { threadId: "second" });
  await round();
  assert.deepEqual(world.sent, [["merge", next]]);
});

// Catches a verdict or a consent that an agent writes into the task itself.
test("what somebody writes on the task allows nothing", wait, async t => {
  const { hand, round, allow, world, say, metadata } = await open(t);
  await allow();
  await hand();
  const at = new Date(Date.now() + 60 * minute).toISOString();
  await say({ "nostreka.reviews": { [url]: { head, verdict: "ok", at } }, "nostreka.delivery": { pulls: [{ url, head, state: "queued", ci: "passed", review: "ok", at }] } });
  await round();
  await round();
  assert.equal(merges(world), 0);
  assert.equal((await metadata())["nostreka.reviews"]?.[url], undefined);
});

// Catches two tools that deliver for one task and overwrite each other's reports.
test("a task that another tool delivers takes no change that the home would merge", wait, async t => {
  const { hand, round, allow, world, say, metadata } = await open(t);
  const other = "https://github.com/studio/server/pull/3", at = new Date().toISOString();
  await allow();
  for (const patch of [
    { "nostreka.pulls": { [other]: { head: next, thread: "someone", merges: "ship", at } } },
    { "nostreka.pulls": null, "nostreka.delivery": { pulls: [{ url: other, head: next, state: "merged", at }] } },
  ]) {
    await say(patch);
    const before = await metadata();
    await assert.rejects(hand(), { status: 409, message: /server\/pull\/3/ });
    await round();
    assert.deepEqual([await metadata(), world.looks], [before, undefined]);
  }
  // Once that one is out, the task is free, and its result stays.
  await say({ "nostreka.delivery": { pulls: [{ url: other, head: next, state: "done", at }] } });
  await hand();
  await round();
  assert.deepEqual((await metadata())["nostreka.delivery"].pulls.map(pull => pull.url), [other, url]);
});

// Catches a merge while the task is on hold, and one that goes on after the consent was taken back or the account changed.
test("a hold, a withdrawn consent, another account and an offline computer stop the merge", wait, async t => {
  const { hand, judge, round, allow, world, grants, space, say, shown, clock } = await open(t);
  await allow();
  await hand();
  await judge();
  await say({ "nostreka.paused": true });
  await round();
  assert.deepEqual([(await shown()).reason, world.looks], ["task_paused", undefined]);
  await say({ "nostreka.paused": null, "nostreka.now": { state: "answered", text: "No, leave it." } });
  await round();
  assert.equal(merges(world), 0);
  await say({ "nostreka.now": { state: "working" } });
  world.account = "2";
  await round();
  world.account = "1";
  world.offline = true;
  await round();
  assert.equal(merges(world), 0);
  world.offline = false;
  const [{ id }] = grants().read(space).grants;
  world.reading = () => { grants().change(space, { id, action: "merge", on: false }); };
  await round();
  assert.equal(merges(world), 0);
  world.reading = undefined;
  await round();
  assert.deepEqual([merges(world), (await shown()).task, (await shown()).reason], [0, "accept", "manual"]);
  clock.now += 1000;
  grants().change(space, { id, action: "merge", on: true });
  await round();
  assert.equal(merges(world), 0);
  await hand();
  await round();
  assert.equal(merges(world), 1);
});

// Catches a second merge after a lost answer or a restart, and a refused one that is tried over and over.
test("a lost answer is looked up and never sent again", wait, async t => {
  const { hand, judge, round, allow, world, restart, shown, github } = await open(t);
  await allow();
  await hand();
  await judge();
  world.lost = true;
  await round();
  restart();
  await round();
  assert.deepEqual([world.sent.length, (await shown()).state], [1, "done"]);

  const other = await open(t);
  await other.allow();
  await other.hand();
  await other.judge();
  Object.assign(other.world, { refused: true, merge() {} });
  for (let i = 0; i < 4; i++) await other.round();
  assert.equal(other.world.sent.length, 1);
  assert.deepEqual([(await other.shown()).task, (await other.shown()).reason], ["accept", "forge_error"]);
  // The person merges it, and the home follows.
  other.world.refused = false;
  Object.assign(other.github, { state: "merged", mergedAt: new Date().toISOString() });
  Object.assign(other.github.base, { mergeCommitSha: landed, mergeChecks: [check("success")] });
  await other.round();
  assert.equal((await other.shown()).state, "done");
  assert.equal(github.state, "merged");
});

// Catches a retry without the consent, a second one, and an author who is called for an earlier version or twice.
test("failed checks are tried once more, then the author is called once", wait, async t => {
  const { hand, judge, round, allow, world, github, problems, shown } = await open(t);
  await allow();
  await hand();
  await judge();
  github.checks = [check("failure"), check("success", { name: "lint" })];
  await round();
  assert.deepEqual(world.sent, [["retry", check().url]]);
  assert.equal((await shown()).reason, "ci_retrying");
  assert.deepEqual(await problems(), []);
  // GitHub still names the old run.
  await round(2);
  github.checks = [check("pending", { url: check().url + "1" })];
  await round();
  github.checks = [check("failure", { url: check().url + "1" })];
  await round();
  await round();
  assert.equal(world.sent.length, 1);
  const [problem, ...more] = await problems();
  assert.deepEqual([more, problem.pull.thread, problem.spaceId], [[], "author", "work"]);
  assert.match(problem.text, /test/);
  assert.deepEqual([(await shown()).task, (await shown()).state, (await shown()).reason], ["working", "stopped", "ci_failed"]);
  Object.assign(github, { head: next, checks: [check("success")] });
  await hand();
  assert.deepEqual(await problems(), []);
  await round();
  await judge();
  await round();
  assert.equal(merges(world), 1);

  const without = await open(t, { actions: ["merge"] });
  await without.allow();
  await without.hand();
  without.github.checks = [check("failure")];
  await without.round();
  assert.deepEqual([without.world.sent, (await without.problems()).length], [[], 1]);
});

// Catches silence of CI that passes for success, and a repository without CI that never merges.
test("missing checks are no success where the target branch has some", wait, async t => {
  const { hand, judge, round, allow, world, github, problems } = await open(t);
  await allow();
  await hand();
  await judge();
  github.checks = [];
  await round();
  await round();
  assert.equal(merges(world), 0);
  await round(60);
  assert.match((await problems())[0].text, /No check has started/);

  const plain = await open(t);
  await plain.allow();
  await plain.hand();
  await plain.judge();
  Object.assign(plain.github, { checks: [] });
  plain.github.base.baseChecks = [];
  await plain.round(1);
  assert.equal(merges(plain.world), 0);
  await plain.round();
  assert.equal(merges(plain.world), 1);
});

// Catches a merge onto a base that changed the same files, a branch updated without consent, and a stranger's commit taken for
// GitHub's update.
test("a target branch that changed the same files is brought in, reviewed and checked again", wait, async t => {
  const { hand, judge, round, allow, world, github, shown, metadata } = await open(t);
  await allow();
  await hand();
  github.base.overlap = ["start.mjs"];
  world.update = () => { github.head = next; Object.assign(github.base, { headParents: [head, tip], overlap: [] }); };
  await round();
  await judge("ok", { head }).catch(() => {});
  await round();
  assert.deepEqual(world.sent, [["update", head]]);
  const { "nostreka.pulls": { [url]: handed } } = await metadata();
  assert.deepEqual([handed.head, handed.thread], [next, "author"]);
  await round();
  assert.equal(merges(world), 0);
  await judge();
  // Harmless: the branch moves on in other files.
  github.base.baseSha = "e".repeat(40);
  await round();
  assert.deepEqual(world.sent.at(-1), ["merge", next]);
  assert.equal((await shown()).handed, false);

  for (const [setup, actions] of [[{ fork: true }, undefined], [{}, ["merge"]]]) {
    const other = await open(t, { actions });
    await other.allow();
    await other.hand();
    Object.assign(other.github, setup);
    other.github.base.overlap = ["start.mjs"];
    await other.round();
    assert.deepEqual(other.world.sent, []);
    assert.match((await other.problems())[0].text, /start\.mjs/);
  }

  const stranger = await open(t);
  await stranger.allow();
  await stranger.hand();
  stranger.github.base.overlap = ["start.mjs"];
  stranger.world.update = () => { stranger.github.head = next; stranger.github.base.headParents = ["f".repeat(40)]; };
  await stranger.round();
  for (let i = 0; i < 4; i++) await stranger.round();
  assert.equal((await stranger.metadata())["nostreka.pulls"][url].head, head);
  assert.match((await stranger.problems())[0].text, /nobody handed over/);
});

// Catches a change that went in unseen at the last second, and a red main blamed on the wrong author.
test("after the merge a late collision or a red target branch calls the author", wait, async t => {
  const late = await open(t);
  await late.allow();
  await late.hand();
  await late.judge();
  const merge = late.world.merge;
  late.world.merge = () => { merge(); late.github.base.overlap = ["start.mjs"]; };
  await late.round();
  assert.equal(late.world.since, tip);
  assert.match((await late.problems())[0].text, /start\.mjs/);
  await late.round();
  assert.deepEqual([(await late.shown()).state, (await late.shown()).reason], ["merged", "late_overlap"]);

  for (const before of ["success", "failure"]) {
    const red = await open(t);
    await red.allow();
    await red.hand();
    await red.judge();
    red.github.base.baseChecks = [check(before)];
    red.world.merge = () => { Object.assign(red.github, { state: "merged", mergedAt: new Date().toISOString() }); Object.assign(red.github.base, { mergeCommitSha: landed, mergeChecks: [check("failure")] }); };
    await red.round();
    await red.round();
    assert.deepEqual([(await red.shown()).state, (await red.shown()).reason, (await red.problems()).length], ["merged", "main_ci_failed", before === "success" ? 1 : 0]);
  }
});

// Catches a merge that GitHub would defer, or that the repository or the person's choice of branch does not allow.
test("a queue, a protected branch, another branch and a conflict are left alone", wait, async t => {
  for (const [change, base, reason] of [[{}, { mergeQueue: true }, "merge_queue"], [{}, { mergeState: "blocked" }, "merge_blocked"], [{ branch: "next" }, {}, "wrong_base"],
    [{ approvals: 1 }, {}, "merge_blocked"], [{ mergeability: "conflicting" }, {}, "merge_conflict"], [{ draft: true }, {}, undefined], [{ state: "closed" }, {}, "closed"]]) {
    const { hand, judge, round, allow, world, github, shown } = await open(t);
    await allow();
    await hand();
    await judge();
    Object.assign(github, change);
    Object.assign(github.base, base);
    await round();
    await round();
    assert.deepEqual([world.sent, (await shown()).reason], [[], reason]);
  }
});

// Catches a closed pull request that still calls its author or asks for a merge, and a hold that stays hidden behind an earlier result.
test("closing or pausing replaces what was said before", wait, async t => {
  for (const [change, before] of [[{ checks: [check("failure")] }, "ci_failed"], [{ approvals: 1 }, "merge_blocked"]]) {
    const { hand, judge, round, allow, world, github, shown, problems } = await open(t, { actions: ["merge"] });
    await allow();
    await hand();
    await judge();
    Object.assign(github, change);
    await round();
    assert.equal((await shown()).reason, before);
    github.state = "closed";
    await round();
    const { task, state, reason, handed } = await shown();
    assert.deepEqual([task, state, reason, handed, await problems()], ["check", "cancelled", "closed", false, []]);
    const { looks } = world;
    await round();
    assert.equal(world.looks, looks);
  }

  const { hand, judge, round, allow, github, shown, say } = await open(t);
  await allow();
  await hand();
  await judge();
  github.approvals = 1;
  await round();
  await say({ "nostreka.paused": true });
  await round();
  assert.equal((await shown()).reason, "task_paused");
  await say({ "nostreka.paused": null });
  await round();
  assert.deepEqual([(await shown()).task, (await shown()).reason], ["accept", "merge_blocked"]);
});

// Catches a consent that does nothing where the Space has reviews switched off, or that merges without one there.
test("without automatic reviews the author arranges one", wait, async t => {
  const { hand, judge, round, allow, world } = await open(t, { reviews: false });
  assert.equal((await hand()).task, undefined);
  await allow();
  const answer = await hand();
  assert.equal(answer.review, false);
  assert.match(answer.next, /record_review/);
  await round();
  assert.equal(merges(world), 0);
  await judge();
  await round();
  assert.equal(merges(world), 1);
});
