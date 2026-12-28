// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { migrateTetDatabase, migrateWorkDatabase } from "./tet.mjs";

const OLD = "11111111-1111-4111-8111-111111111111", ENGINE = "22222222-2222-4222-8222-222222222222", LAPTOP = "33333333-3333-4333-8333-333333333333";
const directory = mkdtempSync(join(tmpdir(), "tet-migrate-"));
after(() => rmSync(directory, { recursive: true, force: true }));

const json = JSON.stringify;
const ref = (environmentId, threadId, rest = {}) => ({ source: "seszat", environmentId, threadId, ...rest });
const digest = value => createHash("sha256").update(json(value)).digest("hex");

// The tables of tet.sqlite with a reference to a computer, and their neighbours.
const SCHEMA = `
CREATE TABLE tet_owner (id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT, home TEXT);
CREATE TABLE tet_devices (tag TEXT PRIMARY KEY, digest BLOB UNIQUE);
CREATE TABLE tet_contact (id INTEGER PRIMARY KEY CHECK(id=1), threadId TEXT UNIQUE NOT NULL);
CREATE TABLE tet_work_hosts (environmentId TEXT PRIMARY KEY, routeId TEXT NOT NULL, name TEXT NOT NULL, seen INTEGER NOT NULL);
CREATE TABLE tet_work (environmentId TEXT, threadId TEXT, runId TEXT, PRIMARY KEY(environmentId,threadId));
CREATE TABLE tet_care_threads (environmentId TEXT, threadId TEXT, wrote INTEGER NOT NULL, PRIMARY KEY (environmentId,threadId));
CREATE TABLE tet_care_work (id TEXT PRIMARY KEY, spaceId TEXT NOT NULL, ended INTEGER, data TEXT NOT NULL);
CREATE TABLE tet_known_models (environmentId TEXT NOT NULL, harness TEXT NOT NULL, slug TEXT NOT NULL, seenAt INTEGER NOT NULL, PRIMARY KEY (environmentId,harness,slug));
CREATE TABLE tet_matters (id TEXT PRIMARY KEY, spaceId TEXT, kind TEXT, origin TEXT, data TEXT, status TEXT, nextCheck INTEGER, revision INTEGER DEFAULT 0, checkpoint TEXT, risk TEXT);
CREATE TABLE tet_events (eventId TEXT PRIMARY KEY, spaceId TEXT, kind TEXT, subject TEXT, data TEXT, status TEXT, due INTEGER, threadId TEXT, started INTEGER, reason TEXT, speech TEXT);
CREATE TABLE tet_ideas (id TEXT PRIMARY KEY, spaceId TEXT NOT NULL, status TEXT NOT NULL, eventId TEXT, data TEXT NOT NULL, updatedAt INTEGER NOT NULL);
CREATE TABLE tet_watches (id TEXT PRIMARY KEY, spaceId TEXT NOT NULL, ref TEXT NOT NULL, agreement TEXT NOT NULL, delivery TEXT);
CREATE TABLE tet_session (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL);
CREATE TABLE tet_receipts (id TEXT PRIMARY KEY, result TEXT);
CREATE TABLE tet_memory (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER DEFAULT 0, claims TEXT DEFAULT '[]');
CREATE TABLE tet_memory_seen (version TEXT PRIMARY KEY);
CREATE TABLE tet_memory_withdrawn (claimId TEXT PRIMARY KEY, claim TEXT NOT NULL, position INTEGER NOT NULL);
CREATE TABLE tet_pull_handovers (id TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE tet_integration_actions (id TEXT PRIMARY KEY, args TEXT NOT NULL, environmentId TEXT, threadId TEXT);
CREATE TABLE tet_guides (spaceId TEXT, kind TEXT, name TEXT, body TEXT, enabled INTEGER NOT NULL DEFAULT 1, for_roles TEXT NOT NULL DEFAULT 'all', hosts_json TEXT, source_meta_json TEXT, PRIMARY KEY(spaceId,kind,name));
CREATE TABLE tet_guide_writes (spaceId TEXT, environmentId TEXT, threadId TEXT, runId TEXT, messageId TEXT, revision INTEGER, result TEXT, PRIMARY KEY(spaceId,environmentId,threadId,revision));
CREATE TABLE tet_guide_repo_sources (source_id TEXT PRIMARY KEY, scope TEXT NOT NULL DEFAULT 'local', host_environment_id TEXT);
CREATE TABLE tet_guide_meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE tet_posts (commandId TEXT PRIMARY KEY, spaceId TEXT, kind TEXT, threadId TEXT, messageId TEXT, delivered INTEGER DEFAULT 0);
CREATE TABLE lib_spaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, storageHostId TEXT, parentId TEXT);
CREATE TABLE lib_storage_defaults (id INTEGER PRIMARY KEY CHECK(id=1), hostId TEXT, rootId TEXT NOT NULL DEFAULT 'spaces');
CREATE TABLE lib_threads (key TEXT PRIMARY KEY, spaceId TEXT REFERENCES lib_spaces, info TEXT, continuation TEXT, placedBy TEXT);
CREATE TABLE lib_handoffs (id TEXT PRIMARY KEY, source TEXT NOT NULL, target TEXT UNIQUE NOT NULL REFERENCES lib_threads(key) ON DELETE CASCADE, expires INTEGER NOT NULL);
CREATE TABLE lib_removed (key TEXT PRIMARY KEY);
CREATE TABLE lib_messages (seq INTEGER PRIMARY KEY, thread TEXT REFERENCES lib_threads ON DELETE CASCADE, id TEXT, position INTEGER, body TEXT, UNIQUE(thread,id));
CREATE VIRTUAL TABLE lib_search USING fts5(words, tokenize='trigram');
CREATE TABLE lib_revisions (seq INTEGER PRIMARY KEY, id TEXT, spaceId TEXT REFERENCES lib_spaces, data TEXT, words TEXT, saveKey TEXT);
CREATE TABLE tet_vectors (thread TEXT, messageId TEXT, vector BLOB NOT NULL, PRIMARY KEY(thread,messageId));
CREATE TABLE tet_delegations (thread TEXT PRIMARY KEY, parent TEXT NOT NULL);
CREATE TABLE tet_indexed (thread TEXT PRIMARY KEY, stamp TEXT NOT NULL);
CREATE VIEW seszat_personal_threads AS SELECT home AS environment_id, key->>'threadId' AS thread_id FROM tet_owner, lib_threads;`;

