// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createTasksBridge } from "../build/seszat/connect/tasks-bridge.mjs";
import { guidanceGrant } from "../build/seszat/shared/guidance.mjs";
import { createStorageStore } from "../build/seszat/storage/store.mjs";
import { createHome } from "../build/seszat/tet/service.mjs";
import { createTasksClient, startTasksDaemon } from "../build/seszat/tet/tasks.mjs";

const NTSK = process.env.NTSK_TEST_BINARY ?? new URL("../build/seszat/ntsk", import.meta.url).pathname;

// A home with a real ledger, one Space on another storage host, and a paired computer whose agents use the real bridge.
async function openHomes(t) {
  const root = fs.mkdtempSync(join(tmpdir(), "nostreka-links-"));
  const dirs = Object.fromEntries(["tet", "remote", "bulk", "paired"].map(name => [name, join(root, name)]));
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { mode: 0o700 });
  const daemon = await startTasksDaemon({ dir: root });
  let home, bridge, remote;
  t.after(async () => {
    await bridge?.close();
    await home?.close();
    remote?.close();
    await daemon.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const tasks = createTasksClient(daemon.endpoint);
  const ids = {};
  for (const name of ["studio", "garden"]) {
    const { project } = (await tasks.request("POST", "/api/v1/projects", { body: { name, actor: "agent" } })).data;
    ids[name] = "kata-" + project.uid.toLowerCase();
  }
  const found = Promise.withResolvers();
  home = createHome(join(dirs.tet, "tet.sqlite"), { owner: "owner", homeEnvironmentId: "home", storageDir: dirs.tet, hosts: [
    { environmentId: "home", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } },
  ] }, () => { if (home?.getSpace(ids.studio) && home.getSpace(ids.garden)) found.resolve(); }, tasks);
  bridge = createTasksBridge({ home: dirs.paired });
  remote = createStorageStore({ home: dirs.remote, hostId: "box", name: "Box", storageRoots: [{ id: "bulk", name: "Bulk", path: dirs.bulk }] });
  home.start();
  await found.promise;
  const own = (method, spaceId, params = {}) => home.call(method, spaceId, params, t.signal, true);
  const spaces = { ...ids };
  for (const [name, visibleToOthers] of [["Ideas", true], ["Vault", false]]) spaces[name] = (await own("createSpace", "personal", { name, visibleToOthers })).id;
  // The second project keeps its documents on the other computer.
  const { folderName } = home.getSpace(ids.garden);
  home.db.prepare("UPDATE lib_spaces SET storageHostId='box', storageRootId='bulk' WHERE id=?").run(ids.garden);
  const ref = { id: ids.garden, name: "garden", folderName, storageHostId: "box", storageRootId: "bulk" };
  remote.registerSpace(ref, { throwOnError: true });
  remote.spaceFiles.ensureSpaceFolder(ref);
  const client = Object.fromEntries(["stat", "read", "write", "move"].map(name => [name, async (space, path, options) => remote.spaceFiles[name](ref, path, options)]));
  const box = { away: false };
  home.workHosts.storage.call = async (_host, use) => {
    if (box.away) throw Object.assign(new Error("Box is offline."), { status: 503 });
    return use(client);
  };

  const off = new Set();
  const sync = { access: "sync", homeEnvironmentId: "home", spaceId: "personal", environmentId: "paired" };
  const guidance = guidanceGrant({ homeEnvironmentId: "home", async guidance({ method, spaceId, params }, signal) {
    if (off.has(method)) return { status: 403, data: { error: "Guidance access unavailable." } };
    try { return { status: 200, data: { value: await home.call(method, spaceId, params, signal, true) } }; }
    catch (error) { return { status: error.status ?? 502, data: { error: error.message } }; }
  } }, { device: "device", guidance: sync, current: () => true, signal: t.signal });
  await bridge.reconcileActiveRoutes(["home"]);
  await bridge.setSyncRoute("home", { guidance: sync, request: guidance });
  bridge.setStorageChannel("box", { hostId: "box", name: "Box", client, channel: { active: true } });
  const { url, token } = JSON.parse(fs.readFileSync(bridge.descriptorPath, "utf8"));

  const assign = (threadId, spaceId) => home.db.prepare("INSERT INTO lib_threads(key,spaceId,placedBy) VALUES (?,?,'person')")
    .run(JSON.stringify({ source: "seszat", environmentId: "paired", threadId }), spaceId);
  const docs = async (threadId, tool, args) => {
    const response = await fetch(url.replace(/\/tasks$/, "/mcp"), { method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "x-seszat-thread-id": threadId },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }) });
    const { isError, content: [{ text }] } = (await response.json()).result;
    return isError ? { error: text } : JSON.parse(text);
  };
  const ntsk = async (threadId, ...args) => {
    try {
      const { stdout } = await promisify(execFile)(NTSK, ["--json", ...args], { cwd: root, env: { PATH: process.env.PATH, HOME: root, NTSK_HOME: join(root, "cli"),
        NTSK_SERVER: url, NTSK_AUTH_TOKEN: token, NTSK_AUTHOR: "agent", NTSK_TELEMETRY_ENABLED: "0", SESZAT_THREAD_ID: threadId } });
      return JSON.parse(stdout);
    } catch (error) { return { error: error.stderr + error.stdout }; }
  };
  const create = (threadId, project, title, ...args) => ntsk(threadId, "--project", project, "create", title, ...args);
  return { home, own, spaces, assign, docs, ntsk, create, tasks, off, box };
}

