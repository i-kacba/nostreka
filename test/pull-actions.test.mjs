// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPullActions } from "../build/seszat/connect/pull-actions.mjs";
import { serveWork, workClient } from "../build/seszat/connect/work.mjs";
import { workHosts } from "../build/seszat/tet/work-hosts.mjs";
import { EnvironmentAuthorizationError, PullRequestOperationError, PullRequestUnavailableError } from "../build/seszat/node_modules/@seszat/contracts/dist/index.js";
import { SeszatConnectionError } from "../build/seszat/node_modules/@seszat/sdk/dist/index.js";

const head = "a".repeat(40), repository = "github.com/studio/app", checkUrl = "https://github.com/studio/app/actions/runs/1/job/2";
const refused = status => error => error.status === status;
const ask = more => ({ commandId: randomUUID(), action: "merge", repository, number: 7, accountId: "1", base: "main", head, confirm: async () => true, ...more });
const grant = { getState: async () => ({ phase: "connected", environmentId: "host", generation: 1 }), getDescriptor: async () => ({ environmentId: "host" }),
  getSessionState: async () => ({ authenticated: true, scopes: ["orchestration:read"] }) };

// Seszat's side of the contract with one open pull request. `write` stands for GitHub and may lose its answer.
function engine() {
  const pull = { state: "open", isDraft: false, headSha: head, baseBranch: "main" };
  const world = { pull, sent: [], write() { pull.state = "merged"; }, sessions: 0, capable: true };
  const client = { ...grant, getConfig: async () => ({ environment: { capabilities: { pullRequestGitHubDelivery: true, pullRequestBaseState: world.capable, pullRequestReleases: world.releases } } }), shell: { getSnapshot: async () => ({ projects: [{ id: "project", workspaceRoot: "/app", repositoryIdentity: { canonicalKey: repository } }] }) },
    async rpc(method, input) {
      if (method === "pullRequests.detail") {
        if (input.expectedAccountId !== "1") throw new Error("Another account.");
        await world.read?.();
        return { ...pull };
      }
      world.sent.push([method, input]);
      return world.write();
    } };
  world.client = client;
  world.writer = async run => { world.sessions++; return run(client); };
  return world;
}