let files = 0;
function home(fill = () => {}) {
  const path = join(directory, `${files++}.sqlite`);
  using db = new DatabaseSync(path);
  // Synthetic files need no protection from a power cut.
  db.exec("PRAGMA synchronous=OFF");
  db.exec(SCHEMA);
  const add = (table, row) => db.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => "?")})`).run(...Object.values(row));
  add("tet_owner", { id: 1, owner: "local:" + OLD, home: OLD });
  add("lib_spaces", { id: "personal", name: "Personal" });
  fill(add, db);
  return path;
}
function dump(path) {
  using db = new DatabaseSync(path, { readOnly: true });
  return Object.fromEntries(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'lib_search%' ORDER BY name").all()
    .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all().map(row => ({ ...row }))]));
}
// Fills a home, moves it and returns the changed database next to the original.
function move(fill) {
  const path = home(fill), before = dump(path);
  const report = migrateTetDatabase(path, OLD, ENGINE);
  return { before, after: dump(path), report, path };
}
function refuses(fill, message) {
  const path = home(fill), before = dump(path);
  assert.throws(() => migrateTetDatabase(path, OLD, ENGINE), message);
  assert.deepEqual(dump(path), before);
}

test("a moved home forgets the old installation's managed set", () => {
  const { after } = move(add => {
    add("tet_guide_meta", { key: "rev:personal", value: "9" });
    add("tet_guide_meta", { key: "managed_snapshot", value: "old" });
  });
  assert.deepEqual(after.tet_guide_meta, [{ key: "rev:personal", value: "10" }]);
});

// Catches a live reference that still names the closed engine, a key with another spelling and a changed grant.
test("live references move to the new engine, and the home keeps its identity and grants", () => {
  const key = json(ref(OLD, "tet")), child = json(ref(OLD, "child")), far = json(ref(LAPTOP, "far"));
  const at = ref(OLD, "tet", { messageId: "m" });
  const { before, after: db, path } = move(add => {
    add("tet_devices", { tag: "phone", digest: Buffer.from("grant") });
    add("tet_contact", { id: 1, threadId: "tet" });
    for (const id of [ENGINE, LAPTOP]) add("tet_work_hosts", { environmentId: id, routeId: "route", name: "Host", seen: 1 });
    for (const [environmentId, threadId] of [[OLD, "child"], [ENGINE, "worker"], [LAPTOP, "far"]]) {
      add("tet_work", { environmentId, threadId, runId: "run" });
      add("tet_care_threads", { environmentId, threadId, wrote: 1 });
    }
    for (const entry of [key, child, far]) add("lib_threads", { key: entry, spaceId: "personal" });
    add("lib_removed", { key: json(ref(OLD, "gone")) });
    add("lib_revisions", { seq: 1, id: "file", spaceId: "personal", saveKey: json([{ ...at, fileId: "f" }, null]),
      data: json({ kind: "document", fileRef: { ...at, fileId: "f" }, statement: { ref: at, text: `Sent from ${OLD}` }, refs: [ref(LAPTOP, "far")] }) });
    add("tet_vectors", { thread: key, messageId: "m", vector: Buffer.from("v") });
    add("tet_delegations", { thread: child, parent: key });
    add("tet_indexed", { thread: child, stamp: json([1, "2026-12-28T08:00:00.000Z", 3, false, ref(OLD, "tet")]) });
    add("tet_matters", { id: "job", spaceId: "personal", kind: "job", status: "active", origin: json({ ...at, requestedIn: "personal" }), checkpoint: "null",
      data: json({ title: "Job", brief: `Look at t3-thread://v2/${OLD}/tet`, environmentId: OLD, args: { environmentId: OLD },
        work: { ref: ref(OLD, "child"), messageId: "w" }, changes: [{ origin: at, text: "More" }] }) });
    add("tet_events", { eventId: "event", data: json({ origin: at, link: `t3-thread://v2/${OLD}/tet#m`, text: `See t3-thread://v2/${OLD}/tet#m` }) });
    add("tet_ideas", { id: "idea", spaceId: "personal", status: "stopped", updatedAt: 1, data: json({ keys: ["k"], evidence: [
      { source: "@history", id: json(at), version: "1" }, { source: "@history", id: json(ref(LAPTOP, "far")), version: "2" }] }) });
    add("tet_watches", { id: "watch", spaceId: "personal", ref: json(at), agreement: `Tell me about ${OLD}`,
      delivery: json({ destination: ref(OLD, "tet"), event: { eventId: "e", text: `[Original](t3-thread://v2/${OLD}/tet#m)` } }) });
    add("tet_session", { id: 1, state: json({ readThreads: { [OLD]: ["a", "b"], [ENGINE]: ["b", "c"] }, lastSnapshot: null }) });
    add("tet_care_work", { id: "visit", spaceId: "personal", data: json({ environmentId: OLD, ref: ref(OLD, "child") }) });
    add("tet_pull_handovers", { id: "pull", data: json({ environmentId: OLD, pull: { thread: "child" } }) });
    add("tet_integration_actions", { id: "action", args: json({ environmentId: OLD }), environmentId: OLD, threadId: "tet" });
    add("tet_guides", { spaceId: "personal", kind: "instruction", name: "Rule", body: `Only on ${OLD}`, enabled: 0, hosts_json: json([OLD, "Laptop"]),
      source_meta_json: json({ sourceHostEnvironmentId: OLD }) });
    add("tet_guide_writes", { spaceId: "personal", environmentId: OLD, threadId: "tet", revision: 1, result: json({ after: { hosts: [OLD] } }) });
    add("tet_guide_repo_sources", { source_id: "repo", scope: "sync", host_environment_id: OLD });
    add("tet_guide_meta", { key: `migrated_local_guidance:${OLD}:codex`, value: "1" });
    add("tet_receipts", { id: "receipt", result: json({ environmentId: OLD }) });
    add("lib_storage_defaults", { id: 1, hostId: OLD });
  });
  const thread = json(ref(ENGINE, "tet")), moved = { ...at, environmentId: ENGINE };
  for (const table of ["tet_owner", "tet_devices", "tet_contact", "tet_guide_meta", "tet_receipts"]) assert.deepEqual(db[table], before[table], table);
  assert.deepEqual(db.tet_merged_engine, [{ id: 1, environmentId: ENGINE }]);
  assert.deepEqual(db.tet_work_hosts.map(row => row.environmentId), [LAPTOP]);
  for (const table of ["tet_work", "tet_care_threads"]) {
    assert.deepEqual(db[table].map(row => [row.environmentId, row.threadId]), [[ENGINE, "child"], [ENGINE, "worker"], [LAPTOP, "far"]]);
  }
  assert.deepEqual(db.lib_threads.map(row => row.key), [thread, json(ref(ENGINE, "child")), far]);
  assert.equal(db.lib_removed[0].key, json(ref(ENGINE, "gone")));
  assert.equal(db.lib_revisions[0].saveKey, json([{ ...moved, fileId: "f" }, null]));
  assert.equal(db.lib_revisions[0].data, json({ kind: "document", fileRef: { ...moved, fileId: "f" },
    statement: { ref: moved, text: `Sent from ${OLD}` }, refs: [ref(LAPTOP, "far")] }));
  assert.equal(db.tet_vectors[0].thread, thread);
  assert.deepEqual(db.tet_delegations, [{ thread: json(ref(ENGINE, "child")), parent: thread }]);
  assert.deepEqual(db.tet_indexed, [{ thread: json(ref(ENGINE, "child")), stamp: json([1, "2026-12-28T08:00:00.000Z", 3, false, ref(ENGINE, "tet")]) }]);
  assert.equal(db.tet_matters[0].origin, json({ ...moved, requestedIn: "personal" }));
  assert.equal(db.tet_matters[0].data, json({ title: "Job", brief: `Look at t3-thread://v2/${OLD}/tet`, environmentId: ENGINE, args: { environmentId: OLD },
    work: { ref: ref(ENGINE, "child"), messageId: "w" }, changes: [{ origin: moved, text: "More" }] }));
  assert.equal(db.tet_events[0].data, json({ origin: moved, link: `t3-thread://v2/${ENGINE}/tet#m`, text: `See t3-thread://v2/${OLD}/tet#m` }));
  assert.deepEqual(JSON.parse(db.tet_ideas[0].data).evidence.map(item => item.id), [json(moved), far]);
  assert.equal(db.tet_watches[0].ref, json(moved));
  assert.equal(db.tet_watches[0].agreement, before.tet_watches[0].agreement);
  // A repeated delivery has to stay identical to be recognised.
  assert.equal(db.tet_watches[0].delivery, json({ destination: ref(ENGINE, "tet"), event: { eventId: "e", text: `[Original](t3-thread://v2/${OLD}/tet#m)` } }));
  assert.deepEqual(JSON.parse(db.tet_session[0].state).readThreads, { [ENGINE]: ["b", "c", "a"] });
  assert.equal(db.tet_care_work[0].data, json({ environmentId: ENGINE, ref: ref(ENGINE, "child") }));
  assert.equal(JSON.parse(db.tet_pull_handovers[0].data).environmentId, ENGINE);
  assert.deepEqual(db.tet_integration_actions[0], { id: "action", args: json({ environmentId: OLD }), environmentId: ENGINE, threadId: "tet" });
  assert.deepEqual(db.tet_guides[0], { ...before.tet_guides[0], source_meta_json: json({ sourceHostEnvironmentId: ENGINE }) });
  assert.equal(db.tet_guide_writes[0].environmentId, ENGINE);
  assert.equal(db.tet_guide_writes[0].result, json({ after: { hosts: [OLD] } }));
  assert.equal(db.tet_guide_repo_sources[0].host_environment_id, ENGINE);
  assert.equal(db.lib_storage_defaults[0].hostId, ENGINE);
  assert.throws(() => migrateTetDatabase(path, OLD, ENGINE), /already moved/);
});

