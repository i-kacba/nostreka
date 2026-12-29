// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { once } from "node:events";
import { handleAgentFilesHttp } from "../build/seszat/shared/agent-files.mjs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { createHome } from "../build/seszat/tet/service.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const release = /^release=(.+)$/m.exec(readFileSync(join(root, "build-seszat.sh"), "utf8"))[1];
const inputs = execFileSync("python3", ["seszat/cache.py", "path", process.env.SESZAT_INPUTS ?? "upstream", "seszat/SHA256SUMS"],
  { cwd: root, encoding: "utf8" }).trim();
const archive = join(inputs, `seszat-${release}-source.tar.gz`);

// The rules by which the engine we ship decides whose turn it is: the pinned source with our patch.
async function engineRules(dir) {
  const guidance = "apps/server/src/orchestration-v2/LocalGuidance.ts", maintenance = "packages/shared/src/maintenanceThread.ts";
  execFileSync("tar", ["-xzf", archive, "-C", dir, "--strip-components=1", ...[guidance, maintenance].map(path => `seszat-${release}/${path}`)]);
  const patch = readFileSync(join(root, "seszat/standalone.patch"), "utf8").split(/^(?=diff --git )/m).find(part => part.startsWith(`diff --git a/${guidance} `));
  execFileSync("patch", ["-d", dir, "-p1", "-F", "0", "-s"], { input: patch });
  const source = pathToFileURL(join(dir, guidance)).href, runtime = new URL("../build/seszat/tet/service.mjs", import.meta.url).href;
  registerHooks({ resolve: (name, context, next) => context.parentURL !== source ? next(name, context) :
    name === "@seszat/shared/maintenanceThread" ? { url: pathToFileURL(join(dir, maintenance)).href, shortCircuit: true } :
    next(name, { ...context, parentURL: runtime }) });
  const { runPromise, succeed } = await import(new URL("../build/seszat/node_modules/effect/dist/Effect.js", import.meta.url));
  return { rules: await import(source), runPromise, succeed };
}

