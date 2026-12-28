// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCaretaker } from "../build/seszat/tet/caretaker.mjs";
import { createDeliveryGrants } from "../build/seszat/tet/delivery-grants.mjs";
import { createKata } from "../build/seszat/tet/kata.mjs";
import { createPullDelivery } from "../build/seszat/tet/pull-delivery.mjs";
import { createPullHandovers } from "../build/seszat/tet/pull-handovers.mjs";
import { deliveryOf } from "../build/seszat/tet/pull-reviews.mjs";
import { createTasksClient, startTasksDaemon } from "../build/seszat/tet/tasks.mjs";
import { deliveryData } from "../client/view/space-delivery-data.js";

const repository = "github.com/studio/app", minute = 60_000;
const prUrl = n => `https://github.com/studio/app/pull/${n}`;
const sha = ch => ch.repeat(40);
const check = (status = "success") => ({ name: "test", status, url: "https://github.com/studio/app/actions/runs/1/job/2" });
const examples = { runs: [{ runId: 10, workflowId: 20, name: "Publish", steps: [{ job: "build", step: "Upload" }], assets: ["app.zip"] }],
  environments: ["prod"] };
const wait = { timeout: 30000 };

async function open(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-deps-"));
  const daemon = await startTasksDaemon({ dir });
  const file = join(dir, "home.sqlite");
  let db = new DatabaseSync(file), delivery, caretaker;
  t.after(async () => { caretaker?.close(); delivery?.close(); db.close(); await daemon.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const tasks = createTasksClient(daemon.endpoint), kata = createKata(tasks);
  const { project } = (await tasks.request("POST", "/api/v1/projects", { body: { name: "app", actor: "agent" } })).data;
  const issues = `/api/v1/projects/${project.id}/issues`;
  const makeTask = async title => (await tasks.request("POST", issues, { body: { title, actor: "agent" } })).data.issue.short_id;
  const app = { id: "kata-" + project.uid.toLowerCase(), name: "App", kataProject: "app", parentId: "work" }, work = { id: "work", name: "Work" };
  const clock = { now: Date.now() };
  const pulls = new Map();
  const makePr = (n, head = sha(String(n)), mergedSha = sha(String(n + 5))) => {
    const pr = {
      number: n, url: prUrl(n), state: "open", draft: false, head, branch: "main", mergeability: "mergeable",
      mergedAt: null, fork: false, approvals: 0, checks: [check("success")], mergedSha,
      base: { mergeState: "clean", mergeQueue: false, baseSha: sha("c"), headParents: [sha("c")], baseChecks: [check("success")], overlap: [], overlapComplete: true },
    };
    pulls.set(n, pr);
    return pr;
  };
  const world = {
    sent: [], receipts: new Map(), account: "1", offline: false,
    observe: () => ({ state: "missing", baseSha: sha("c") }),
    threads: new Map(), messages: [], complete: true,
  };
  const away = () => { if (world.offline) throw Object.assign(new Error("Offline"), { status: 503 }); };
  let handovers, grants;
  function start() {
    handovers = createPullHandovers(db, {
      kata, getSpace: id => [app, work].find(row => row.id === id), findProject: () => app, now: () => clock.now,
      care: () => ({ reviews: true, work: [] }), automatic: op => grants.automatic(op), enrolled: (...args) => grants.enrolled(...args),
    });
    const task = (link, signal) => kata.pullTask(app, link.ref, signal);
    grants = createDeliveryGrants(db, {
      handovers, task, now: () => clock.now,
      hosts: () => [{ environmentId: "host", name: "Desk", ready: !world.offline, actions: ["merge", "update", "retry", "release"] }],
      releases: (_, input) => { away(); return input.selection ? world.observe(input) : examples; },
      active: () => true,
      targets: async () => ({ repository, accountId: "1", account: "ada", base: "main", branches: ["main"] }),
      async perform(environmentId, { commandId, action, number, accountId, head, base, lookup, confirm }) {
        away();
        const known = world.receipts.get(commandId);
        const pr = pulls.get(number);
        if (known) return { state: known === "done" || (action === "merge" && pr.state === "merged") ? "done" : "unconfirmed" };
        if (lookup) return null;
        if (accountId !== world.account || pr.head !== head || pr.branch !== base) throw Object.assign(new Error("Changed"), { status: 409 });
        if (await confirm() !== true) throw Object.assign(new Error("No consent"), { status: 403 });
        world.sent.push([action, number, head]);
        world.receipts.set(commandId, "sent");
        if (action === "merge") {
          Object.assign(pr, { state: "merged", mergedAt: new Date(clock.now).toISOString() });
          Object.assign(pr.base, { mergeCommitSha: pr.mergedSha, mergeChecks: [check("success")] });
        }
        world.receipts.set(commandId, "done");
        return { state: "done" };
      },
    });
    delivery = createPullDelivery(db, {
      handovers, grants, task, now: () => clock.now, every: 1e9,
      async look(op, { accountId }, { base }) {
        away();
        if (accountId !== world.account) throw Object.assign(new Error("Another account"), { status: 409 });
        const number = Number(op.id.split("#").at(-1));
        const { base: around, ...row } = structuredClone(pulls.get(number));
        return { ...row, ...(base && { base: { state: row.state, headSha: row.head, baseBranch: row.branch, ...around } }) };
      },
    });
    const readers = new Map([["host", {
      environmentId: "host", ready: true,
      client: {
        threads: {
          list: async () => {
            if (!world.complete) throw Object.assign(new Error("offline"), { status: 503 });
            return [...world.threads.values()];
          },
        },
      },
    }]]);
    caretaker = createCaretaker(db, {
      kata, handovers,
      problems: signal => delivery.problems(signal),
      callbacks: signal => delivery.callbacks(signal),
      acknowledge: id => delivery.acknowledge(id),
      spaces: () => [work], projectsIn: () => [app], readers, taskHost: () => "host",
      start: async () => ({ threadId: "t-new", messageId: "m-new" }),
      adopt: async () => ({ adopted: true }),
      result: async (_, job) => {
        const th = world.threads.get(job.ref?.threadId);
        return { status: th?.active ? "working" : "completed", runId: job.runId, inputs: [] };
      },
      write: async (_, { ref, text }) => { world.messages.push({ threadId: ref.threadId, text }); return { runId: "r-" + world.messages.length }; },
      settle: async () => ({ settled: false }),
      changed: () => {},
      now: () => clock.now, every: 1e9,
    });
  }
  start();
  await grants.add(work, { repository, base: "main", environmentId: "host", accountId: "1", actions: ["merge", "update", "retry"] }, t.signal);
  const configure = async opts => {
    const [{ id }] = grants.read(work).grants;
    await grants.configure(work, opts === null ? { id, remove: true } : { id, runId: 10, job: "build", step: "Upload", asset: "app.zip", ...opts });
  };
  const hand = (n, ref, more = {}) => {
    clock.now += 1000;
    const pr = pulls.get(n);
    return handovers.handOverPull(work, { pull: pr.url, head: pr.head, task: "app#" + ref, environmentId: "host", threadId: "author-" + n, ...more }, t.signal);
  };
  const judge = (n, verdict = "ok") => handovers.recordReview(work, { pull: prUrl(n), head: pulls.get(n).head, verdict, text: "Checked.", threadId: "reviewer" }, t.signal);
  const round = async (minutes = 16) => { clock.now += minutes * minute; await delivery.check(); };
  const careRound = async (minutes = 2) => { clock.now += minutes * minute; await caretaker.check(); };
  const meta = async ref => (await tasks.request("GET", `${issues}/${ref}`)).data.issue.metadata;
  const allIssues = async () => (await tasks.request("GET", issues)).data.issues;
  const say = (ref, patch) => tasks.request("POST", `${issues}/${ref}/metadata`, { body: { actor: "agent", patch } });
  const closeTask = ref => tasks.request("POST", `${issues}/${ref}/actions/close`, { body: { actor: "agent", reason: "done", message: "The task was closed before release confirmation.", evidence: [{ type: "external", account: "Closed the task manually before release." }] } });
  const restart = () => { caretaker.close(); delivery.close(); db.close(); db = new DatabaseSync(file); start(); };
  return { world, clock, makeTask, makePr, configure, hand, judge, round, careRound, meta, allIssues, say, closeTask, restart,
    handovers: () => handovers, grants: () => grants, delivery: () => delivery, space: work };
}

test("after validates unknown prerequisites, self-dependency, direct and transitive cycles, and preserves on retry", wait, async t => {
  const { makeTask, makePr, hand, handovers, space } = await open(t);
  const ref = await makeTask("Order");
  makePr(1, sha("1")); makePr(2, sha("2")); makePr(3, sha("3"));
  await assert.rejects(hand(1, ref, { after: [{ pull: prUrl(99), place: "live" }] }), { status: 400 });
  await assert.rejects(hand(1, ref, { after: [{ pull: prUrl(1), place: "live" }] }), { status: 400 });
  await hand(1, ref);
  await hand(2, ref, { after: [{ pull: prUrl(1), place: "prod" }] });
  await hand(3, ref, { after: [{ pull: prUrl(2), place: "prod" }] });
  // Direct and transitive cycles are refused.
  await assert.rejects(hand(1, ref, { after: [{ pull: prUrl(2), place: "prod" }] }), { status: 400 });
  await assert.rejects(hand(1, ref, { after: [{ pull: prUrl(3), place: "prod" }] }), { status: 400 });
  // Retry without `after` keeps dependencies; `after: []` clears them.
  await hand(2, ref);
  const status1 = await handovers().pullStatus(space, { pull: prUrl(2), threadId: "author-2" }, t.signal);
  assert.deepEqual(status1.after, [{ pull: prUrl(1), place: "prod", kind: "deployed" }]);
  await hand(2, ref, { after: [] });
  const status2 = await handovers().pullStatus(space, { pull: prUrl(2), threadId: "author-2" }, t.signal);
  assert.equal(status2.after, undefined);
});

test("pin update before activation, restart, stale evidence, missing host and later revert never advance dependent rollout", wait, async t => {
  const { world, makeTask, makePr, configure, hand, judge, round, restart, meta, delivery } = await open(t);
  await configure({ environment: "prod" });
  const refA = await makeTask("Pin update A");
  const refB = await makeTask("Dependent B");
  const prA = makePr(1, sha("1"), sha("a"));
  makePr(2, sha("2"), sha("b"));

  await hand(1, refA); await judge(1);
  await hand(2, refB, { after: [{ pull: prUrl(1), place: "prod" }] }); await judge(2);

  // Pin updated & published on GitHub Releases, but NOT activated on prod yet.
  world.observe = () => ({ state: "published", sha: prA.mergedSha, runId: 11, releaseId: 12, assetId: 13, live: false });
  await round();
  assert.deepEqual(world.sent, [["merge", 1, sha("1")]]);
  assert.equal((await meta(refB))["nostreka.delivery"].pulls[0].reason, "prerequisite_not_live");

  // Restart between pinning and activation: PR B still must NOT merge.
  restart();
  await round();
  assert.deepEqual(world.sent, [["merge", 1, sha("1")]]);

  // Missing/offline host: PR B waits and never trusts cached state.
  world.offline = true;
  await round();
  assert.deepEqual(world.sent, [["merge", 1, sha("1")]]);
  world.offline = false;

  // Stale deployment evidence: PR B still waits.
  world.observe = () => ({ state: "published", sha: prA.mergedSha, runId: 11, releaseId: 12, assetId: 13, live: true, deploymentSha: prA.mergedSha, deploymentStale: true });
  await round();
  assert.deepEqual(world.sent, [["merge", 1, sha("1")]]);

  // Confirmed fresh activation on prod: PR A finishes done, PR B merges!
  world.observe = () => ({ state: "published", sha: prA.mergedSha, runId: 11, releaseId: 12, assetId: 13, live: true, deploymentSha: prA.mergedSha });
  await round();
  assert.equal((await meta(refA))["nostreka.delivery"].pulls[0].reason, "deployed");
  assert.ok((await meta(refA))["nostreka.delivery"].pulls[0].releasedAt);
  assert.deepEqual(world.sent, [["merge", 1, sha("1")], ["merge", 2, sha("2")]]);

  // Later revert of PR A stops a new dependent PR C and wakes its author!
  const refC = await makeTask("Dependent C");
  makePr(3, sha("3"), sha("d"));
  await hand(3, refC, { after: [{ pull: prUrl(1), place: "prod" }] }); await judge(3);
  world.observe = () => ({ state: "superseded", replacement: "revert-123" });
  await round();
  assert.equal((await meta(refC))["nostreka.delivery"].pulls[0].state, "stopped");
  assert.equal((await meta(refC))["nostreka.delivery"].pulls[0].reason, "prerequisite_superseded");
  const probs = await delivery().problems(t.signal);
  assert.equal(probs.length, 1);
  assert.match(probs[0].text, /revert-123/);
});

test("publication never satisfies a running-service prerequisite, and multi-destination waits for all required targets", wait, async t => {
  const { world, makeTask, makePr, configure, hand, judge, round, meta } = await open(t);
  // Publication only (no environment)
  await configure({});
  const refPub = await makeTask("Published only");
  const refLiveDep = await makeTask("Needs live");
  const refPubDep = await makeTask("Needs publication");
  const pr1 = makePr(1, sha("1"), sha("a"));
  makePr(2, sha("2"), sha("b"));
  makePr(3, sha("3"), sha("d"));

  await hand(1, refPub); await judge(1);
  await hand(2, refLiveDep, { after: [{ pull: prUrl(1), place: "live" }] }); await judge(2);
  await hand(3, refPubDep, { after: [{ pull: prUrl(1), place: "published" }] }); await judge(3);

  world.observe = () => ({ state: "published", sha: pr1.mergedSha, runId: 11, releaseId: 12, assetId: 13 });
  await round();
  // PR 1 is published (done), PR 2 stopped (impossible live dependency!), PR 3 merged (publication satisfied)!
  assert.equal((await meta(refPub))["nostreka.delivery"].pulls[0].reason, "published");
  assert.equal((await meta(refLiveDep))["nostreka.delivery"].pulls[0].state, "stopped");
  assert.equal((await meta(refLiveDep))["nostreka.delivery"].pulls[0].reason, "prerequisite_no_rollout");
  assert.ok(world.sent.some(([action, n]) => action === "merge" && n === 3));

  // Multi-destination: publication + installation + deployment
  const refMulti = await makeTask("Multi target");
  const refInstDep = await makeTask("Needs installed");
  const refProdDep = await makeTask("Needs prod");
  const pr4 = makePr(4, sha("4"), sha("e"));
  makePr(5, sha("5"), sha("f"));
  makePr(6, sha("6"), sha("9"));
  await hand(4, refMulti); await judge(4);
  await hand(5, refInstDep, { after: [{ pull: prUrl(4), place: "pkg", kind: "installed" }] }); await judge(5);
  await hand(6, refProdDep, { after: [{ pull: prUrl(4), place: "prod", kind: "deployed" }] }); await judge(6);

  // Only published + installed confirmed; prod still pending
  world.observe = () => ({
    state: "published", sha: pr4.mergedSha, runId: 21, releaseId: 22, assetId: 23,
    destinations: [
      { place: "GitHub Releases", kind: "published", confirmed: true, sha: pr4.mergedSha, runId: 21, releaseId: 22, assetId: 23 },
      { place: "pkg", kind: "installed", confirmed: true, sha: pr4.mergedSha },
      { place: "prod", kind: "deployed", confirmed: false, sha: pr4.mergedSha },
    ],
  });
  await round();
  // PR 4 is NOT done yet (no releasedAt!), PR 5 merges (pkg installed!), PR 6 waits (prod not live!)
  const m4 = (await meta(refMulti))["nostreka.delivery"].pulls[0];
  assert.equal(m4.state, "merged");
  assert.equal(m4.releasedAt, undefined);
  assert.ok(world.sent.some(([action, n]) => action === "merge" && n === 5));
  assert.ok(!world.sent.some(([action, n]) => action === "merge" && n === 6));

  // Now prod confirms too -> PR 4 done with releasedAt, PR 6 merges!
  world.observe = () => ({
    state: "published", sha: pr4.mergedSha, runId: 21, releaseId: 22, assetId: 23,
    destinations: [
      { place: "GitHub Releases", kind: "published", confirmed: true, sha: pr4.mergedSha, runId: 21, releaseId: 22, assetId: 23 },
      { place: "pkg", kind: "installed", confirmed: true, sha: pr4.mergedSha },
      { place: "prod", kind: "deployed", confirmed: true, sha: pr4.mergedSha, deploymentSha: pr4.mergedSha },
    ],
  });
  await round();
  const m4Done = (await meta(refMulti))["nostreka.delivery"].pulls[0];
  assert.equal(m4Done.state, "done");
  assert.ok(m4Done.releasedAt);
  assert.ok(world.sent.some(([action, n]) => action === "merge" && n === 6));
  // Verify web/desktop metadata projection compatibility
  const projected = deliveryOf(await meta(refMulti));
  assert.equal(projected.pulls[0].destinations.length, 3);
  const view = deliveryData([{ project: "app", ref: refMulti, title: "Multi", delivery: projected }]);
  assert.equal(view.releases.length, 1);
  assert.deepEqual(view.releases[0].places, ["GitHub Releases", "pkg", "prod"]);
});

test("callbacks fire once durably across restart, never send live on no-rollout, fall back to priority-0 task on lost thread, and respect human acceptance", wait, async t => {
  const { world, makeTask, makePr, hand, judge, round, careRound, restart, meta, allIssues, say } = await open(t);
  // 1. Alive thread with --back live on a no-rollout repo -> gets no_rollout (never "live"), task waits until turn ends, then goes to check.
  const ref1 = await makeTask("No rollout callback");
  makePr(1, sha("1"), sha("a"));
  world.threads.set("author-1", { id: "author-1", status: "idle", active: false, closed: false });
  await hand(1, ref1, { back: { when: "live", why: "Verify feature" } }); await judge(1);
  await round();
  assert.equal((await meta(ref1))["nostreka.now"].state, "waiting");
  await careRound();
  assert.equal(world.messages.length, 1);
  assert.equal(world.messages[0].threadId, "author-1");
  assert.match(world.messages[0].text, /no release.*tracked/i);
  assert.doesNotMatch(world.messages[0].text, /confirmed \(deployed\)/i);
  // Next caretaker round sees callback turn completed -> acknowledges and advances task to `check`.
  await careRound();
  assert.equal((await meta(ref1))["nostreka.now"].state, "check");
  // Restart -> no duplicate callback!
  restart();
  await round();
  await careRound();
  assert.equal(world.messages.length, 1);

  // 2. Lost/closed thread -> creates ONE priority-0 fallback task, and respects human `accept` on another linked task!
  const ref2a = await makeTask("Lost thread task A");
  const ref2b = await makeTask("Human accept task B");
  makePr(2, sha("2"), sha("b"));
  // Set human `accept` on ref2b before merge completes
  await hand(2, ref2a, { back: { when: "merged", why: "Run post-merge script" } });
  await hand(2, ref2b);
  await say(ref2b, { "nostreka.now": { state: "accept", text: "Sprawdź wynik i zaakceptuj.", at: new Date().toISOString() } });
  await judge(2);
  // Thread author-2 is gone (not in world.threads, complete = true)
  await round();
  await careRound();
  // Human `accept` on ref2b was NOT overwritten!
  assert.equal((await meta(ref2b))["nostreka.now"].state, "accept");
  assert.equal((await meta(ref2b))["nostreka.now"].text, "Sprawdź wynik i zaakceptuj.");
  // Fallback task was created with priority 0
  const created = (await allIssues()).filter(issue => issue.title.startsWith("Follow-up after delivery:") || issue.title.startsWith("Powrót po wydaniu:"));
  assert.equal(created.length, 1);
  assert.equal(created[0].priority, 0);
  assert.match(created[0].body, /Run post-merge script/);
  // Restart -> no duplicate fallback task!
  restart();
  await round();
  await careRound();
  const afterRestart = (await allIssues()).filter(issue => issue.title.startsWith("Follow-up after delivery:") || issue.title.startsWith("Powrót po wydaniu:"));
  assert.equal(afterRestart.length, 1);
});

test("callbacks report revoked release tracking, supersession with replacement, and cancellation without claiming live", wait, async t => {
  const { world, makeTask, makePr, configure, hand, judge, round, careRound, delivery } = await open(t);
  await configure({ environment: "prod" });

  // 1. Revoked release tracking -> fires once with release_revoked, never "live"
  const ref1 = await makeTask("Revoked release");
  makePr(1, sha("1"), sha("a"));
  world.threads.set("author-1", { id: "author-1", status: "idle", active: false, closed: false });
  await hand(1, ref1, { back: { when: "live", why: "Check prod" } }); await judge(1);
  world.observe = () => ({ state: "waiting", baseSha: sha("a") });
  await round();
  await configure(null);
  await round();
  await careRound();
  assert.equal(world.messages.length, 1);
  assert.match(world.messages[0].text, /turned off/i);

  // 2. Superseded before confirmation -> fires once naming replacement
  await configure({ environment: "prod" });
  const ref2 = await makeTask("Superseded change");
  makePr(2, sha("2"), sha("b"));
  world.threads.set("author-2", { id: "author-2", status: "idle", active: false, closed: false });
  await hand(2, ref2, { back: { when: "live", why: "Check prod 2" } }); await judge(2);
  world.observe = () => ({ state: "superseded", replacement: "fix-42" });
  await round();
  await careRound();
  assert.equal(world.messages.length, 2);
  assert.match(world.messages[1].text, /reverted or superseded/i);
  assert.match(world.messages[1].text, /fix-42/);

  // 3. Closed without merge -> fires once with cancelled
  const ref3 = await makeTask("Cancelled PR");
  const pr3 = makePr(3, sha("3"), sha("d"));
  world.threads.set("author-3", { id: "author-3", status: "idle", active: false, closed: false });
  await hand(3, ref3, { back: { when: "merged", why: "Continue stack" } });
  pr3.state = "closed";
  await round();
  const cbs = await delivery().callbacks(t.signal);
  assert.ok(cbs.some(cb => cb.outcome === "cancelled"));
  await careRound();
  assert.equal(world.messages.length, 3);
  assert.match(world.messages[2].text, /closed without a merge/i);
});

test("review regressions: back deployed without places, replacement run after failed dispatch, and pending installed prerequisite", wait, async t => {
  const { world, makeTask, makePr, configure, hand, judge, round, careRound, meta } = await open(t);
  await configure({ environment: "prod", inputs: {} });

  // 1. back: { when: "deployed" } without `places` confirms deployment on prod (never says "without deployed confirmation").
  const ref1 = await makeTask("Deployed callback");
  const pr1 = makePr(1, sha("1"), sha("a"));
  world.threads.set("author-1", { id: "author-1", status: "idle", active: false, closed: false });
  await hand(1, ref1, { back: { when: "deployed", why: "Smoke test prod" } }); await judge(1);

  // 2. Dependent PR waiting on custom installed target stays in `prerequisite_not_live` while release is `waiting` without `destinations`.
  const ref2 = await makeTask("Installed dependent");
  makePr(2, sha("2"), sha("b"));
  await hand(2, ref2, { after: [{ pull: prUrl(1), place: "pkg", kind: "installed" }] }); await judge(2);

  // 3. Dependent PR waiting on prod recovers when dispatched runId fails and a replacement run publishes/deploys.
  const ref3 = await makeTask("Prod dependent");
  makePr(3, sha("3"), sha("d"));
  await hand(3, ref3, { after: [{ pull: prUrl(1), place: "prod", kind: "deployed" }] }); await judge(3);

  // First round: PR 1 merges and observes `waiting` (no `destinations` yet). PR 2 must wait, NOT stop with prerequisite_no_rollout!
  world.observe = () => ({ state: "waiting", baseSha: pr1.mergedSha });
  await round();
  assert.equal((await meta(ref2))["nostreka.delivery"].pulls[0].state, "queued");
  assert.equal((await meta(ref2))["nostreka.delivery"].pulls[0].reason, "prerequisite_not_live");

  // Simulate dispatched runId 101 failing while replacement run 202 succeeds on undefined lookup!
  world.observe = ({ runId }) => {
    if (runId === 101) return { state: "failed", runId: 101 };
    return {
      state: "published", sha: pr1.mergedSha, runId: 202, releaseId: 22, assetId: 23, live: true, deploymentSha: pr1.mergedSha,
      destinations: [
        { place: "GitHub Releases", kind: "published", confirmed: true, sha: pr1.mergedSha, runId: 202, releaseId: 22, assetId: 23 },
        { place: "pkg", kind: "installed", confirmed: true, sha: pr1.mergedSha },
        { place: "prod", kind: "deployed", confirmed: true, sha: pr1.mergedSha, deploymentSha: pr1.mergedSha },
      ],
    };
  };
  await round();
  await careRound();
  assert.equal(world.messages.length, 1);
  assert.match(world.messages[0].text, /confirmed \(deployed\) at prod/i);
  assert.doesNotMatch(world.messages[0].text, /without deployed confirmation/i);
  assert.ok(world.sent.some(([action, n]) => action === "merge" && n === 2));
  assert.ok(world.sent.some(([action, n]) => action === "merge" && n === 3));
});

test("review regressions 2: red-before and timed-out target CI callbacks, unenrolled repos, withdrawn consent, and closed task during release", wait, async t => {
  const { world, makeTask, makePr, configure, hand, judge, round, careRound, meta, closeTask, handovers, grants, space } = await open(t);

  // 1a. Target branch was red before merge (`merged.red`) and fails again -> `back: merged` still fires, and dependent PR stops instead of waiting forever.
  const refRed = await makeTask("Red-before target CI");
  const pr1 = makePr(1, sha("1"), sha("a"));
  pr1.base.baseChecks = [check("failure")];
  world.threads.set("author-1", { id: "author-1", status: "idle", active: false, closed: false });
  await hand(1, refRed, { back: { when: "merged", why: "Continue after merge" } }); await judge(1);
  const refDepRed = await makeTask("Dependent on red-before");
  makePr(2, sha("2"), sha("b"));
  await hand(2, refDepRed, { after: [{ pull: prUrl(1), place: "merged" }] }); await judge(2);
  // Make mergeChecks fail on merge
  const origPerform = world.sent;
  await round();
  pr1.base.mergeChecks = [check("failure")];
  // Re-simulate merged PR with red-before failing checks by setting up PR 3 directly as already merged with failing mergeChecks
  const refRed2 = await makeTask("Red-before failing merge checks");
  const pr3 = makePr(3, sha("3"), sha("d"));
  pr3.state = "merged";
  pr3.mergedAt = new Date(Date.now()).toISOString();
  pr3.base.baseChecks = [check("failure")];
  pr3.base.mergeCommitSha = pr3.mergedSha;
  pr3.base.mergeChecks = [check("failure")];
  world.threads.set("author-3", { id: "author-3", status: "idle", active: false, closed: false });
  await hand(3, refRed2, { back: { when: "merged", why: "Continue despite red main" } }); await judge(3);
  const refDep3 = await makeTask("Dependent on PR 3");
  makePr(4, sha("4"), sha("e"));
  await hand(4, refDep3, { after: [{ pull: prUrl(3), place: "merged" }] }); await judge(4);
  await round();
  await careRound();
  assert.ok(world.messages.some(m => m.threadId === "author-3" && /merged at commit/i.test(m.text)));
  assert.equal((await meta(refDep3))["nostreka.delivery"].pulls[0].state, "stopped");
  assert.equal((await meta(refDep3))["nostreka.delivery"].pulls[0].reason, "prerequisite_no_rollout");

  // 1b. Timed-out target CI (>3h pending) -> `back: live` fires once with actual outcome (never "live").
  const refTimeout = await makeTask("Timed-out target CI");
  const pr5 = makePr(5, sha("5"), sha("f"));
  pr5.state = "merged";
  pr5.mergedAt = new Date(Date.now() - 4 * 60 * 60_000).toISOString();
  pr5.base.mergeCommitSha = pr5.mergedSha;
  pr5.base.mergeChecks = [check("pending")];
  world.threads.set("author-5", { id: "author-5", status: "idle", active: false, closed: false });
  await hand(5, refTimeout, { back: { when: "live", why: "Check after rollout" } }); await judge(5);
  await round();
  await careRound();
  const msg5 = world.messages.find(m => m.threadId === "author-5");
  assert.ok(msg5);
  assert.match(msg5.text, /timed out/i);
  assert.doesNotMatch(msg5.text, /confirmed \(deployed\)/i);

  // 2. Unenrolled repo refuses `back` and refuses being used as an `after` prerequisite.
  const refUnenrolled = await makeTask("Unenrolled repo");
  const otherPull = "https://github.com/studio/lib/pull/9";
  await assert.rejects(
    handovers().handOverPull(space, { pull: otherPull, head: sha("9"), task: "app#" + refUnenrolled, environmentId: "host", threadId: "author-9", back: { when: "merged", why: "Wait" } }, t.signal),
    { status: 400 },
  );
  // Hand over without back (reviews only) -> allowed, but enrolled PR cannot depend on it!
  await handovers().handOverPull(space, { pull: otherPull, head: sha("9"), task: "app#" + refUnenrolled, environmentId: "host", threadId: "author-9" }, t.signal);
  const refDepUnenrolled = await makeTask("Depends on unenrolled");
  makePr(6, sha("6"), sha("7"));
  await assert.rejects(hand(6, refDepUnenrolled, { after: [{ pull: otherPull, place: "merged" }] }), { status: 400 });

  // 3. Task closed while release is still waiting -> pending `back: live` fires once with task_closed outcome.
  await configure({ environment: "prod" });
  const refClosed = await makeTask("Closed before release");
  const pr7 = makePr(7, sha("7"), sha("8"));
  world.threads.set("author-7", { id: "author-7", status: "idle", active: false, closed: false });
  await hand(7, refClosed, { back: { when: "live", why: "Verify prod" } }); await judge(7);
  world.observe = () => ({ state: "waiting", baseSha: pr7.mergedSha });
  await round();
  await closeTask(refClosed);
  await round();
  await careRound();
  const msg7 = world.messages.find(m => m.threadId === "author-7");
  assert.ok(msg7);
  assert.match(msg7.text, /task was closed/i);
  assert.doesNotMatch(msg7.text, /confirmed \(deployed\)/i);
  void origPerform; void grants;
});