// Catches history that changes its origin because the restored home had the same ID.
test("imported history stays as it was, and only the live thread that continues it moves", () => {
  const imported = { source: "backup", environmentId: OLD, threadId: "archived" }, key = json(imported);
  const { before, after: db, path } = move((add, raw) => {
    add("lib_threads", { key, spaceId: "personal", info: json({ ref: imported, title: OLD }), continuation: json(ref(OLD, "tet")) });
    add("lib_threads", { key: json(ref(OLD, "tet")), spaceId: "personal" });
    add("lib_messages", { seq: 1, thread: key, id: "m", position: 0, body: json({ ref: { ...imported, messageId: "m" }, text: OLD }) });
    add("lib_removed", { key: json({ ...imported, messageId: "gone" }) });
    raw.prepare("INSERT INTO lib_search(rowid,words) VALUES (1,?)").run(`words ${OLD}`);
  });
  for (const table of ["lib_messages", "lib_removed"]) assert.deepEqual(db[table], before[table], table);
  assert.deepEqual(db.lib_threads[0], { ...before.lib_threads[0], continuation: json(ref(ENGINE, "tet")) });
  using live = new DatabaseSync(path);
  assert.equal(live.prepare("SELECT rowid FROM lib_search WHERE lib_search MATCH ?").get(`"${OLD}"`).rowid, 1);
});

