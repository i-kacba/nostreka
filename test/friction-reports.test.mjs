// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { guidanceGrant } from "../build/seszat/shared/guidance.mjs";

const main = new URL("../build/seszat/tet/main.mjs", import.meta.url).pathname;

function engine() {
  return `import { registerHooks } from "node:module";
    const source = ${JSON.stringify(`
      import { readFileSync, appendFileSync } from "node:fs";
      export function createSeszatClient({ expectedEnvironmentId: environmentId }) {
        const state = { phase: "connected", environmentId, generation: 1,
          serverConfig: { environment: { capabilities: {} }, providers: [], settings: {} } };
        return { async connect() {}, async reconnect() {}, async close() {}, async getState() { return state; },
          async *subscribeState(signal) { yield state; await new Promise(resolve => signal.addEventListener("abort", resolve)); },
          async rpc(method, params) {
            if (process.env.TEST_RPC_LOG) appendFileSync(process.env.TEST_RPC_LOG, JSON.stringify({ environmentId, method, params }) + "\\n");
            throw new Error("Unexpected Seszat RPC in friction-reports test: " + method);
          },
          threads: {
            async list() {
              const time = at => at && { toJSON: () => at };
              return JSON.parse(readFileSync(process.env.TEST_THREADS, "utf8"))[environmentId]
                .map(row => ({ ...row, createdAt: time(row.createdAt), updatedAt: time(row.updatedAt) }));
            },
            async getSnapshot(id) {
              const row = JSON.parse(readFileSync(process.env.TEST_THREADS, "utf8"))[environmentId].find(t => t.id === id) ?? { id };
              return { projection: { thread: row, messages: [], runs: [], turnItems: [] } };
            },
            async *subscribeList() {},
            async *subscribe() {}
          }
        };
      }`)};
    registerHooks({ resolve: (name, context, next) => name === "@seszat/sdk" && context.parentURL.endsWith("/shared/seszat.mjs")
      ? { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true } : next(name, context) });`;
}