// Catches switches between Spaces that take Rules & Skills, Tasks or the nostreka tools from the owner's own work, and a
// linked sender whose subagent gets them.
test("an isolated Space keeps the owner's turns and subagents, and nobody else's",
  { skip: !existsSync(archive) && "Run ./build-seszat.sh --upstream first." }, async t => {
    const dir = mkdtempSync(join(tmpdir(), "nostreka-owner-turns-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { rules, runPromise, succeed } = await engineRules(dir);
    const path = join(dir, "tet.sqlite"), environmentId = "home";
    const home = createHome(path, { owner: "local:home", homeEnvironmentId: environmentId,
      hosts: [{ environmentId, name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: "fixture" } }] });
    t.after(() => home.close());
    const space = await home.call("createSpace", "personal", { name: "Client", seesOthers: false, visibleToOthers: false }, t.signal, true);
    home.db.prepare("INSERT INTO lib_threads(key,spaceId) VALUES (?,?)")
      .run(JSON.stringify({ source: "seszat", environmentId, threadId: "main" }), space.id);

    const thread = (id, lineage = {}) => ({ id, ownerSubject: null, delegatedFrom: null, deletedAt: null, archivedAt: null, lineage });
    const main = thread("main"), helper = thread("helper", { relationshipToParent: "subagent", parentThreadId: "main" });
    const getThread = id => succeed([main, helper].find(row => row.id === id));
    const sender = { getThread, targetThread: helper, senderThreadId: "main" };
    // Personal Rules & Skills ask the home's database. Tasks and the nostreka tools do not.
    const library = () => runPromise(rules.eligibleSenderThread({ ...sender, environmentId, path }))
      .then(allowed => [rules.eligibleOwnerThread(main, environmentId, undefined, path), allowed && rules.eligibleOwnerThread(helper, environmentId, main, path)]);
    assert.deepEqual(await library(), [true, true]);
    for (const row of [main, helper]) assert.equal(await runPromise(rules.eligibleNostrekaThread(row, getThread)), true);
    assert.equal(await runPromise(rules.eligibleTasksSenderThread(sender)), true);

    // Who started the turn decides about its subagent too. This check stands before all three.
    const excluded = message => [rules.messageExcludesOwnerLibrary(main, message), rules.messageExcludesOwnerLibrary(helper,
      { createdBy: "agent", senderThreadId: "main", context: { sourceSender: rules.turnSender(main, message) } })];
    assert.deepEqual(excluded({ createdBy: "user", ownerGuidance: true }), [false, false]);
    assert.deepEqual(excluded({ createdBy: "agent", linkedSender: { environmentId: "other", threadId: "theirs" }, context: { senderLinkId: "link" } }), [true, true]);
    assert.deepEqual(excluded({ createdBy: "user", context: { guest: { guestMessageId: "guest" } } }), [true, true]);

    // Filing the Space away takes nothing from the work that goes on there.
    await home.call("editSpace", "personal", { id: space.id, archived: true }, t.signal, true);
    assert.deepEqual(await library(), [true, true]);
  });

// Catches a turn resumed by a host restart that starts before the bridge and so loses the owner's tools.
test("right after a restart an owner's turn waits for the bridge, once and only briefly",
  { skip: !existsSync(archive) && "Run ./build-seszat.sh --upstream first." }, async t => {
    const dir = mkdtempSync(join(tmpdir(), "nostreka-owner-bridge-")), file = join(dir, "tasks-bridge.json");
    process.env.NOSTREKA_LOCAL_TASKS_FILE = file;
    t.after(() => { delete process.env.NOSTREKA_LOCAL_TASKS_FILE; rmSync(dir, { recursive: true, force: true }); });
    const { rules, runPromise, succeed } = await engineRules(dir);
    const wait = wanted => runPromise(rules.localTasksStarting(succeed(wanted)));

    assert.equal(await wait(false), false);
    const late = wait(true);
    writeFileSync(file, JSON.stringify({ url: "http://127.0.0.1:4000/tasks", token: "t".repeat(40), author: "seszat", pid: process.pid }), { mode: 0o600 });
    assert.equal(await late, true);
    assert.equal(rules.readLocalTasksEnv().NTSK_SERVER, "http://127.0.0.1:4000/tasks");

    rmSync(file);
    assert.equal(await wait(true), true);
    assert.equal(rules.localTasksStarting(succeed(true)), undefined);
  });

test("a Claude fork upgrades a copied binding only when the inherited history is accepted",
  { skip: !existsSync(archive) && "Run ./build-seszat.sh --upstream first." }, async t => {
    const dir = mkdtempSync(join(tmpdir(), "nostreka-context-fork-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { rules, runPromise, succeed } = await engineRules(dir);
    using db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE guidance_sessions (native_id TEXT PRIMARY KEY COLLATE NOCASE, revision TEXT NOT NULL)");
    const sql = (parts, ...values) => succeed(db.prepare(parts.join("?")).all(...values));
    const narrow = { owner: "owner", spaces: ["personal"] };
    const expanded = { ...narrow, spaces: ["personal", "garden"] };
    const record = rules.historyRecord("rules", expanded);
    const read = id => runPromise(rules.nativeRevision(sql, id));
    for (const [id, source] of [["legacy", "rules"], ["narrow", rules.historyRecord("rules", narrow)], ["same", record]]) {
      await runPromise(rules.bindNative(sql, id, source));
      // ClaudeAdapter.inheritGuidance copies the source before the engine sees the new ID.
      const fork = `fork-${id}`;
      await runPromise(rules.bindNative(sql, fork, await read(id)));
      await runPromise(rules.bindLoadedHistory(sql, fork, record, succeed(true)));
      assert.equal(await read(fork), record);
      assert.equal(await read(id), source);
    }
    await runPromise(rules.bindLoadedHistory(sql, "new", record, succeed(true)));
    assert.equal(await read("new"), record);
    await assert.rejects(runPromise(rules.bindLoadedHistory(sql, "legacy", record, succeed(false))), /Cannot reuse/);
    await assert.rejects(runPromise(rules.bindLoadedHistory(sql, "legacy", record)), /Cannot reuse/);
    assert.equal(await read("legacy"), "rules");
  });

test("placement, open moves and outages keep native history until the home confirms a loss of access",
  { skip: !existsSync(archive) && "Run ./build-seszat.sh --upstream first." }, async t => {
    const dir = mkdtempSync(join(tmpdir(), "nostreka-context-move-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { rules, runPromise, succeed } = await engineRules(dir);
    const home = createHome(join(dir, "tet.sqlite"), { owner: "local:home", homeEnvironmentId: "home", storageDir: dir,
      hosts: [{ environmentId: "home", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: "fixture" } }] });
    t.after(() => home.close());
    const call = (method, params, space = "personal") => home.call(method, space, params, t.signal, true);
    const unplaced = { environmentId: "home", threadId: "before-connection" };
    await assert.rejects(call("agentContextAccess", unplaced), { status: 503 });
    assert.equal((await call("agentLookupContext", unplaced)).status, "unavailable");
    const from = await call("createSpace", { name: "Workshop" });
    const to = await call("createSpace", { name: "Garden", seesOthers: false });
    const environmentId = "away";
    const { threadId } = await call("reserve", { environmentId });
    await call("spaceFilesWrite", { path: "decisions.md", text: "**Gate.** Keep it locked.", baseRevisionId: null }, from.id);
    const read = () => call("agentLookupContext", { threadId, environmentId, query: "gate", scope: { space: from.id } });
    assert.equal((await read()).decisions.length, 1);
    let online = true;
    const bridge = createServer((req, res) => {
      if (!online) return res.writeHead(503).end();
      return handleAgentFilesHttp(req, res, { callHome: (method, params) => call(method, { ...params, environmentId }) });
    });
    bridge.listen(0, "127.0.0.1");
    await once(bridge, "listening");
    t.after(() => bridge.close());
    const env = { NTSK_SERVER: `http://127.0.0.1:${bridge.address().port}/tasks`, NTSK_AUTH_TOKEN: "fixture" };
    const access = () => rules.contextAccess(env, threadId);
    const first = await access();
    assert.ok(first.spaces.includes(from.id));
    assert.deepEqual(await access(), first);
    // A native session from before Space checks already has its original rules.
    using sessions = new DatabaseSync(":memory:");
    sessions.exec("CREATE TABLE guidance_sessions (native_id TEXT PRIMARY KEY COLLATE NOCASE, revision TEXT NOT NULL)");
    const sql = (parts, ...values) => succeed(sessions.prepare(parts.join("?")).all(...values));
    const saved = async () => rules.historyBinding(await runPromise(rules.nativeRevision(sql, "session")));
    await runPromise(rules.bindNative(sql, "session", "rules"));
    assert.ok(rules.canResumeAccess((await saved()).access, first));
    await runPromise(rules.rememberAccess(sql, "session", first));
    assert.deepEqual(await saved(), { revision: "rules", access: first });
    const other = await call("createSpace", { name: "Studio" });
    const library = createLibrary(home.db);
    library.linkProjects([{ id: "kata-drawing", name: "drawing", parentId: from.id }]);
    library.note("kata-drawing", { name: "Palette", text: "Use blue." });
    const expanded = await access();
    assert.ok(expanded.spaces.includes(other.id) && expanded.spaces.includes("kata-drawing"));
    assert.ok(rules.canResumeAccess(first, expanded));
    assert.equal(rules.canResumeAccess(expanded, first), false);
    assert.equal(rules.canResumeAccess(expanded, { ...expanded, owner: "different" }), false);
    assert.equal(rules.canResumeAccess(expanded, null), false);
    const ref = { source: "seszat", environmentId, threadId };
    assert.equal(library.place(ref, "kata-drawing").id, from.id);
    assert.deepEqual(await access(), expanded);
    const move = async (source, target) => {
      const params = { ref, to: target.id };
      const { preview } = await call("previewMove", params, source.id);
      await call("move", { ...params, preview }, source.id);
    };
    await move(from, other);
    assert.deepEqual(await access(), expanded);
    await runPromise(rules.rememberAccess(sql, "session", expanded));
    assert.deepEqual(await saved(), { revision: "rules", access: expanded });
    online = false;
    assert.equal(await access(), undefined);
    assert.ok(rules.canResumeAccess(expanded, await access()));
    await move(other, to);
    assert.ok(rules.canResumeAccess(expanded, await access()));
    online = true;
    const after = await access();
    assert.equal(rules.canResumeAccess((await saved()).access, after), false);
    await assert.rejects(runPromise(rules.rememberAccess(sql, "session", after)), /Space access changed/);
    assert.deepEqual((await saved()).access, expanded);
    assert.equal(rules.canResumeAccess(after, await access()), true);
    assert.equal((await read()).status, "unavailable");
  });