// Catches memory that forgets a finished job because the version of the job covers its origin.
test("memory keeps what it learned from a matter and its removed entries", () => {
  const version = (id, origin) => digest([id, { spaceId: "personal", origin: json(origin), kind: "reminder", status: "delivered", at: "2026-12-01", state: null }]);
  const at = ref(OLD, "tet", { messageId: "m" }), moved = { ...at, environmentId: ENGINE }, other = { ...at, environmentId: LAPTOP };
  const claim = (origin, id) => ({ id: "claim", text: "Fact", sources: [
    { ref: { source: "matter", id }, version: version(id, origin), origin: { ref: origin, spaceId: "personal" } },
    { ref: origin, spaceId: "personal", version: "message" }] });
  const { after: db } = move(add => {
    for (const [id, origin] of [["a", at], ["b", other]]) {
      add("tet_matters", { id, spaceId: "personal", kind: "reminder", status: "delivered", origin: json(origin), data: json({ at: "2026-12-01" }), checkpoint: "null" });
      add("tet_memory_seen", { version: version(id, origin) });
    }
    add("tet_memory", { id: 1, revision: 4, claims: json([claim(at, "a"), claim(other, "b")]) });
    add("tet_memory_withdrawn", { claimId: "claim", claim: json(claim(at, "a")), position: 0 });
  });
  assert.deepEqual(JSON.parse(db.tet_memory[0].claims), [claim(moved, "a"), claim(other, "b")]);
  assert.deepEqual(JSON.parse(db.tet_memory_withdrawn[0].claim), claim(moved, "a"));
  assert.deepEqual(db.tet_memory_seen.map(row => row.version), [version("a", moved), version("b", other)]);
});