async function startHome(t, existing = null) {
  const root = existing?.root ?? mkdtempSync(join(tmpdir(), "nostreka-friction-"));
  const dir = join(root, "tet");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const threads = existing?.threads ?? { home: [], laptop: [] };
  const threadsFile = join(root, "threads.json");
  const rpcLog = join(root, "rpc.log");
  const list = () => writeFileSync(threadsFile, JSON.stringify(threads));
  list();
  const key = existing?.key ?? randomBytes(32).toString("base64url");
  const socket = join(dir, "tet.sock");
  if (!existing) {
    const host = environmentId => ({
      environmentId,
      name: environmentId,
      url: "http://127.0.0.1:1",
      auth: { type: "bearer", token: randomBytes(32).toString("base64url") },
    });
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      owner: "local:home",
      homeEnvironmentId: "home",
      socket,
      devices: [key],
      hosts: [host("home"), host("laptop")],
    }), { mode: 0o600 });
  }
  const child = spawn(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(engine()), main, join(dir, "config.json")], {
    env: { PATH: process.env.PATH, HOME: root, NOSTREKA_HOME: root, TEST_THREADS: threadsFile, TEST_RPC_LOG: rpcLog },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let errors = "";
  child.stderr.on("data", data => { errors += data; });
  const stopChild = async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise(resolve => child.once("exit", resolve));
    }
  };
  t.after(async () => {
    await stopChild();
    if (!existing) rmSync(root, { recursive: true, force: true });
  });
  const descriptor = join(dir, "tasks-local.json");
  while (!existsSync(descriptor)) {
    assert.equal(child.exitCode, null, errors);
    await delay(20);
  }
  const call = (method, params = {}, spaceId = "personal") => new Promise((resolve, reject) => {
    const req = httpRequest({
      socketPath: socket,
      path: "/call",
      method: "POST",
      headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    }, async res => {
      const { value, error } = JSON.parse(Buffer.concat(await res.toArray()));
      if (error) reject(Object.assign(new Error(`${method}: ${error}`), { status: res.statusCode }));
      else resolve(value);
    });
    req.on("error", reject);
    req.end(JSON.stringify({ method, spaceId, params }));
  });
  const { url: tasksUrl, token: tasksToken } = JSON.parse(readFileSync(descriptor, "utf8"));
  const tasksApi = async (method, path, body) => {
    const res = await fetch(tasksUrl + path, {
      method,
      headers: {
        authorization: "Bearer " + tasksToken,
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: res.status, data: await res.json() };
  };
  return { root, dir, key, threads, list, call, tasksApi, stopChild, rpcLog };
}

test("persists friction reports without Tasks/caretaker, survives restart, distinguishes retry/resumption/independent, and deletes cleanly", { timeout: 60_000 }, async t => {
  let home = await startHome(t);
  const ops = await home.call("createSpace", { name: "Ops" });
  const { threadId: t1 } = await home.call("reserve", { environmentId: "home" }, ops.id);
  const { threadId: t2 } = await home.call("reserve", { environmentId: "home" }, ops.id);
  const sub1 = "sub-" + t1;
  const remoteSub1 = "remote-sub-" + t1;
  home.threads.home.push(
    { id: t1, title: "Thread 1" },
    { id: sub1, title: "Subagent 1", lineage: { relationshipToParent: "subagent", parentThreadId: t1 } },
    { id: t2, title: "Thread 2" },
  );
  home.threads.laptop.push(
    { id: remoteSub1, title: "Remote subagent 1", delegatedFrom: { environmentId: "home", threadId: t1 } },
  );
  home.list();

  // Reject oversized text and unexpected conversation/transcript blobs.
  await assert.rejects(
    home.call("recordFrictionReport", {
      environmentId: "home",
      threadId: t1,
      symptom: "x".repeat(301),
      impact: "Krótki skutek",
    }, "personal"),
    err => err.status === 400,
  );
  await assert.rejects(
    home.call("recordFrictionReport", {
      environmentId: "home",
      threadId: t1,
      symptom: "Krótki objaw",
      impact: "Krótki skutek",
      messages: ["full conversation must not be accepted"],
    }, "personal"),
    err => err.status === 400,
  );

  // 1. Record without any Tasks project or caretaker enabled.
  const first = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: t1,
    requestId: "req-lost-reply-1",
    symptom: "Stary odsyłacz do procedury odtwarzania",
    impact: "Agent musiał ręcznie szukać aktualnego pliku",
    location: "runbooks/backup.md",
  }, "personal");
  assert.equal(first.deduplication, "new");
  assert.equal(first.spaceId, ops.id);
  assert.equal(first.seenCount, 1);
  assert.equal(first.task, null);

  // 2. Retry after a lost response (exact same requestId + payload) -> retry, no new row or count increment.
  const retry = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: t1,
    requestId: "req-lost-reply-1",
    symptom: "Stary odsyłacz do procedury odtwarzania",
    impact: "Agent musiał ręcznie szukać aktualnego pliku",
    location: "runbooks/backup.md",
  }, "personal");
  assert.equal(retry.deduplication, "retry");
  assert.equal(retry.id, first.id);
  assert.equal(retry.seenCount, 1);

  // Reusing the same requestId for a different payload fails with 409.
  await assert.rejects(
    home.call("recordFrictionReport", {
      environmentId: "home",
      threadId: t1,
      requestId: "req-lost-reply-1",
      symptom: "Inny problem",
      impact: "Inny skutek",
    }, "personal"),
    err => err.status === 409,
  );

  // 3. Resumption of the same work (subagent of t1 with a new requestId) -> resumed, group count stays 1.
  const resumed = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: sub1,
    parentThreadId: t1,
    requestId: "req-resumed-1",
    symptom: "Stary odsyłacz do procedury odtwarzania",
    impact: "Subagent też trafił na stary link",
    location: "runbooks/backup.md",
  }, "personal");
  assert.equal(resumed.deduplication, "resumed");
  assert.equal(resumed.id, first.id);
  assert.equal(resumed.seenCount, 2);

  // Retry of the resumption stays idempotent (seenCount stays 2).
  const resumedRetry = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: sub1,
    parentThreadId: t1,
    requestId: "req-resumed-1",
    symptom: "Stary odsyłacz do procedury odtwarzania",
    impact: "Subagent też trafił na stary link",
    location: "runbooks/backup.md",
  }, "personal");
  assert.equal(resumedRetry.deduplication, "retry");
  assert.equal(resumedRetry.seenCount, 2);

  // 3b. Cross-host delegation (laptop thread delegatedFrom home thread t1, no task) counts as resumed work.
  const crossHostResumed = await home.call("recordFrictionReport", {
    environmentId: "laptop",
    threadId: remoteSub1,
    requestId: "req-remote-resumed-1",
    symptom: "Stary odsyłacz do procedury odtwarzania",
    impact: "Zdalny subagent też trafił na stary link",
    location: "runbooks/backup.md",
  }, "personal");
  assert.equal(crossHostResumed.deduplication, "resumed");
  assert.equal(crossHostResumed.id, first.id);
  assert.equal(crossHostResumed.seenCount, 3);

  // 4. Independent observation from another thread (same obvious repeat modulo case/diacritics/punctuation).
  const second = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: t2,
    requestId: "req-independent-2",
    symptom: "  stary odsylacz do procedury odtwarzania! ",
    impact: "Stracony czas na szukanie procedury",
    location: "/Runbooks/Backup.md/",
  }, "personal");
  assert.equal(second.deduplication, "new");
  assert.notEqual(second.id, first.id);
  assert.equal(second.groupId, first.groupId);

  // 5. Different problem in the SAME file stays distinguishable (separate group).
  const different = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: t2,
    symptom: "Brak kroku weryfikacji sumy kontrolnej",
    impact: "Nie wiadomo czy kopia jest kompletna",
    location: "runbooks/backup.md",
  }, "personal");
  assert.equal(different.deduplication, "new");
  assert.notEqual(different.groupId, first.groupId);

  // 5b. Meaningful operators (< vs >) in the same file & same thread stay distinct (never merged by resumed).
  const opLt = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: t2,
    symptom: "Błąd dla x < 0",
    impact: "Zwraca NaN dla ujemnych",
    location: "math.mjs",
  }, "personal");
  const opGt = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: t2,
    symptom: "Błąd dla x > 0",
    impact: "Przepełnienie dla dodatnich",
    location: "math.mjs",
  }, "personal");
  assert.equal(opLt.deduplication, "new");
  assert.equal(opGt.deduplication, "new");
  assert.notEqual(opLt.id, opGt.id);
  assert.notEqual(opLt.groupId, opGt.groupId);

  // 6. Full process restart preserves all reports and groups.
  await home.stopChild();
  home = await startHome(t, home);
  const afterRestart = await home.call("frictionReports", {}, ops.id);
  assert.equal(afterRestart.totalReports, 5);
  assert.equal(afterRestart.groups.length, 4);
  const repeatedGroup = afterRestart.groups.find(g => g.id === first.groupId);
  assert.equal(repeatedGroup.count, 2);
  assert.equal(repeatedGroup.totalSeen, 4);
  const distinctGroup = afterRestart.groups.find(g => g.id === different.groupId);
  assert.equal(distinctGroup.count, 1);

  // 7. Owner deletion removes only that entry, purges its content from SQLite, and keeps the rest of the group intact.
  const afterDelete = await home.call("frictionReports", { remove: first.id }, ops.id);
  assert.equal(afterDelete.removed, first.id);
  assert.equal(afterDelete.totalReports, 4);
  const remainingGroup = afterDelete.groups.find(g => g.id === first.groupId);
  assert.equal(remainingGroup.count, 1);
  assert.deepEqual(remainingGroup.entries.map(e => e.id), [second.id]);

  // Verify deleted report content is purged from SQLite (only minimal tombstone remains in tet_friction_requests).
  const inspectDb = new DatabaseSync(join(home.dir, "tet.sqlite"), { readOnly: true });
  try {
    assert.equal(inspectDb.prepare("SELECT * FROM tet_friction_reports WHERE id = ?").get(first.id), undefined);
    const reqRow = inspectDb.prepare("SELECT reportId, deleted FROM tet_friction_requests WHERE requestId = ?").get("req-lost-reply-1");
    assert.equal(reqRow?.reportId, first.id);
    assert.equal(reqRow?.deleted, 1);
  } finally {
    inspectDb.close();
  }

  // Late retry of the deleted report's requestId does not resurrect it.
  const lateRetry = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: t1,
    requestId: "req-lost-reply-1",
    symptom: "Stary odsyłacz do procedury odtwarzania",
    impact: "Agent musiał ręcznie szukać aktualnego pliku",
    location: "runbooks/backup.md",
  }, "personal");
  assert.equal(lateRetry.deduplication, "retry");
  assert.equal(lateRetry.deleted, true);
  assert.equal((await home.call("frictionReports", {}, ops.id)).totalReports, 4);
});