const source = (...value) => ["--meta", "nostreka.source=" + value[0], ...(value[1] ? ["--meta", "nostreka.sourceRevision=" + value[1]] : [])];

test("an idea leads to its plans and tasks, and each of them back to the version it came from", { timeout: 60_000 }, async t => {
  const { home, own, spaces, docs, create, ntsk, assign } = await openHomes(t);
  assign("author", "personal");
  const idea = await docs("author", "write_document", { space: "Ideas", name: "lamp.md", text: "# Lamp", baseRevisionId: null });
  const plan = await docs("planner", "write_document", { space: "studio", name: "lamp-plan.md", text: "# Plan", baseRevisionId: null,
    source: "Ideas/lamp.md", sourceRevisionId: idea.revisionId });
  assert.deepEqual([plan.source.name, plan.source.revisionId], ["lamp.md", idea.revisionId], JSON.stringify(plan));
  // This plan lives on another storage host.
  const second = await docs("planner", "write_document", { space: "garden", name: "lamp-outdoors.md", text: "# Outdoors", baseRevisionId: null, source: "Ideas/" + idea.itemId });
  assert.equal(second.source?.itemId, idea.itemId, JSON.stringify(second));

  const direct = await create("w1", "garden", "Buy a bulb", ...source("Ideas/lamp.md"));
  const planned = await create("w1", "studio", "Draw the shade", ...source("studio/lamp-plan.md", plan.revisionId));
  const outdoors = await create("w1", "studio", "Dig a trench", ...source("garden/lamp-outdoors.md"));
  assert.equal(direct.issue?.metadata["nostreka.source"], `${spaces.Ideas}/${idea.itemId}`, JSON.stringify(direct));
  assert.equal(planned.issue?.metadata["nostreka.sourceRevision"], plan.revisionId, JSON.stringify(planned));

  const links = async () => own("documentLinks", spaces.Ideas, { name: (await home.spaceFiles.stat(home.getSpace(spaces.Ideas), undefined, { itemId: idea.itemId })).path });
  const shape = ({ documents, tasks }) => [tasks.map(row => row.title), documents.map(row => [row.name, row.tasks.map(task => task.title)])];
  const tree = [["Buy a bulb"], [["lamp-plan.md", ["Draw the shade"]], ["lamp-outdoors.md", ["Dig a trench"]]]];
  assert.deepEqual(shape(await links()), tree);

  // Closed work, a new version, a new name and a plan put away in a history folder keep the way in both directions.
  await ntsk("w1", "--project", "studio", "close", planned.issue.short_id, "--done", "--message", "The shade is drawn and was checked against the plan.", "--commit", "abcdef123456");
  const edited = await docs("author", "write_document", { space: "Ideas", name: "lamp.md", text: "# Lamp, brighter", baseRevisionId: idea.revisionId });
  await own("spaceFilesMove", spaces.Ideas, { from: "lamp.md", to: "bright-lamp.md", baseRevisionId: edited.revisionId });
  await own("spaceFilesMkdir", spaces.studio, { path: "history" });
  await own("spaceFilesMove", spaces.studio, { from: "lamp-plan.md", to: "history/lamp-plan.md", baseRevisionId: plan.revisionId });
  await docs("author", "write_document", { space: "Ideas", name: "lamp.md", text: "# Another lamp", baseRevisionId: null, source: "none" });
  const after = await links();
  assert.deepEqual(shape(after), [tree[0], [["history/lamp-plan.md", ["Draw the shade"]], tree[1][1]]]);
  assert.equal(after.documents[0].tasks[0].stage, "done");
  const task = await own("projectTasks", spaces.studio, { issue: planned.issue.short_id });
  assert.deepEqual([task.source.name, task.source.isCurrent], ["history/lamp-plan.md", true]);
  const back = await own("documentLinks", spaces.studio, { name: "history/lamp-plan.md" });
  assert.deepEqual([back.source.name, back.source.isCurrent, back.source.revisionId], ["bright-lamp.md", false, idea.revisionId]);
  const original = await docs("author", "read_document", { space: "Ideas", itemId: back.source.itemId, revisionId: back.source.revisionId });
  assert.equal(original.text, "# Lamp");
  assert.equal((await docs("author", "read_document", { space: "Ideas", itemId: idea.itemId })).text, "# Lamp, brighter");
});