test("a model that both engines know is kept once", () => {
  const { after: db } = move(add => {
    for (const [environmentId, slug, seenAt] of [[OLD, "both", 1], [ENGINE, "both", 2], [OLD, "tet", 3], [LAPTOP, "both", 4]]) {
      add("tet_known_models", { environmentId, harness: "codex", slug, seenAt });
    }
  });
  assert.deepEqual(db.tet_known_models.map(row => [row.environmentId, row.slug, row.seenAt]),
    [[ENGINE, "both", 2], [ENGINE, "tet", 3], [LAPTOP, "both", 4]]);
});

// Catches a lost row, a guess and a half finished move.
test("an ambiguous home is refused and stays as it was", () => {
  const thread = (add, id, name) => add("lib_threads", { key: json(ref(id, name)), spaceId: "personal" });
  refuses(add => { thread(add, OLD, "same"); thread(add, ENGINE, "same"); }, /same entry in lib_threads\.key/);
  refuses(add => { for (const id of [OLD, ENGINE]) add("tet_work", { environmentId: id, threadId: "same" }); }, /same entry in tet_work/);
  for (const [from, to] of [[OLD, LAPTOP], [LAPTOP, OLD], [OLD, ENGINE]]) {
    refuses(add => {
      thread(add, to, "copy");
      add("lib_handoffs", { id: "move", source: json(ref(from, "thread")), target: json(ref(to, "copy")), expires: 1 });
    }, /still moving/);
  }
  refuses((add, db) => db.prepare("UPDATE lib_spaces SET storageHostId=?").run(ENGINE), /keeps its files/);
  refuses(add => add("lib_storage_defaults", { id: 1, hostId: ENGINE }), /keeps its files/);
  refuses((add, db) => { db.exec("CREATE TABLE tet_future(data TEXT)"); add("tet_future", { data: json(ref(OLD, "x")) }); }, /tet_future\.data/);
  refuses(add => add("tet_care_work", { id: "a", spaceId: "personal", data: json({ computer: OLD }) }), /tet_care_work\.data/);
  refuses(add => add("tet_care_work", { id: "a", spaceId: "personal", data: json({ seen: { [OLD]: 1 } }) }), /tet_care_work\.data/);
  refuses(add => add("tet_care_work", { id: "a", spaceId: "personal", data: `{"private ${OLD}` }), /^Error: Invalid JSON in tet_care_work\.data\.$/);
  refuses((add, db) => { db.exec("PRAGMA foreign_keys=OFF"); add("lib_messages", { seq: 1, thread: json(ref(OLD, "lost")), id: "m" }); }, /broken references/);
  refuses((add, db) => db.prepare("UPDATE tet_owner SET owner='someone'").run(), /another home/);
  refuses((add, db) => db.prepare("UPDATE tet_owner SET home=?").run(LAPTOP), /another home/);
});