test("handles concurrent retries, resumptions, and independent writes safely", { timeout: 60_000 }, async t => {
  const home = await startHome(t);
  const work = await home.call("createSpace", { name: "Concurrent" });
  const ids = [];
  for (let i = 0; i < 4; i++) {
    const { threadId } = await home.call("reserve", { environmentId: "home" }, work.id);
    ids.push(threadId);
    home.threads.home.push({ id: threadId, title: "Worker " + i });
  }
  home.list();

  // 3 concurrent identical retries from thread 0
  const retryBatch = await Promise.all([0, 1, 2].map(() => home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: ids[0],
    requestId: "concurrent-retry-key",
    symptom: "Polecenie builda zawiesza się na cache",
    impact: "Trzeba powtarzać uruchomienie",
    location: "build-seszat.sh",
  }, "personal")));
  assert.equal(new Set(retryBatch.map(r => r.id)).size, 1);
  assert.equal(retryBatch.filter(r => r.deduplication === "new").length, 1);
  assert.equal(retryBatch.filter(r => r.deduplication === "retry").length, 2);

  // 3 concurrent independent observations from threads 1, 2, 3
  const indepBatch = await Promise.all([ids[1], ids[2], ids[3]].map((threadId, idx) => home.call("recordFrictionReport", {
    environmentId: "home",
    threadId,
    requestId: `concurrent-indep-${idx}`,
    symptom: "Polecenie builda zawiesza się na cache",
    impact: "Opóźnienie w testach",
    location: "build-seszat.sh",
  }, "personal")));
  assert.equal(new Set(indepBatch.map(r => r.id)).size, 3);
  assert.ok(indepBatch.every(r => r.groupId === retryBatch[0].groupId));

  const listed = await home.call("frictionReports", {}, work.id);
  assert.equal(listed.totalReports, 4);
  assert.equal(listed.groups.length, 1);
  assert.equal(listed.groups[0].count, 4);
});