function store(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-pull-actions-"));
  const open = [];
  t.after(() => { for (const db of open) if (db.isOpen) db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return () => { const db = new DatabaseSync(join(dir, "work.sqlite")); open.push(db); return db; };
}

// Catches a second merge or a second retry after a restart, a lost answer or a repeated request.
test("one request reaches GitHub once, also across a restart", async t => {
  const open = store(t), world = engine(), db = open();
  const first = ask();
  assert.equal(await createPullActions(db, world.writer)({ ...first, lookup: true }), null);
  assert.deepEqual(await createPullActions(db, world.writer)(first), { state: "done" });
  assert.deepEqual(world.sent, [["pullRequests.runAction", { projectId: "project", host: "github.com", repository: "studio/app", number: 7,
    expectedAccountId: "1", expectedHeadSha: head, expectedBaseBranch: "main", action: "merge" }]]);
  db.close();
  const again = createPullActions(open(), world.writer);
  assert.deepEqual(await again(first), { state: "done" });
  await assert.rejects(again({ ...first, number: 8 }), refused(409));

  world.pull.state = "open";
  world.write = () => {};
  assert.deepEqual(await again(ask()), { state: "unconfirmed" });
  assert.deepEqual(await again(ask({ action: "update" })), { state: "done" });
  world.sent.length = 1;
  world.write = () => { throw new Error("Lost."); };
  const retry = ask({ action: "retry", checkUrl });
  assert.deepEqual(await again(retry), { state: "unconfirmed" });
  assert.deepEqual(await createPullActions(open(), world.writer)(retry), { state: "unconfirmed" });
  const lost = ask();
  assert.deepEqual(await again(lost), { state: "unconfirmed" });
  assert.equal(world.sent.length, 3);
  // GitHub merged after all.
  world.pull.state = "merged";
  assert.deepEqual(await again({ ...lost, lookup: true }), { state: "done" });
  assert.equal(world.sent.length, 3);
});

// Catches a request that goes out for another commit, branch, account or repository, or after access ended.
test("nothing is sent when the pull request is not the one that was agreed", async t => {
  const world = engine(), act = createPullActions(store(t)(), world.writer);
  for (const change of [{ headSha: "b".repeat(40) }, { baseBranch: "next" }, { isDraft: true }, { state: "closed" }]) {
    const before = { ...world.pull };
    Object.assign(world.pull, change);
    await assert.rejects(act(ask()), refused(409));
    Object.assign(world.pull, before);
  }
  await assert.rejects(act(ask({ accountId: "2" })));
  await assert.rejects(act(ask({ repository: "github.com/studio/other" })), refused(404));
  await assert.rejects(act(ask(), AbortSignal.abort()));
  const sessions = world.sessions;
  for (const bad of [{ action: "release" }, { action: "retry" }, { checkUrl }, { head: "abc" }, { repository: "git.example/studio/app" }, { commandId: "1" }])
    await assert.rejects(act(ask(bad)), refused(400));
  assert.equal(world.sessions, sessions);
  assert.deepEqual(world.sent, []);
});

// A computer's channel and the home at its other end, over the real protocol and executor.
function channel(t, world, open, more) {
  const server = { onclose() {}, async send(message) { queueMicrotask(() => device.onmessage(structuredClone(message))); } };
  const device = { close() {}, async send(message) { queueMicrotask(() => server.onmessage(structuredClone(message))); } };
  serveWork(server, ":memory:", "grant", { client: world.client, ready: true, environmentId: "host", name: "Desk", environmentOwnerSubject: "ada",
    pullActions: db => createPullActions(db, world.writer), ...more });
  t.after(() => server.onclose());
  return open(device);
}
const wire = ({ action, ...rest }) => ({ ...rest, kind: action });

// Catches a consent taken back while the computer still reads the pull request, and a home that no longer answers.
test("the home is asked again after the pull request was read, and its silence is a no", async t => {
  const world = engine(), request = channel(t, world, workClient);
  let agreed = true;
  const mine = ask({ confirm: async () => agreed });
  world.read = () => { agreed = false; };
  await assert.rejects(request("pullAction", wire(mine)), refused(403));
  await assert.rejects(request("pullAction", wire(ask({ confirm: async () => { throw new Error("Tasks are away."); } }))), refused(403));
  await assert.rejects(request("pullAction", wire(ask({ confirm: undefined }))), refused(403));
  assert.equal(await request("pullAction", { ...wire(mine), lookup: true }), null);
  assert.deepEqual(world.sent, []);
  world.read = undefined;
  agreed = true;
  assert.deepEqual(await request("pullAction", wire(mine)), { state: "done" });
  agreed = false;
  assert.deepEqual(await request("pullAction", { ...wire(mine), lookup: true }), { state: "done" });
  assert.equal(world.sent.length, 1);
});

// Catches an older engine or somebody else's grant that offers or performs an action.
test("only the owner's channel to a computer that can do it takes an action", async t => {
  const world = engine(), mine = channel(t, world, workClient);
  const hello = await mine("hello");
  assert.deepEqual(hello.pullActions, ["merge", "update", "retry"]);
  // A home from before this protocol reads `delivery` and would offer a consent that does nothing.
  assert.equal(hello.delivery, undefined);
  // The engine changed after that answer.
  world.capable = false;
  assert.deepEqual((await mine("hello")).pullActions, []);
  await assert.rejects(mine("pullAction", wire(ask())), refused(426));
  world.capable = true;
  const guest = channel(t, world, workClient, { person: { subject: "bob", expiresAt: new Date(Date.now() + 60_000).toISOString() } });
  assert.equal((await guest("hello")).pullActions, undefined);
  await assert.rejects(guest("pullAction", wire(ask())), refused(400));
  assert.deepEqual(world.sent, []);
});

test("the work channel reads releases and binds a single dispatch to the chosen account, source and inputs", async t => {
  const world = engine(), request = channel(t, world, workClient);
  const release = { workflowId: 40, expectedSha: "b".repeat(40), inputs: { channel: "stable" } };
  const submit = wire(ask({ action: "release", release }));
  await assert.rejects(request("pullAction", submit), refused(426));
  world.releases = true;
  assert((await request("hello")).pullActions.includes("release"));
  await assert.rejects(request("pullAction", submit), refused(409));
  const common = { projectId: "project", host: "github.com", repository: "studio/app", expectedAccountId: "1", base: "main" };
  world.write = () => ({ runs: [], environments: [] });
  assert.deepEqual(await request("releaseState", { repository, base: "main", accountId: "1" }), { runs: [], environments: [] });
  const track = { runId: 12, mergeSha: head, selection: { workflowId: 40, job: "Build", step: "Upload", asset: "app.zip" } };
  world.write = () => ({ state: "waiting" });
  await request("releaseState", { repository, base: "main", accountId: "1", ...track });
  world.pull.state = "merged";
  world.write = () => ({ runId: 12 });
  assert.deepEqual(await request("pullAction", submit), { state: "done", runId: 12 });
  assert.deepEqual(await request("pullAction", { ...submit, lookup: true }), { state: "done", runId: 12 });
  await assert.rejects(request("pullAction", { ...submit, release: { ...release, inputs: {} } }), refused(409));
  assert.deepEqual(world.sent, [["pullRequests.releaseState", common], ["pullRequests.releaseState", { ...common, ...track }],
    ["pullRequests.dispatchRelease", { ...common, ...release }]]);
});

test("a dispatch with no reply stays unconfirmed across a host restart", async t => {
  const world = engine(), open = store(t), db = open();
  world.releases = true;
  world.pull.state = "merged";
  world.write = () => { throw new Error("Lost"); };
  const submit = ask({ action: "release", release: { workflowId: 40, expectedSha: head, inputs: {} } });
  assert.deepEqual(await createPullActions(db, world.writer)(submit), { state: "unconfirmed" });
  db.close();
  assert.deepEqual(await createPullActions(open(), world.writer)(submit), { state: "unconfirmed" });
  assert.equal(world.sent.length, 1);
});

// Catches a refused start that blocks the next attempt as if GitHub might have taken it, and a doubtful one that allows a second run.
test("only an error that Seszat declares refuses a dispatch, also across a host restart", async t => {
  const world = engine(), open = store(t), db = open();
  world.releases = true;
  world.pull.state = "merged";
  const release = { workflowId: 40, expectedSha: head, inputs: {} }, operation = "dispatchRelease";
  const denied = new EnvironmentAuthorizationError({ message: "Missing scope.", code: "auth_scope_required", requiredScope: "source-control:write" });
  const cases = [
    [new PullRequestOperationError({ operation, detail: "The base branch is no longer at the expected commit." }), { state: "refused", reason: "branch_moved" }],
    [new PullRequestOperationError({ operation, detail: "The selected workflow is not active in this repository." }), { state: "refused", reason: "rejected" }],
    [new PullRequestUnavailableError({ reason: "cli-unauthenticated" }), { state: "refused", reason: "rejected" }],
    [denied, { state: "refused", reason: "rejected" }],
    [new SeszatConnectionError({ reason: "closed", detail: "Operation aborted." }), { state: "unconfirmed" }],
    [Object.assign(new Error("Socket closed."), { _tag: "RpcClientError" }), { state: "unconfirmed" }],
    [new DOMException("Timed out.", "TimeoutError"), { state: "unconfirmed" }],
    [null, { state: "unconfirmed" }],
  ].map(([error, expected]) => ({ error, expected, submit: ask({ action: "release", release }) }));
  for (const { error, expected, submit } of cases) {
    world.write = () => { if (error) throw error; return {}; };
    assert.deepEqual(await createPullActions(db, world.writer)(submit), expected);
  }
  db.close();
  const again = createPullActions(open(), world.writer);
  for (const { expected, submit } of cases) {
    assert.deepEqual(await again({ ...submit, lookup: true }), expected);
    assert.deepEqual(await again(submit), expected);
  }
  assert.equal(world.sent.length, cases.length);
  // The same error says nothing certain about a merge.
  world.pull.state = "open";
  world.write = () => { throw cases[0].error; };
  assert.deepEqual(await again(ask()), { state: "unconfirmed" });
});

// Catches a computer whose actions the home does not see, and a question about the consent lost on the way through it.
test("the home reaches the computer it chose", async t => {
  const world = engine();
  let open;
  const hosts = workHosts(undefined, { environmentId: "home", tetOnly: true, name: "Home" }, () => {}, null, null, null, null, use => { open = use; return {}; });
  t.after(() => hosts.close());
  await channel(t, world, device => open({ id: "route", side: "device", service: "tools", host: "desk" }, device, () => true));
  assert.deepEqual(hosts.deliveryHosts(), [{ environmentId: "host", name: "Desk", ready: true, actions: ["merge", "update", "retry"], jobs: [] }]);
  await assert.rejects(hosts.pullAction("host", ask({ confirm: async () => false }), t.signal), refused(403));
  assert.deepEqual(await hosts.pullAction("host", ask(), t.signal), { state: "done" });
  await assert.rejects(hosts.pullAction("other", ask(), t.signal), refused(503));
  assert.equal(world.sent.length, 1);
});