test("only a consistent, unused copy is accepted", () => {
  const path = home(), bytes = readFileSync(path);
  assert.throws(() => migrateTetDatabase(path, OLD, OLD), /same environment ID/);
  assert.throws(() => migrateTetDatabase(path, OLD, ""), /two environment IDs/);
  assert.throws(() => migrateTetDatabase("tet.sqlite", OLD, ENGINE), /absolute path/);
  assert.throws(() => migrateTetDatabase(join(directory, "missing.sqlite"), OLD, ENGINE), /absolute path/);
  writeFileSync(path + "-wal", "pending");
  assert.throws(() => migrateTetDatabase(path, OLD, ENGINE), /outside the database/);
  rmSync(path + "-wal");
  {
    using other = new DatabaseSync(path);
    other.exec("BEGIN IMMEDIATE");
    assert.throws(() => migrateTetDatabase(path, OLD, ENGINE), /locked/);
    other.exec("ROLLBACK");
  }
  assert.deepEqual(readFileSync(path), bytes);
  migrateTetDatabase(path, OLD, ENGINE);
});

// Catches a rule for one computer that reaches the agent's threads, or that stops without a word.
test("guidance limited to the old engine stops the move until the person decides", () => {
  const rule = fields => add => add("tet_guides", { spaceId: "personal", kind: "instruction", name: "Private", body: "Text", hosts_json: json([OLD]), ...fields });
  refuses(rule({}), /would reach every thread of the merged engine: instruction "Private"\. In the running home, choose other computers/);
  refuses(rule({ hosts_json: json(["Laptop", ` ${OLD.toUpperCase()} `]) }), /"Private"/);
  refuses(rule({ for_roles: json({ tet: false, work: "always" }) }), /"Private"/);
  refuses(add => add("tet_guide_repo_sources", { source_id: "notes", host_environment_id: OLD }), /Git source "notes"/);
  for (const fields of [{ enabled: 0 }, { for_roles: "tet" }, { for_roles: json({ tet: "always", work: false }) }, { body: null }, { hosts_json: json([LAPTOP]) }]) {
    const { before, after: db } = move(rule(fields));
    assert.deepEqual(db.tet_guides, before.tet_guides);
  }
});