test("links existing tasks read-only without title matching, exposes pause and inherited together, and enforces live visibility", { timeout: 60_000 }, async t => {
  const home = await startHome(t);
  const open = await home.call("createSpace", { name: "Open" });
  const secret = await home.call("createSpace", { name: "Secret", visibleToOthers: false });

  // Create Tasks project "studio" and wait for discovery to register it in the home library.
  const { data: { project } } = await home.tasksApi("POST", "/api/v1/projects", { name: "studio", actor: "agent" });
  const projectSpaceId = "kata-" + project.uid.toLowerCase();
  let discovered = null;
  for (let i = 0; i < 40; i++) {
    const spaces = await home.call("agentListSpaces", {}, "personal");
    discovered = spaces.spaces.find(s => s.id === projectSpaceId);
    if (discovered) break;
    await delay(50);
  }
  assert.ok(discovered, "project space should be discovered");
  await home.call("editSpace", { id: projectSpaceId, parentId: open.id });

  const { data: { issue: task1 } } = await home.tasksApi("POST", `/api/v1/projects/${project.id}/issues`, {
    title: "Stary odsyłacz w backup.md",
    actor: "agent",
  });
  const { data: { issue: plan } } = await home.tasksApi("POST", `/api/v1/projects/${project.id}/issues`, {
    title: "Plan prywatny",
    actor: "agent",
    metadata: { "nostreka.involve": "together" },
  });
  const { data: { issue: child } } = await home.tasksApi("POST", `/api/v1/projects/${project.id}/issues`, {
    title: "Podzadanie planu",
    actor: "agent",
  });
  const parentLink = await home.tasksApi("POST", `/api/v1/projects/${project.id}/issues/${child.short_id}/links`, {
    type: "parent",
    to_ref: plan.short_id,
    actor: "agent",
  });
  assert.ok(parentLink.status >= 200 && parentLink.status < 300, JSON.stringify(parentLink));

  const { threadId: tUnlinked } = await home.call("reserve", { environmentId: "home" }, open.id);
  const { threadId: tLinked } = await home.call("reserve", { environmentId: "home" }, open.id);
  const { threadId: tResumedTask } = await home.call("reserve", { environmentId: "home" }, open.id);
  const { threadId: tSecret } = await home.call("reserve", { environmentId: "home" }, secret.id);
  home.threads.home.push(
    { id: tUnlinked, title: "Unlinked" },
    { id: tLinked, title: "Linked" },
    { id: tResumedTask, title: "Resumed task" },
    { id: tSecret, title: "Secret thread" },
  );
  home.list();

  // Attach tLinked and tResumedTask to task1 via seszat.threads, and pause task1.
  await home.tasksApi("POST", `/api/v1/projects/${project.id}/issues/${task1.short_id}/metadata`, {
    actor: "agent",
    patch: { "seszat.threads": [tLinked, tResumedTask], "nostreka.paused": true },
  });
  const beforeIssue = (await home.tasksApi("GET", `/api/v1/projects/${project.id}/issues/${task1.short_id}`)).data;

  // 1. Thread NOT linked to task1 must NOT auto-link by similar title!
  const unlinkedReport = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tUnlinked,
    symptom: "Stary odsyłacz w backup.md",
    impact: "Nie udało się otworzyć procedury",
    location: "backup.md",
  }, "personal");
  assert.equal(unlinkedReport.task, null);

  // 2. Thread linked to task1 auto-links read-only and shows paused: true.
  const linkedReport = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tLinked,
    symptom: "Stary odsyłacz w backup.md",
    impact: "Trzeba było szukać pliku",
    location: "backup.md",
  }, "personal");
  assert.equal(linkedReport.deduplication, "new");
  assert.equal(linkedReport.groupId, unlinkedReport.groupId);
  assert.equal(linkedReport.task.uid, task1.uid);
  assert.equal(linkedReport.task.link, "nostreka://task/" + task1.uid);
  assert.equal(linkedReport.task.paused, true);

  // Resuming the SAME task in another thread counts as resumed work, not a third independent observation.
  const resumedTaskReport = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tResumedTask,
    requestId: "req-resumed-task-1",
    symptom: "Stary odsyłacz w backup.md",
    impact: "Ponowne trafienie podczas wznowienia",
    location: "backup.md",
  }, "personal");
  assert.equal(resumedTaskReport.deduplication, "resumed");
  assert.equal(resumedTaskReport.id, linkedReport.id);

  // 2b. Retry after auto-linked task is unlinked from thread must NOT 409, and a new requestId
  // from the same thread must still collapse via thread root workKey.
  const autoRetryFirst = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tLinked,
    requestId: "req-auto-unlink-1",
    symptom: "Brak zmiennej środowiskowej",
    impact: "Test wymaga dodatkowej konfiguracji",
    location: "env.mjs",
  }, "personal");
  assert.equal(autoRetryFirst.deduplication, "new");
  assert.equal(autoRetryFirst.task.uid, task1.uid);

  await home.tasksApi("POST", `/api/v1/projects/${project.id}/issues/${task1.short_id}/metadata`, {
    actor: "agent",
    patch: { "seszat.threads": [tResumedTask] },
  });
  const autoRetrySecond = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tLinked,
    requestId: "req-auto-unlink-1",
    symptom: "Brak zmiennej środowiskowej",
    impact: "Test wymaga dodatkowej konfiguracji",
    location: "env.mjs",
  }, "personal");
  assert.equal(autoRetrySecond.deduplication, "retry");
  assert.equal(autoRetrySecond.id, autoRetryFirst.id);
  assert.equal(autoRetrySecond.task.uid, task1.uid);

  const sameThreadAfterUnlink = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tLinked,
    requestId: "req-auto-unlink-2",
    symptom: "Brak zmiennej środowiskowej",
    impact: "Test wymaga dodatkowej konfiguracji",
    location: "env.mjs",
  }, "personal");
  assert.equal(sameThreadAfterUnlink.deduplication, "resumed");
  assert.equal(sameThreadAfterUnlink.id, autoRetryFirst.id);
  assert.equal(sameThreadAfterUnlink.seenCount, 2);

  // Restore seszat.threads for subsequent visibility checks.
  await home.tasksApi("POST", `/api/v1/projects/${project.id}/issues/${task1.short_id}/metadata`, {
    actor: "agent",
    patch: { "seszat.threads": [tLinked, tResumedTask] },
  });

  // Verify task1 comments and paused flag were never touched by friction reports.
  const afterIssue = (await home.tasksApi("GET", `/api/v1/projects/${project.id}/issues/${task1.short_id}`)).data;
  assert.deepEqual(afterIssue.comments ?? [], beforeIssue.comments ?? []);
  assert.equal(afterIssue.issue.metadata["nostreka.paused"], true);

  // 3. Explicit link to child task under "together" plan exposes inherited onlyWithPerson: true.
  const childReport = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tUnlinked,
    symptom: "Brak opisu uprawnień",
    impact: "Nie wiadomo co sprawdzić",
    task: `studio#${child.short_id}`,
  }, "personal");
  assert.equal(childReport.task.uid, child.uid);
  assert.equal(childReport.task.onlyWithPerson, true);

  // 4. Thread moved to hidden Space disappears completely from Open (title, link, AND group count!).
  const openBeforeMove = await home.call("frictionReports", {}, open.id);
  const groupBeforeMove = openBeforeMove.groups.find(g => g.id === unlinkedReport.groupId);
  assert.equal(groupBeforeMove.count, 2);

  const moveTarget = { ref: { source: "seszat", environmentId: "home", threadId: tLinked }, to: secret.id };
  const movePlan = await home.call("previewMove", moveTarget, open.id);
  await home.call("move", { ...moveTarget, preview: movePlan.preview }, open.id);
  const openAfterThreadMove = await home.call("frictionReports", {}, open.id);
  const groupAfterThreadMove = openAfterThreadMove.groups.find(g => g.id === unlinkedReport.groupId);
  assert.equal(groupAfterThreadMove.count, 1);
  assert.deepEqual(groupAfterThreadMove.entries.map(e => e.id), [unlinkedReport.id]);
  // Cannot delete the now-invisible report from Open.
  await assert.rejects(
    home.call("frictionReports", { remove: linkedReport.id }, open.id),
    err => err.status === 404,
  );

  // Retrying the old requestId from tResumedTask (which previously resumed linkedReport) must NOT leak hidden seenCount/task.
  const hiddenRetry = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tResumedTask,
    requestId: "req-resumed-task-1",
    symptom: "Stary odsyłacz w backup.md",
    impact: "Ponowne trafienie podczas wznowienia",
    location: "backup.md",
  }, "personal");
  assert.equal(hiddenRetry.deduplication, "retry");
  assert.equal(hiddenRetry.unavailable, true);
  assert.equal(hiddenRetry.seenCount, undefined);
  assert.equal(hiddenRetry.task, undefined);

  // A fresh observation from tResumedTask (still in Open) must NOT merge into the now-hidden linkedReport;
  // it must be stored as a new visible report in Open!
  const freshAfterHide = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tResumedTask,
    requestId: "req-resumed-task-2",
    symptom: "Stary odsyłacz w backup.md",
    impact: "Świeża obserwacja po ukryciu poprzedniego wątku",
    location: "backup.md",
  }, "personal");
  assert.equal(freshAfterHide.deduplication, "new");
  assert.notEqual(freshAfterHide.id, linkedReport.id);
  assert.equal(freshAfterHide.seenCount, 1);
  const openAfterFresh = await home.call("frictionReports", {}, open.id);
  const groupAfterFresh = openAfterFresh.groups.find(g => g.id === unlinkedReport.groupId);
  assert.equal(groupAfterFresh.count, 2);
  assert.ok(groupAfterFresh.entries.some(e => e.id === freshAfterHide.id));
  assert.ok(!groupAfterFresh.entries.some(e => e.id === linkedReport.id));

  // 5. Hidden Space / Excluded from Tet rules.
  const secretReport = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tSecret,
    symptom: "Prywatny problem w ukrytym Space",
    impact: "Blokuje pracę w Secret",
  }, "personal");
  assert.equal(secretReport.spaceId, secret.id);

  // Hidden Space thread cannot write into Open.
  await assert.rejects(
    home.call("recordFrictionReport", {
      environmentId: "home",
      threadId: tSecret,
      space: open.id,
      symptom: "Próba wycieku",
      impact: "Nie powinno przejść",
    }, "personal"),
    err => err.status === 403,
  );
  // Tet (personal) cannot read or write Secret (excluded from Tet).
  await assert.rejects(
    home.call("frictionReports", { space: secret.id }, "personal"),
    err => err.status === 403,
  );
  await assert.rejects(
    home.call("recordFrictionReport", { space: secret.id, symptom: "Z Teta", impact: "Odmowa" }, "personal"),
    err => err.status === 403,
  );
  // Owner viewing Secret directly sees and can delete Secret's report.
  const secretView = await home.call("frictionReports", {}, secret.id);
  assert.equal(secretView.totalReports, 1);
  assert.equal(secretView.groups[0].entries[0].id, secretReport.id);

  // 6. Moving project studio to Secret strips task link/title/ref from Open's remaining reports!
  await home.call("editSpace", { id: projectSpaceId, parentId: secret.id });
  const openAfterProjectMove = await home.call("frictionReports", {}, open.id);
  const childEntryAfterMove = openAfterProjectMove.groups.flatMap(g => g.entries).find(e => e.id === childReport.id);
  assert.ok(childEntryAfterMove);
  assert.equal(childEntryAfterMove.task, null);
  assert.doesNotMatch(JSON.stringify(openAfterProjectMove), new RegExp(child.title));
  assert.doesNotMatch(JSON.stringify(openAfterProjectMove), new RegExp(child.uid));

  // Deleting a report that was linked to a task leaves the task completely intact.
  const childBeforeDelete = (await home.tasksApi("GET", `/api/v1/projects/${project.id}/issues/${child.short_id}`)).data;
  await home.call("frictionReports", { remove: childReport.id }, open.id);
  const childAfterDelete = (await home.tasksApi("GET", `/api/v1/projects/${project.id}/issues/${child.short_id}`)).data;
  assert.equal(childAfterDelete.issue.status, "open");
  assert.equal(childAfterDelete.issue.revision, childBeforeDelete.issue.revision);

  // 7. Caretaker modes ("off", "care", "act") produce zero side effects (no threads started, no RPCs, no task edits).
  for (const mode of ["off", "care", "act"]) {
    await home.call("caretaker", { mode }, open.id);
    await home.call("recordFrictionReport", {
      environmentId: "home",
      threadId: tUnlinked,
      symptom: `Sygnał w trybie ${mode}`,
      impact: "Brak efektów ubocznych",
    }, "personal");
  }
  await delay(150);
  const rpcLogText = existsSync(home.rpcLog) ? readFileSync(home.rpcLog, "utf8") : "";
  assert.equal(rpcLogText, "", "friction reports must never invoke Seszat RPCs or models");

  // 8. Paired work host sync grant allows recordFrictionReport for its own environmentId only.
  const stop = new AbortController();
  t.after(() => stop.abort());
  const syncCall = guidanceGrant(
    {
      homeEnvironmentId: "home",
      async guidance({ method, spaceId, params }) {
        try { return { status: 200, data: { value: await home.call(method, params, spaceId) } }; }
        catch (error) { return { status: error.status, data: { error: error.message } }; }
      },
    },
    {
      device: "laptop",
      guidance: { access: "sync", homeEnvironmentId: "home", spaceId: "personal", environmentId: "laptop" },
      current: () => true,
      signal: stop.signal,
    },
  );
  const { threadId: laptopThread } = await home.call("reserve", { environmentId: "laptop" }, open.id);
  home.threads.laptop.push({ id: laptopThread, title: "Laptop work" });
  home.list();
  const synced = await syncCall({
    method: "recordFrictionReport",
    spaceId: "personal",
    params: {
      environmentId: "laptop",
      threadId: laptopThread,
      symptom: "Zdalne zgłoszenie z laptopa",
      impact: "Działa przez sync grant",
    },
  });
  assert.equal(synced.status, 200);
  assert.equal(synced.data.value.spaceId, open.id);
  const spoofed = await syncCall({
    method: "recordFrictionReport",
    spaceId: "personal",
    params: {
      environmentId: "home",
      threadId: tUnlinked,
      symptom: "Podszycie pod inny host",
      impact: "Powinno zostać odrzucone",
    },
  });
  assert.equal(spoofed.status, 403);
});