test("a wrong or missing source is refused before anything is saved, and work without one stays possible", { timeout: 60_000 }, async t => {
  const { docs, create, ntsk, tasks, off, assign, spaces } = await openHomes(t);
  assign("author", "personal");
  const count = async () => (await tasks.request("GET", "/api/v1/issues")).data.issues.length;
  const idea = await docs("author", "write_document", { space: "Ideas", name: "kite.md", text: "# Kite", baseRevisionId: null });
  const other = await docs("author", "write_document", { space: "Ideas", name: "boat.md", text: "# Boat", baseRevisionId: null, source: "none" });

  for (const [wrong, reason] of [[["Ideas/ghost.md"], /not found/], [["Ideas/kite.md", other.revisionId], /revision/], [["Ideas/" + randomUUID()], /not found/], [["kite.md"], /Name the source/]])
    assert.match((await create("fresh", "studio", "Fly it", ...source(...wrong))).error, reason);
  assert.match((await docs("fresh", "write_document", { space: "studio", name: "plan.md", text: "# Plan", baseRevisionId: null, source: "Ideas/ghost.md" })).error, /not found/);
  assert.match((await docs("fresh", "read_document", { space: "studio", name: "plan.md" })).error, /not found/i);
  assert.equal(await count(), 0);

  // A conversation without material says nothing. One that opened the idea has to say where the work comes from.
  assert.ok((await create("fresh", "studio", "Sweep the floor")).issue);
  await docs("reader", "read_document", { space: "Ideas", name: "kite.md" });
  assert.match((await create("reader", "studio", "Fly it")).error, new RegExp(`${spaces.Ideas}/kite\\.md`));
  assert.match((await docs("reader", "write_document", { space: "studio", name: "plan.md", text: "# Plan", baseRevisionId: null })).error, /kite\.md/);
  assert.equal(await count(), 1);
  const alone = await create("reader", "studio", "Water the plants", ...source("none"));
  assert.deepEqual(Object.keys(alone.issue.metadata ?? {}), [], JSON.stringify(alone));

  // A retry finds the first task, also after the idea changed.
  const once = ["--idempotency-key", "kite-1"];
  assert.match((await create("reader", "studio", "Fly it", ...source("Ideas/kite.md"), ...once)).error, /sourceRevision/);
  const first = await create("reader", "studio", "Fly it", ...source("Ideas/kite.md", idea.revisionId), ...once);
  await docs("author", "write_document", { space: "Ideas", name: "kite.md", text: "# Kite 2", baseRevisionId: idea.revisionId });
  const again = await create("reader", "studio", "Fly it", ...source("Ideas/kite.md", idea.revisionId), ...once);
  assert.equal(again.issue?.uid, first.issue?.uid, JSON.stringify([first, again]));

  // The link of an existing task goes through the same check.
  const set = value => ntsk("reader", "--project", "studio", "meta", "set", alone.issue.short_id, "nostreka.source", value);
  assert.match((await set("Ideas/ghost.md")).error, /not found/);
  assert.equal((await set("Ideas/boat.md")).error, undefined);

  // A document never comes from itself, also through another one.
  const plan = await docs("fresh", "write_document", { space: "studio", name: "plan.md", text: "# Plan", baseRevisionId: null, source: "Ideas/boat.md" });
  assert.match((await docs("author", "write_document", { space: "Ideas", name: "boat.md", text: "# Boat 2", baseRevisionId: other.revisionId, source: "studio/plan.md" })).error, /itself/);
  assert.ok(plan.source);

  // An older home keeps saving documents. It refuses only a source that it cannot check.
  off.add("agentDocumentSource");
  assert.ok((await docs("reader", "write_document", { space: "studio", name: "note.md", text: "x", baseRevisionId: null })).revisionId);
  assert.ok((await docs("reader", "write_document", { space: "studio", name: "note2.md", text: "x", baseRevisionId: null, source: "Ideas/boat.md" })).error);
  assert.match((await docs("author", "read_document", { space: "studio", name: "note2.md" })).error, /not found/i);
});