const TET = "t".repeat(43), AGENT = "a".repeat(43), PHONE = "p".repeat(43), GRANT = "g".repeat(43), OTHER = "o".repeat(43);
const command = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function ledger(path, routes, blocked = []) {
  using db = new DatabaseSync(path);
  db.exec("PRAGMA synchronous=OFF; CREATE TABLE routes (id TEXT PRIMARY KEY, operator TEXT, retired INTEGER); CREATE TABLE blocked (id TEXT PRIMARY KEY)");
  for (const route of routes) db.prepare("INSERT INTO routes VALUES (?,?,?)").run(...route);
  for (const id of blocked) db.prepare("INSERT INTO blocked VALUES (?)").run(id);
}
// A merged home and the agent's copies, each beside the ledger of its own device.
function pair({ jobs = [[GRANT, command(1), "alpha", "job", "first"]], fill = () => {}, tet = [[GRANT, TET, 0]], agent = [[GRANT, AGENT, 0]], blocked } = {}) {
  const root = join(directory, `pair-${files++}`), work = join(root, "agent", "work.sqlite"), path = join(root, "tet", "tet.sqlite");
  for (const name of ["agent", "tet"]) mkdirSync(join(root, name), { recursive: true });
  writeFileSync(path, readFileSync(home((add, db) => {
    add("lib_spaces", { id: "alpha", name: "Alpha" });
    add("lib_spaces", { id: "kata-1", name: "Project", parentId: "alpha" });
    fill(add, db);
  })));
  migrateTetDatabase(path, OLD, ENGINE);
  if (tet) ledger(join(root, "tet", "connect.json.fleet.sqlite"), tet);
  if (agent) ledger(join(root, "agent", "seszat.json.fleet.sqlite"), agent, blocked);
  using db = new DatabaseSync(work);
  db.exec("PRAGMA synchronous=OFF; CREATE TABLE jobs (grantId TEXT, commandId TEXT, space TEXT, threadId TEXT UNIQUE, messageId TEXT, PRIMARY KEY(grantId,commandId))");
  for (const job of jobs) db.prepare("INSERT INTO jobs VALUES (?,?,?,?,?)").run(...job);
  return { root, path, work, run: (device = TET, engine = ENGINE) => migrateWorkDatabase(path, work, engine, device, AGENT) };
}
function unavailable(options, message, ...args) {
  const { path, run } = pair(options), before = dump(path);
  assert.throws(() => run(...args), message);
  assert.deepEqual(dump(path), before);
}

// The checks of `control`, `job` and `recoverJob` before they write to, stop or find a job of the home's own engine.
function reach(t, path) {
  const db = new DatabaseSync(path, { readOnly: true });
  t.after(() => db.close());
  return {
    write: threadId => !!db.prepare("SELECT 1 FROM tet_work WHERE environmentId=? AND threadId=?").get(ENGINE, threadId),
    stop: (space, threadId) => db.prepare(`SELECT p.messageId FROM tet_work w JOIN tet_posts p USING(threadId)
      WHERE w.environmentId=? AND w.threadId=? AND p.kind='work' AND p.spaceId=?
      AND p.spaceId=coalesce((SELECT spaceId FROM lib_threads WHERE key=?),'personal')`).all(ENGINE, threadId, space, json(ref(ENGINE, threadId))).map(row => row.messageId),
    recover: (space, commandId) => db.prepare("SELECT threadId FROM tet_posts WHERE kind='work' AND spaceId=? AND commandId=?").get(space, commandId)?.threadId,
  };
}

// Catches a running job that the merged home can neither continue nor stop, and one that starts a second time.
test("a job on the agent can be continued, stopped and recovered in the merged home", t => {
  const { path, work, run } = pair({
    jobs: [[GRANT, command(1), "alpha", "started", "first"], [GRANT, command(2), "personal", "adopted", null], [GRANT, command(3), "kata-1", "project", "p"],
      [GRANT, command(4), "alpha", "same-parent", "m"], [GRANT, command(5), "alpha", "gone", "x"]],
    fill(add) {
      add("lib_threads", { key: json(ref(ENGINE, "started")), spaceId: "alpha", placedBy: "person" });
      add("lib_threads", { key: json(ref(ENGINE, "same-parent")), spaceId: "kata-1", placedBy: "person" });
      add("lib_removed", { key: json(ref(ENGINE, "gone")) });
      add("tet_matters", { id: "matter", spaceId: "alpha", kind: "job", status: "active", origin: "{}", checkpoint: "null",
        data: json({ work: { ref: ref(ENGINE, "started"), messageId: "first" } }) });
    },
  });
  const original = readFileSync(work), before = reach(t, path);
  assert.equal(before.write("started"), false);
  assert.deepEqual(before.stop("alpha", "started"), []);
  assert.deepEqual(run(), { imported: 4, present: 0, removed: 1, left: 0 });
  const after = reach(t, path);
  for (const [space, thread, message, id] of [["alpha", "started", "first", 1], ["personal", "adopted", null, 2], ["alpha", "project", "p", 3], ["alpha", "same-parent", "m", 4]]) {
    assert.ok(after.write(thread));
    assert.deepEqual(after.stop(space, thread), [message]);
    assert.equal(after.recover(space, command(id)), thread);
  }
  // Another Space cannot stop it, and a removed thread stays away.
  assert.deepEqual(after.stop("personal", "started"), []);
  assert.deepEqual(after.stop("kata-1", "project"), []);
  assert.equal(after.write("gone"), false);
  const db = dump(path);
  assert.deepEqual(db.lib_threads.map(row => [JSON.parse(row.key).threadId, row.spaceId]), [["started", "alpha"], ["same-parent", "alpha"], ["project", "alpha"]]);
  assert.deepEqual(readFileSync(work), original);
  assert.deepEqual(run(), { imported: 0, present: 4, removed: 1, left: 0 });
  assert.deepEqual(dump(path), db);
});

