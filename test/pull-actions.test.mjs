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

const head = "a".repeat(40), repository = "github.com/studio/app", checkUrl = "https://github.com/studio/app/actions/runs/1/job/2";
const refused = status => error => error.status === status;
const ask = more => ({ commandId: randomUUID(), action: "merge", repository, number: 7, accountId: "1", base: "main", head, ...more });

// Seszat's side of the contract with one open pull request. `write` stands for GitHub and may lose its answer.
function engine() {
  const pull = { state: "open", isDraft: false, headSha: head, baseBranch: "main" };
  const world = { pull, sent: [], write() { pull.state = "merged"; }, sessions: 0 };
  const client = { shell: { getSnapshot: async () => ({ projects: [{ id: "project", workspaceRoot: "/app", repositoryIdentity: { canonicalKey: repository } }] }) },
    async rpc(method, input) {
      if (method === "pullRequests.detail") {
        if (input.expectedAccountId !== "1") throw new Error("Another account.");
        return { ...pull };
      }
      world.sent.push([method, input]);
      await world.write();
    } };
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

// Catches an older engine or somebody else's grant that offers or performs an action.
test("only the owner's channel to a computer that can do it takes an action", async t => {
  const environmentId = "host";
  async function open({ capable = true, person, asked = [] } = {}) {
    const client = { getConfig: async () => ({ environment: { capabilities: { pullRequestGitHubDelivery: capable } } }),
      getState: async () => ({ phase: "connected", environmentId, generation: 1 }), getDescriptor: async () => ({ environmentId }),
      getSessionState: async () => ({ authenticated: true, scopes: ["orchestration:read"] }) };
    const server = { onclose() {}, async send(message) { device.onmessage(message); } };
    const device = { async send(message) { server.onmessage(message); } };
    serveWork(server, ":memory:", "grant", { client, ready: true, environmentId, environmentOwnerSubject: "ada", person,
      pullActions: () => async input => { asked.push(input); return { state: "done" }; } });
    t.after(() => server.onclose());
    return workClient(device);
  }
  const { action, ...rest } = ask(), asked = [];
  const mine = await open({ asked });
  assert.deepEqual((await mine("hello")).delivery, ["merge", "update", "retry"]);
  assert.deepEqual(await mine("pullAction", { ...rest, kind: action }), { state: "done" });
  assert.deepEqual(asked, [{ ...rest, action, lookup: undefined, kind: action, base: "main" }]);
  assert.deepEqual((await (await open({ capable: false }))("hello")).delivery, []);
  const guest = await open({ asked, person: { subject: "bob", expiresAt: new Date(Date.now() + 60_000).toISOString() } });
  assert.equal((await guest("hello")).delivery, undefined);
  await assert.rejects(guest("pullAction", { ...rest, kind: action }), refused(400));
  assert.equal(asked.length, 1);
});