test("a link without a revision keeps the version the conversation read", { timeout: 60_000 }, async t => {
  const { own, docs, create, ntsk, spaces } = await openHomes(t);
  const first = await docs("author", "write_document", { space: "garden", name: "pond.md", text: "# Pond", baseRevisionId: null });
  const second = await docs("author", "write_document", { space: "garden", name: "pond.md", text: "# Pond 2", baseRevisionId: first.revisionId });
  // One conversation reads the old version on purpose, another reads the current one before somebody edits it.
  await docs("past", "read_document", { space: "garden", itemId: first.itemId, revisionId: first.revisionId });
  await docs("late", "read_document", { space: "garden", name: "pond.md" });
  const third = await docs("author", "write_document", { space: "garden", name: "pond.md", text: "# Pond 3", baseRevisionId: second.revisionId });
  for (const [thread, revisionId] of [["past", first.revisionId], ["late", second.revisionId], ["fresh", third.revisionId]]) {
    const plan = await docs(thread, "write_document", { space: "studio", name: thread + ".md", text: "# Plan", baseRevisionId: null, source: "garden/pond.md" });
    assert.equal(plan.source?.revisionId, revisionId, JSON.stringify(plan));
    const task = await create(thread, "studio", "Dig for " + thread, ...source("garden/pond.md"));
    assert.equal(task.issue?.metadata["nostreka.sourceRevision"], revisionId, JSON.stringify(task));
  }
  assert.equal((await own("documentLinks", spaces.garden, { name: "pond.md" })).tasks.length, 3);
  // The person can still choose another version.
  const chosen = await create("past", "studio", "Fill it", ...source("garden/pond.md", third.revisionId));
  assert.equal(chosen.issue.metadata["nostreka.sourceRevision"], third.revisionId);
});