// Catches jobs of another person's Tet, of a phone or of a withdrawn grant that this home could then control.
test("jobs of other devices and withdrawn grants stay out", () => {
  const jobs = [[GRANT, command(1), "alpha", "mine", "a"], [OTHER, command(1), "alpha", "theirs", "b"]];
  const only = options => { const { path, run } = pair({ jobs, ...options }); const report = run(); return [report.imported, report.left, dump(path).tet_work.map(row => row.threadId)]; };
  assert.deepEqual(only({ agent: [[GRANT, AGENT, 0], [OTHER, AGENT, 0]] }), [1, 1, ["mine"]]);
  assert.deepEqual(only({ tet: [[GRANT, TET, 0], [OTHER, PHONE, 0]], agent: [[GRANT, AGENT, 0], [OTHER, AGENT, 0]] }), [1, 1, ["mine"]]);
  assert.deepEqual(only({ tet: [[GRANT, TET, 1]] }), [0, 2, []]);
  assert.deepEqual(only({ agent: [[GRANT, AGENT, 1]] }), [0, 2, []]);
  assert.deepEqual(only({ agent: [[GRANT, PHONE, 0]] }), [0, 2, []]);
  assert.deepEqual(only({ agent: [] }), [0, 2, []]);
  // An older pairing file of the agent also knows the grant, as withdrawn.
  const twice = pair({ jobs });
  ledger(join(twice.root, "agent", "connect.json.fleet.sqlite"), [[GRANT, AGENT, 1]]);
  assert.equal(twice.run().imported, 0);
});

test("an unproven or ambiguous takeover is refused and changes nothing", () => {
  const both = [[GRANT, command(1), "alpha", "a", "a"], [OTHER, command(2), "alpha", "b", "b"]];
  unavailable({ jobs: both, tet: [[GRANT, TET, 0], [OTHER, TET, 0]], agent: [[GRANT, AGENT, 0], [OTHER, AGENT, 0]] }, /Two live grants/);
  unavailable({}, /belongs to another device/, PHONE);
  unavailable({}, /Connect device ID/, "tet");
  unavailable({}, /into this engine first/, TET, LAPTOP);
  unavailable({ blocked: [TET] }, /was blocked/);
  unavailable({ tet: null }, /Tet's Connect ledger/);
  unavailable({ agent: null }, /agent's Connect ledger is missing/);
  unavailable({ jobs: [[GRANT, command(1), "deleted", "job", "first"]] }, /Space no longer exists/);
  unavailable({ fill: add => add("lib_threads", { key: json(ref(ENGINE, "job")), spaceId: "personal", placedBy: "person" }) },
    /moved outside the grant's Space/);
  unavailable({ fill: add => add("tet_contact", { id: 1, threadId: "job" }) }, /Tet's own conversation/);
  unavailable({ fill: add => add("tet_matters", { id: "m", kind: "job", data: json({ work: { ref: ref(ENGINE, "job"), messageId: "other" } }) }) }, /another first message/);
  for (const post of [{ commandId: command(1), threadId: "else" }, { commandId: command(9), threadId: "job" }]) {
    unavailable({ fill: add => add("tet_posts", { spaceId: "alpha", kind: "work", messageId: "first", ...post }) }, /something else/);
  }
  // The first job is fine, the second is not.
  unavailable({ jobs: [[GRANT, command(1), "alpha", "job", "first"], [GRANT, command(2), "deleted", "late", "x"]] }, /Space no longer exists/);
  const pending = pair();
  writeFileSync(pending.work + "-journal", "pending");
  assert.throws(() => pending.run(), /work\.sqlite has changes outside/);
});

test("an agent that never worked for Tet needs no ledger", () => {
  assert.deepEqual(pair({ jobs: [], tet: null, agent: null }).run(), { imported: 0, present: 0, removed: 0, left: 0 });
});