test("a source stays required while its storage or the home does not answer", { timeout: 60_000 }, async t => {
  const { docs, create, tasks, off, box, home } = await openHomes(t);
  const count = async () => (await tasks.request("GET", "/api/v1/issues")).data.issues.length;
  await docs("author", "write_document", { space: "garden", name: "shed.md", text: "# Shed", baseRevisionId: null });
  await docs("reader", "read_document", { space: "garden", name: "shed.md" });
  box.away = true;
  const missing = [await create("reader", "studio", "Paint it"), await docs("reader", "write_document", { space: "studio", name: "plan.md", text: "# Plan", baseRevisionId: null })];
  for (const { error } of missing) {
    assert.match(error, /doesn't answer now/);
    assert.doesNotMatch(error, /shed/);
  }
  assert.match((await create("reader", "studio", "Paint it", ...source("garden/shed.md"))).error, /offline/);
  assert.equal(await count(), 0);
  assert.ok((await create("reader", "studio", "Sweep", ...source("none"))).issue);
  box.away = false;
  assert.match((await create("reader", "studio", "Paint it")).error, /garden\/shed\.md/);

  // A failure of the check itself is no older home.
  const { call } = home;
  home.call = (method, ...rest) => method === "agentDocumentSource" ? Promise.reject(Object.assign(new Error("Tet is offline."), { status: 503 })) : call(method, ...rest);
  assert.match((await docs("reader", "write_document", { space: "studio", name: "plan.md", text: "# Plan", baseRevisionId: null })).error, /offline/);
  home.call = call;
  assert.match((await docs("author", "read_document", { space: "studio", name: "plan.md" })).error, /not found/i);
  off.add("agentDocumentSource");
  assert.ok((await docs("reader", "write_document", { space: "studio", name: "plan.md", text: "# Plan", baseRevisionId: null })).revisionId);
});

test("a hidden Space never gives away the title of a source or of the work that came from it", { timeout: 60_000 }, async t => {
  const { own, docs, create, ntsk, assign, spaces } = await openHomes(t);
  assign("insider", spaces.Vault);
  assign("outsider", "personal");
  const secret = await docs("insider", "write_document", { space: "Vault", name: "surprise.md", text: "# Party", baseRevisionId: null });
  assert.match((await create("outsider", "studio", "Guess", ...source("Vault/surprise.md"))).error, /not visible/);
  assert.match((await create("outsider", "studio", "Guess", ...source(`${spaces.Vault}/${secret.itemId}`))).error, /not visible/);
  const task = await create("insider", "studio", "Order a cake", ...source("Vault/surprise.md"));
  await docs("insider", "write_document", { space: "studio", name: "cake.md", text: "# Cake", baseRevisionId: null, source: "Vault/surprise.md" });

  const seen = [await own("projectTasks", spaces.studio, { issue: task.issue.short_id }), await own("documentLinks", spaces.studio, { name: "cake.md" }),
    await docs("outsider", "read_document", { space: "studio", name: "cake.md" }), await ntsk("outsider", "--project", "studio", "show", task.issue.short_id),
    await ntsk("outsider", "--project", "studio", "search", "surprise")];
  assert.deepEqual([seen[0].source, seen[1].source, seen[2].source], [{ unavailable: true }, { unavailable: true }, { unavailable: true }]);
  assert.doesNotMatch(JSON.stringify(seen), /surprise\.md|Party/);

  // Access that ends later hides the source, and the conversation is no longer asked about it by name.
  const trip0 = await docs("outsider", "write_document", { space: "Ideas", name: "trip.md", text: "# Trip", baseRevisionId: null, source: "none" });
  const trip = await create("outsider", "studio", "Pack", ...source("Ideas/trip.md", trip0.revisionId));
  await own("editSpace", "personal", { id: spaces.Ideas, visibleToOthers: false });
  assert.deepEqual((await own("projectTasks", spaces.studio, { issue: trip.issue.short_id })).source, { unavailable: true });
  assert.doesNotMatch((await create("outsider", "studio", "Unpack")).error ?? "", /trip/);
  // From the hidden Space the work in a visible one can still be found.
  assert.deepEqual((await own("documentLinks", spaces.Ideas, { name: "trip.md" })).tasks.map(row => row.title), ["Pack"]);
});
