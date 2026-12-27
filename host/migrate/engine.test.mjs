// SPDX-License-Identifier: MPL-2.0
// Runs on a reduced copy of Seszat's schema. To use the real one, point SESZAT_CHECKOUT at a
// nostreka/seszat checkout with its packages installed. The tests then run its own migrations.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { mergeEngines } from "./engine.mjs";
import { migrateBoth } from "./both.mjs";

const directory = mkdtempSync(join(tmpdir(), "engine-merge-"));
after(() => rmSync(directory, { recursive: true, force: true }));
const at = "2026-12-01T00:00:00.000Z";

const REDUCED = `
CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, created_at TEXT NOT NULL DEFAULT current_timestamp, name TEXT NOT NULL);
INSERT INTO effect_sql_migrations (migration_id, name) VALUES (1, 'InitialSchema'), (36, 'ApplicationEventInputs');
CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE,
  aggregate_kind TEXT NOT NULL, stream_id TEXT NOT NULL, stream_version INTEGER NOT NULL, event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL, application_event_version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE orchestration_command_receipts (command_id TEXT PRIMARY KEY, result_sequence INTEGER NOT NULL);
CREATE TABLE provider_session_runtime (thread_id TEXT PRIMARY KEY, resume_cursor_json TEXT);
CREATE TABLE orchestration_v2_projection_provider_sessions (provider_session_id TEXT PRIMARY KEY, thread_id TEXT, provider TEXT NOT NULL,
  status TEXT NOT NULL, model TEXT, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL, driver TEXT, provider_instance_id TEXT);
CREATE TABLE orchestration_v2_projection_provider_session_bindings (provider_session_id TEXT NOT NULL, thread_id TEXT NOT NULL, PRIMARY KEY(provider_session_id, thread_id));
CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, deleted_at TEXT);
CREATE TABLE auth_pairing_links (id TEXT PRIMARY KEY, credential TEXT NOT NULL UNIQUE);
CREATE TABLE auth_sessions (session_id TEXT PRIMARY KEY, subject TEXT NOT NULL);
CREATE TABLE peer_environment_links (environment_id TEXT PRIMARY KEY, secret_name TEXT NOT NULL);
CREATE TABLE orchestration_v2_projection_metadata (projection_name TEXT PRIMARY KEY, schema_version INTEGER NOT NULL, last_sequence INTEGER NOT NULL, updated_at TEXT NOT NULL);
INSERT INTO orchestration_v2_projection_metadata VALUES ('thread-projections', 6, 0, '${at}');
CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT, deleted_at TEXT, payload_json TEXT NOT NULL);
CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, status TEXT NOT NULL, payload_json TEXT NOT NULL);
CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, payload_json TEXT NOT NULL);
CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, role TEXT NOT NULL, streaming INTEGER NOT NULL, payload_json TEXT NOT NULL, search_text TEXT, cjk_bigrams TEXT);
CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT, ordinal INTEGER NOT NULL, payload_json TEXT NOT NULL);
CREATE TABLE orchestration_v2_projection_turn_item_counts (thread_id TEXT NOT NULL, run_key TEXT NOT NULL, item_count INTEGER NOT NULL, PRIMARY KEY (thread_id, run_key)) WITHOUT ROWID;
CREATE TRIGGER orchestration_v2_turn_item_counts_insert AFTER INSERT ON orchestration_v2_projection_turn_items BEGIN
  INSERT INTO orchestration_v2_projection_turn_item_counts VALUES (new.thread_id, COALESCE(new.run_id, ''), 1)
  ON CONFLICT (thread_id, run_key) DO UPDATE SET item_count = item_count + 1; END;
CREATE VIRTUAL TABLE orchestration_v2_message_search USING fts5(text, content = '', contentless_delete = 1, tokenize = 'trigram remove_diacritics 1');
CREATE TRIGGER orchestration_v2_message_search_insert AFTER INSERT ON orchestration_v2_projection_messages
  WHEN new.streaming = 0 AND EXISTS (SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = new.thread_id AND deleted_at IS NULL)
  BEGIN INSERT INTO orchestration_v2_message_search (rowid, text) VALUES (new.rowid, json_extract(new.payload_json, '$.text')); END;
CREATE TABLE tetra_personal_work (
    assignment_id TEXT PRIMARY KEY, body_json TEXT NOT NULL,
    issue_uid TEXT, created_at TEXT NOT NULL,
    owner_subject TEXT, owner_account TEXT
  );
CREATE TABLE scheduled_tasks (task_id TEXT PRIMARY KEY, thread_id TEXT);
CREATE TABLE source_locations (location_id TEXT PRIMARY KEY, environment_id TEXT NOT NULL, cwd TEXT NOT NULL);
CREATE TABLE source_baselines (baseline_id TEXT PRIMARY KEY, location_id TEXT NOT NULL REFERENCES source_locations(location_id), thread_id TEXT NOT NULL, payload_json TEXT NOT NULL);
CREATE TABLE source_recording_events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, location_id TEXT NOT NULL REFERENCES source_locations(location_id), payload_json TEXT NOT NULL);
CREATE TABLE workflow_pool_places (seq INTEGER PRIMARY KEY AUTOINCREMENT, pool TEXT NOT NULL, run_id TEXT NOT NULL, name TEXT NOT NULL, UNIQUE (run_id, name));
CREATE TABLE workflow_triggers (trigger_id TEXT PRIMARY KEY, next_at TEXT NOT NULL);
CREATE TABLE workflow_store (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
CREATE TABLE local_guidance (owner TEXT NOT NULL, driver TEXT NOT NULL, instance_id TEXT NOT NULL, revision TEXT NOT NULL, entries_json TEXT NOT NULL, PRIMARY KEY (owner, driver, instance_id));
`;
const CLUSTER = `
CREATE TABLE "cluster_migrations" (migration_id integer PRIMARY KEY NOT NULL, created_at datetime NOT NULL DEFAULT current_timestamp, name VARCHAR(255) NOT NULL);
INSERT INTO cluster_migrations (migration_id, name) VALUES (1, 'create_tables');
CREATE TABLE "cluster_messages" (id INTEGER PRIMARY KEY, message_id TEXT UNIQUE, shard_id TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, kind INTEGER NOT NULL, request_id INTEGER NOT NULL);
CREATE TABLE "cluster_replies" (id INTEGER PRIMARY KEY, kind INTEGER, request_id INTEGER NOT NULL, payload TEXT NOT NULL, UNIQUE (request_id, kind));
CREATE INDEX "cluster_messages_request_id_idx" ON "cluster_messages" (request_id);
`;

const checkout = process.env.SESZAT_CHECKOUT && resolve(process.env.SESZAT_CHECKOUT);
const template = join(directory, "template.sqlite");
if (checkout) {
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { createRequire } from "node:module";
    import { pathToFileURL } from "node:url";
    const [checkout, filename] = process.argv.slice(1), server = checkout + "/apps/server/";
    const effect = name => import(pathToFileURL(createRequire(server + "package.json").resolve(name)));
    const { runPromise, provide } = await effect("effect/Effect");
    const { runMigrations } = await import(pathToFileURL(server + "src/persistence/Migrations.ts"));
    const { layer } = await import(pathToFileURL(checkout + "/packages/shared/src/nodeSqliteClient.ts"));
    await runPromise(provide(runMigrations(), layer({ filename })));
  `, checkout, template], { stdio: ["ignore", "ignore", "inherit"] });
} else {
  using db = new DatabaseSync(template);
  db.exec(`PRAGMA application_id = ${0x535a5431}; ${REDUCED}`);
}

let files = 0;
/** A new engine database, changed by `fill` with an insert that completes the required columns. */
function engine(fill) {
  const file = join(directory, `${files++}.sqlite`);
  copyFileSync(template, file);
  using db = new DatabaseSync(file);
  fill((table, row) => {
    for (const column of db.prepare("SELECT * FROM pragma_table_info(?)").all(table)) {
      if (column.name in row || !column.notnull || column.dflt_value !== null) continue;
      row[column.name] = column.type === "INTEGER" ? 0 : column.name.endsWith("_json") ? "{}" : column.name.endsWith("_at") ? at : "x";
    }
    const names = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${names}) VALUES (${names.map(() => "?")})`).run(...Object.values(row));
  }, db);
  return file;
}

function thread(add, id, text) {
  const event = (version, type, payload = {}) => add("orchestration_events", {
    event_id: `${id}-event-${version}`, aggregate_kind: "thread", stream_id: id, stream_version: version,
    event_type: type, payload_json: JSON.stringify(payload), application_event_version: 2,
  });
  add("projection_projects", { project_id: `${id}-project`, workspace_root: `/home/${id}` });
  add("orchestration_v2_projection_threads", { thread_id: id, project_id: `${id}-project` });
  event(0, "thread.created");
  add("orchestration_v2_projection_runs", { run_id: `${id}-run`, thread_id: id, ordinal: 1, status: "completed" });
  add("orchestration_v2_projection_messages", {
    message_id: `${id}-message`, thread_id: id, role: "user", streaming: 0, payload_json: JSON.stringify({ text }),
  });
  add("orchestration_v2_projection_turn_items", { turn_item_id: `${id}-item`, thread_id: id, run_id: `${id}-run`, ordinal: 100 });
  return event;
}

const agentEngine = extra => engine((add, db) => {
  thread(add, "agent", "agent orchard");
  add("orchestration_command_receipts", { command_id: "agent-command", result_sequence: 1 });
  add("auth_sessions", { session_id: "agent-session", subject: "owner" });
  add("workflow_triggers", { trigger_id: "nightly", next_at: "2026-12-28" });
  // Sequence 5 was used and deleted, so it must not come back as one of Tet's.
  db.exec("UPDATE sqlite_sequence SET seq = 5 WHERE name = 'orchestration_events'");
  db.exec("UPDATE orchestration_v2_projection_metadata SET last_sequence = 1");
  extra?.(add, db);
});
const tetEngine = extra => engine((add, db) => {
  const event = thread(add, "tet", "tet lighthouse");
  event(1, "subagent.updated", { id: "s", prompt: "Look it up", promptSequence: undefined });
  event(2, "subagent.updated", { id: "s", promptSequence: 2 });
  event(3, "message.updated", { promptSequence: 2 });
  db.exec("UPDATE orchestration_v2_projection_metadata SET last_sequence = 4");
  extra?.(add, db);
});

function merge(agent, tet) {
  const output = join(directory, `${files++}.sqlite`);
  return { output, report: mergeEngines({ agent, tet, output }) };
}
function refuses(agent, tet, message) {
  const output = join(directory, `${files++}.sqlite`);
  assert.throws(() => mergeEngines({ agent, tet, output }), message);
  assert.deepEqual(readdirSync(directory).filter(name => join(directory, name).startsWith(output)), []);
}
const digest = file => createHash("sha256").update(readFileSync(file)).digest("hex");
const rows = (db, sql) => db.prepare(sql).all().map(row => ({ ...row }));

test("adds Tet's work after the agent's and leaves both sources alone", () => {
  const agent = agentEngine(), tet = tetEngine(add => {
    add("orchestration_command_receipts", { command_id: "tet-command", result_sequence: 3 });
    add("orchestration_command_receipts", { command_id: "tet-rejected", result_sequence: 0 });
    add("provider_session_runtime", { thread_id: "tet", resume_cursor_json: '{"resume":"native-1"}' });
    add("orchestration_v2_projection_provider_threads", { provider_thread_id: "tet-provider", thread_id: "tet", payload_json: '{"nativeThreadRef":{"nativeId":"native-1"}}' });
    add("scheduled_tasks", { task_id: "tet-task", thread_id: "tet" });
    add("workflow_triggers", { trigger_id: "nightly", next_at: "2026-12-29" });
    add("workflow_triggers", { trigger_id: "tet-only", next_at: "2026-12-29" });
  });
  const before = [digest(agent), digest(tet)];
  const { output, report } = merge(agent, tet);
  assert.deepEqual([digest(agent), digest(tet)], before);
  assert.equal(existsSync(`${output}.partial`), false);

  using db = new DatabaseSync(output);
  assert.deepEqual(rows(db, "SELECT sequence, event_id FROM orchestration_events ORDER BY sequence"), [
    { sequence: 1, event_id: "agent-event-0" }, { sequence: 6, event_id: "tet-event-0" },
    { sequence: 7, event_id: "tet-event-1" }, { sequence: 8, event_id: "tet-event-2" }, { sequence: 9, event_id: "tet-event-3" },
  ]);
  const prompts = rows(db, "SELECT json_extract(payload_json, '$.promptSequence') AS at FROM orchestration_events WHERE sequence > 7");
  assert.deepEqual(prompts, [{ at: 7 }, { at: 2 }], "only a subagent event names another event");
  assert.deepEqual(rows(db, "SELECT command_id AS id, result_sequence AS at FROM orchestration_command_receipts ORDER BY id"),
    [{ id: "agent-command", at: 1 }, { id: "tet-command", at: 8 }, { id: "tet-rejected", at: 0 }]);
  assert.deepEqual(rows(db, "SELECT last_sequence AS at FROM orchestration_v2_projection_metadata"), [{ at: 9 }]);
  assert.equal(rows(db, "SELECT resume_cursor_json AS cursor FROM provider_session_runtime")[0].cursor, '{"resume":"native-1"}');
  assert.equal(rows(db, "SELECT * FROM orchestration_v2_projection_provider_threads").length, 1);
  assert.deepEqual(rows(db, "SELECT trigger_id AS id, next_at AS at FROM workflow_triggers ORDER BY id"),
    [{ id: "nightly", at: "2026-12-28" }, { id: "tet-only", at: "2026-12-29" }]);
  assert.equal(report.imported.orchestration_events, 4);
  assert.deepEqual(report.skipped, { workflow_triggers: 1 });
});

test("search and item counts cover both engines and later writes", () => {
  const { output } = merge(agentEngine(), tetEngine());
  using db = new DatabaseSync(output);
  const find = word => rows(db, `SELECT m.message_id AS id FROM orchestration_v2_message_search s
    JOIN orchestration_v2_projection_messages m ON m.rowid = s.rowid WHERE s.text MATCH '${word}'`);
  assert.deepEqual(find("orchard"), [{ id: "agent-message" }]);
  assert.deepEqual(find("lighthouse"), [{ id: "tet-message" }]);
  assert.deepEqual(rows(db, "SELECT thread_id AS id, item_count AS n FROM orchestration_v2_projection_turn_item_counts ORDER BY id"),
    [{ id: "agent", n: 1 }, { id: "tet", n: 1 }]);
  if (checkout) {
    assert.deepEqual(rows(db, "SELECT thread_id AS id, item_count AS n FROM orchestration_v2_projection_thread_item_counts ORDER BY id"),
      [{ id: "agent", n: 1 }, { id: "tet", n: 1 }]);
    assert.equal(rows(db, "SELECT * FROM orchestration_v2_projection_turn_item_ordinal_buckets").length, 4);
  }
});

test("keeps the agent's access and leaves Tet's out", () => {
  const { output, report } = merge(agentEngine(), tetEngine(add => {
    add("auth_sessions", { session_id: "tet-session" });
    add("auth_pairing_links", { id: "tet-link", credential: "secret" });
    add("peer_environment_links", { environment_id: "elsewhere" });
  }));
  using db = new DatabaseSync(output);
  assert.deepEqual(rows(db, "SELECT session_id AS id FROM auth_sessions"), [{ id: "agent-session" }]);
  assert.equal(rows(db, "SELECT id FROM auth_pairing_links UNION ALL SELECT environment_id FROM peer_environment_links").length, 0);
  assert.deepEqual(report.skipped, { auth_pairing_links: 1, auth_sessions: 1, peer_environment_links: 1 });
});

test("moves recording and queue sequences and never reuses a deleted one", () => {
  const location = (add, id) => {
    add("source_locations", { location_id: id, environment_id: `${id}-environment`, cwd: `/work/${id}` });
    add("source_recording_events", { event_id: `${id}-recorded`, location_id: id });
    add("source_baselines", { baseline_id: `${id}-baseline`, location_id: id, thread_id: id, payload_json: '{"eventSequence":1}' });
    add("source_baselines", { baseline_id: `${id}-empty`, location_id: id, thread_id: id, payload_json: '{"eventSequence":0}' });
    add("workflow_pool_places", { run_id: `${id}-workflow` });
  };
  const { output, report } = merge(agentEngine(add => location(add, "agent")), tetEngine((add, db) => {
    location(add, "tet");
    db.exec("UPDATE sqlite_sequence SET seq = 40 WHERE name = 'orchestration_events'");
  }));
  using db = new DatabaseSync(output);
  assert.deepEqual(rows(db, "SELECT baseline_id AS id, json_extract(payload_json, '$.eventSequence') AS at FROM source_baselines ORDER BY id"),
    [{ id: "agent-baseline", at: 1 }, { id: "agent-empty", at: 0 }, { id: "tet-baseline", at: 2 }, { id: "tet-empty", at: 0 }]);
  assert.deepEqual(rows(db, "SELECT seq, run_id AS id FROM workflow_pool_places ORDER BY seq"),
    [{ seq: 1, id: "agent-workflow" }, { seq: 2, id: "tet-workflow" }]);
  assert.deepEqual(rows(db, "SELECT seq FROM sqlite_sequence WHERE name = 'orchestration_events'"), [{ seq: 45 }]);
  assert.deepEqual(report.locationEnvironments, ["tet-environment"]);
});

test("moves the boundary of deleted events with Tet's log", () => {
  const { output } = merge(agentEngine(), tetEngine(add => add("orchestration_v2_projection_metadata",
    { projection_name: "event-log-pruned-through", schema_version: 6, last_sequence: 3 })));
  using db = new DatabaseSync(output);
  assert.deepEqual(rows(db, "SELECT last_sequence AS at FROM orchestration_v2_projection_metadata WHERE projection_name = 'event-log-pruned-through'"), [{ at: 8 }]);
});

test("copies the workflow journal with 64-bit ids", () => {
  const journal = id => (add, db) => {
    db.exec(CLUSTER);
    db.exec(`INSERT INTO cluster_messages (id, shard_id, entity_type, entity_id, kind, request_id) VALUES (${id}, 's', 't', 'e', 0, ${id});
      INSERT INTO cluster_replies (id, kind, request_id, payload) VALUES (${id}, 0, ${id}, '{}')`);
  };
  const read = output => {
    using db = new DatabaseSync(output);
    assert.equal(rows(db, "SELECT name FROM sqlite_schema WHERE name = 'cluster_messages_request_id_idx'").length, 1);
    return rows(db, "SELECT CAST(m.id AS TEXT) AS id FROM cluster_messages m JOIN cluster_replies r USING (request_id) ORDER BY m.id").map(row => row.id);
  };
  const first = "7301234567890123457", second = "7301234567890123459";
  assert.deepEqual(read(merge(agentEngine(), tetEngine(journal(second))).output), [second]);
  assert.deepEqual(read(merge(agentEngine(journal(first)), tetEngine(journal(second))).output), [first, second]);
  refuses(agentEngine(journal(first)), tetEngine(journal(first)), /Cannot merge cluster_messages/);
  merge(agentEngine(), tetEngine((_, db) => db.exec("CREATE TABLE cluster_locks (shard_id TEXT PRIMARY KEY)")));
});

test("a stopped application session keeps both thread bindings and the last replayed state", () => {
  const sessionId = "a".repeat(64), id = `provider-session:app:assistant:${sessionId}`;
  const session = (thread, { status = "stopped", driver = "codex", agentId = "assistant" } = {}) => (add, db) => {
    const applicationAgent = { agentId, sessionId };
    db.prepare("UPDATE orchestration_v2_projection_threads SET payload_json=? WHERE thread_id=?")
      .run(JSON.stringify({ applicationAgent }), thread);
    const payload = { id, status, driver, providerInstanceId: "assistant", cwd: "/" + thread };
    add("orchestration_v2_projection_provider_sessions", { provider_session_id: id, thread_id: thread, provider: "assistant",
      provider_instance_id: "assistant", driver, status, payload_json: JSON.stringify(payload) });
    add("orchestration_v2_projection_provider_session_bindings", { provider_session_id: id, thread_id: thread });
  };
  const agent = agentEngine(session("agent"));
  const { output } = merge(agent, tetEngine(session("tet")));
  using db = new DatabaseSync(output, { readOnly: true });
  const sessions = rows(db, "SELECT thread_id, payload_json FROM orchestration_v2_projection_provider_sessions");
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].thread_id, "tet");
  assert.equal(JSON.parse(sessions[0].payload_json).cwd, "/tet");
  assert.deepEqual(rows(db, "SELECT thread_id FROM orchestration_v2_projection_provider_session_bindings ORDER BY thread_id"),
    [{ thread_id: "agent" }, { thread_id: "tet" }]);
  for (const mismatch of [{ status: "running" }, { driver: "claude" }, { agentId: "other" }]) {
    refuses(agent, tetEngine(session("tet", mismatch)), /conflicting provider session/);
  }
});

test("refuses rows that both engines hold differently", () => {
  const guidance = revision => add => add("local_guidance", { owner: "", driver: "codex", instance_id: "codex", revision });
  merge(agentEngine(guidance("same")), tetEngine(guidance("same")));
  refuses(agentEngine(guidance("one")), tetEngine(guidance("two")), /Cannot merge local_guidance/);
  const store = add => add("workflow_store", { key: "cursor" });
  refuses(agentEngine(store), tetEngine(store), /Cannot merge workflow_store/);
  refuses(agentEngine(), tetEngine(add => add("projection_projects", { project_id: "other", workspace_root: "/home/agent/" })), /active project in \/home\/agent\./);
  refuses(agentEngine(), agentEngine(), /Both engines have events of thread agent/);
});

test("the agent retains pre-upgrade tables and receipts without importing obsolete state from Tet", () => {
  const old = (_, db) => db.exec(`
    CREATE TABLE private_thread_work_context(thread_id TEXT PRIMARY KEY);
    INSERT INTO private_thread_work_context VALUES('agent');
    CREATE TRIGGER private_thread_deleted AFTER UPDATE OF deleted_at ON orchestration_v2_projection_threads
      WHEN new.deleted_at IS NOT NULL BEGIN DELETE FROM private_thread_work_context WHERE thread_id=new.thread_id; END;
    INSERT INTO orchestration_v2_projection_metadata VALUES ('legacy-receipts-through',6,2,'now');
    DROP TABLE tetra_personal_work;
    CREATE TABLE tetra_personal_work (
      assignment_id TEXT PRIMARY KEY, body_json TEXT NOT NULL,
      issue_uid TEXT, created_at TEXT NOT NULL
    );
    ALTER TABLE tetra_personal_work ADD COLUMN owner_subject TEXT;
    ALTER TABLE tetra_personal_work ADD COLUMN owner_account TEXT;`);
  const { output } = merge(agentEngine(old), tetEngine(add => add("tetra_personal_work", { assignment_id: "job", owner_subject: "owner" })));
  using db = new DatabaseSync(output);
  assert.equal(db.prepare("SELECT thread_id FROM private_thread_work_context").get().thread_id, "agent");
  assert.equal(db.prepare("SELECT owner_subject FROM tetra_personal_work WHERE assignment_id='job'").get().owner_subject, "owner");
  assert.equal(db.prepare("SELECT last_sequence FROM orchestration_v2_projection_metadata WHERE projection_name='legacy-receipts-through'").get().last_sequence, 2);
  refuses(agentEngine(), tetEngine(old), /unsupported table private_thread_work_context/);
  refuses(agentEngine((_, db) => db.exec("CREATE TABLE invented(id TEXT)")), tetEngine(), /unsupported table invented/);
  refuses(agentEngine((_, db) => db.exec("CREATE TRIGGER private_thread_deleted AFTER INSERT ON orchestration_v2_projection_threads BEGIN SELECT 1; END")),
    tetEngine(), /different schemas/);
});

test("refuses unknown schemas, other files and changes left in a WAL", () => {
  const agent = agentEngine(), tet = tetEngine();
  refuses(agent, tetEngine((_, db) => db.exec("CREATE TABLE invented (id TEXT)")), /unsupported table invented/);
  refuses(agent, tetEngine((_, db) => db.exec("ALTER TABLE scheduled_tasks ADD COLUMN invented TEXT")), /different schemas/);
  refuses(agent, tetEngine((_, db) => db.exec("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (37, 'Later')")), /at migration 37, not 36/);
  refuses(agent, tetEngine((_, db) => db.exec("PRAGMA application_id = 1")), /not a Seszat engine database/);
  refuses(agent, tetEngine((_, db) => db.exec("UPDATE orchestration_v2_projection_metadata SET schema_version = 5")), /projection versions/);
  const torn = tetEngine();
  writeFileSync(`${torn}-wal`, "changes");
  refuses(agent, torn, /-wal holds changes/);
  refuses(agent, "tet.sqlite", /absolute path/);

  const output = join(directory, "taken.sqlite");
  for (const taken of [output, `${output}-wal`, `${output}.partial`]) {
    writeFileSync(taken, "mine");
    assert.throws(() => mergeEngines({ agent, tet, output }), /already exists/);
    assert.equal(readFileSync(taken, "utf8"), "mine");
    rmSync(taken);
  }
});

function pairOfHomes(t) {
  const root = mkdtempSync(join(directory, "homes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agent = join(root, "agent"), operator = join(root, "operator"), tet = join(root, "tet");
  const work = join(agent, "userdata"), personal = join(tet, "userdata");
  const a = join(operator, "userdata/secrets"), b = join(personal, "secrets/tet");
  for (const dir of [a, join(b, "tasks"), join(work, "attachments"), join(personal, "attachments")]) {
    mkdirSync(dir, { recursive: true });
  }
  mkdirSync(join(work, "secrets"));
  writeFileSync(join(work, "secrets/server-signing-key.bin"), Buffer.alloc(32, 1));
  const save = (path, data) => writeFileSync(path, JSON.stringify(data));
  const grant = { managerId: "m".repeat(43), accountId: "a".repeat(43),
    credentials: { origin: "https://example.org", pinnedOrigin: "https://example.org", instance: "test", salt: "test" } };
  save(join(a, "seszat.json"), { ...grant, credentials: { ...grant.credentials, publicKey: "worker" }, home: agent, hostOnly: true, environmentId: "work" });
  save(join(b, "connect.json"), { ...grant, credentials: { ...grant.credentials, publicKey: "contact" }, environmentId: "old", owner: "local:old", hostOnly: false });
  for (const [file, key] of [[join(a, "seszat.json"), "worker"], [join(b, "connect.json"), "contact"]]) {
    using history = new DatabaseSync(file + ".fleet.sqlite");
    history.exec("CREATE TABLE routes(id PRIMARY KEY,operator,retired); CREATE TABLE blocked(id PRIMARY KEY)");
    const device = createHash("sha256").update(key).digest("base64url");
    history.prepare("INSERT INTO routes VALUES('grant',?,0),('withdrawn',?,1)").run(device, device);
    if (key === "contact") history.exec(`CREATE TABLE contact_scope(operator PRIMARY KEY,managed);
      INSERT INTO contact_scope SELECT operator,0 FROM routes WHERE id='grant'`);
  }
  using sessions = new DatabaseSync(join(a, "seszat.json.lock"));
  sessions.exec("CREATE TABLE sessions(tag PRIMARY KEY, route UNIQUE); INSERT INTO sessions VALUES('issued','grant')");
  using jobs = new DatabaseSync(join(a, "work.sqlite"));
  jobs.exec(`CREATE TABLE jobs(grantId,commandId,space,threadId,messageId);
    INSERT INTO jobs VALUES('grant','one','personal','worker','first'),('withdrawn','two','personal','other',null)`);
  save(join(b, "config.json"), { owner: "local:old", homeEnvironmentId: "old", tetOnly: true,
    devices: ["fixture"], hosts: [{ environmentId: "old" }], sessionId: "private", socket: "/unused" });
  for (const [data, id, make] of [[work, "work", agentEngine], [personal, "old", tetEngine]]) {
    writeFileSync(join(data, "environment-id"), id);
    writeFileSync(join(data, "attachments", id), id);
    copyFileSync(make(), join(data, "state.sqlite"));
  }
  save(join(work, "settings.json"), { theme: "dark" });
  save(join(personal, "settings.json"), { providerInstances: { personal: { applicationOnly: true } } });
  using db = new DatabaseSync(join(b, "tet.sqlite"));
  db.exec(`CREATE TABLE tet_owner(id INTEGER PRIMARY KEY, owner, home); INSERT INTO tet_owner VALUES(1,'local:old','old');
    CREATE TABLE tet_devices(tag TEXT PRIMARY KEY,digest BLOB); INSERT INTO tet_devices VALUES('retired',NULL);
    CREATE TABLE tet_contact(id INTEGER PRIMARY KEY,threadId); INSERT INTO tet_contact VALUES(1,'tet');
    CREATE TABLE lib_removed(key PRIMARY KEY); CREATE TABLE lib_spaces(id PRIMARY KEY,parentId);
    CREATE TABLE lib_threads(key PRIMARY KEY,spaceId,placedBy);
    INSERT INTO lib_spaces VALUES('personal',NULL); CREATE TABLE tet_matters(kind,data);
    CREATE TABLE tet_posts(commandId PRIMARY KEY,spaceId,kind,threadId,messageId,delivered);
    CREATE TABLE tet_work(environmentId,threadId,runId,PRIMARY KEY(environmentId,threadId));`);
  using ledger = new DatabaseSync(join(b, "tasks/tasks.db"));
  ledger.exec("CREATE TABLE fixture(id INTEGER PRIMARY KEY); INSERT INTO fixture VALUES(1)");
  return { agent, tet, operator, output: join(root, "combined") };
}

test("the sole OIDC owner keeps the individual pairing and a retired person's closed history stays separate", t => {
  const homes = pairOfHomes(t);
  const source = join(homes.agent, "userdata"), data = join(homes.output, "userdata");
  const oidc = join(source, "oidc.json"), file = join(homes.operator, "userdata/secrets/seszat.json");
  const binding = JSON.parse(readFileSync(file));
  const person = { accountId: binding.accountId, subject: "owner", prefix: "test:" };
  const settings = { ownerSubjects: ["owner"], sessionSubjectPrefix: "test:" };
  const save = (path, value) => writeFileSync(path, JSON.stringify(value));
  save(oidc, settings);
  assert.throws(() => migrateBoth(homes), /individually paired/);
  save(file, { ...binding, person });
  for (const change of [{ ownerSubjects: ["other"] }, { ownerSubjects: ["owner", "other"] },
    { environmentOwnerSubject: "other" }, { sessionSubjectPrefix: "another:" }]) {
    save(oidc, { ...settings, ...change });
    assert.throws(() => migrateBoth(homes), /only OIDC owner/);
  }
  save(oidc, settings);
  function setThread(fields) {
    using db = new DatabaseSync(join(source, "state.sqlite"));
    db.prepare("UPDATE orchestration_v2_projection_threads SET payload_json=? WHERE thread_id='agent'").run(JSON.stringify(fields));
  }
  setThread({ ownerSubject: "former" });
  assert.throws(() => migrateBoth(homes), /separate owner/);
  assert.ok(!existsSync(homes.output));
  setThread({ ownerSubject: "former", settledAt: at });
  migrateBoth(homes);
  assert.equal(digest(join(data, "oidc.json")), digest(oidc));
  assert.deepEqual(JSON.parse(readFileSync(join(data, "secrets/seszat.json"))).person, person);
  assert.equal(JSON.parse(readFileSync(join(data, "secrets/tet/config.json"))).mergedOwnerSubject, "owner");
  using db = new DatabaseSync(join(data, "state.sqlite"));
  const rows = db.prepare("SELECT thread_id, payload_json->>'$.ownerSubject' AS owner FROM orchestration_v2_projection_threads ORDER BY thread_id").all();
  assert.deepEqual(rows.map(row => [row.thread_id, row.owner]), [["agent", "former"], ["tet", null]]);
});

test("local owner conversion drops issuer settings but preserves the operator and the agent's sessions", t => {
  const homes = pairOfHomes(t);
  const source = join(homes.agent, "userdata"), data = join(homes.output, "userdata");
  const oidc = join(source, "oidc.json"), file = join(homes.operator, "userdata/secrets/seszat.json");
  const binding = JSON.parse(readFileSync(file));
  const person = { accountId: binding.accountId, subject: "owner", prefix: "previous:" };
  const profile = { ownerSubjects: ["owner"], sessionSubjectPrefix: person.prefix,
    ownerNames: { owner: "Alex" }, ownerProfiles: { owner: "alex" } };
  const settings = { ...profile, issuer: "https://id.example", clientIds: ["test"], audience: "test" };
  const convert = () => migrateBoth({ ...homes, localOwner: true });
  assert.throws(convert, /individually paired/);
  writeFileSync(file, JSON.stringify({ ...binding, person }));
  for (const change of [{ ownerSubjects: ["other"] }, { ownerSubjects: ["owner", "former"] },
    { ownerUsers: { owner: "other" } }, { ownerProfiles: { former: "other" } }]) {
    writeFileSync(oidc, JSON.stringify({ ...settings, ...change }));
    assert.throws(convert, /only OIDC owner|Linux user mapping/);
    assert.ok(!existsSync(homes.output));
  }
  writeFileSync(oidc, JSON.stringify(settings));
  copyFileSync(oidc, join(source, "nostreka-account.json"));
  const original = digest(oidc);
  {
    using db = new DatabaseSync(join(homes.tet, "userdata/secrets/tet/connect.json.fleet.sqlite"));
    db.exec("UPDATE contact_scope SET managed=1");
  }
  assert.throws(convert, /agent-management-only/);
  execFileSync(process.execPath, [new URL("./both.mjs", import.meta.url).pathname, "--agent", homes.agent,
    "--tet", homes.tet, "--operator", homes.operator, "--output", homes.output, "--local-owner", "--agent-management-only"]);
  assert.equal(digest(oidc), original);
  assert.equal(digest(join(source, "nostreka-account.json")), original);
  for (const name of ["oidc.json", "nostreka-account.json"]) assert.ok(!existsSync(join(data, name)));
  assert.deepEqual(JSON.parse(readFileSync(join(data, "local-owner.json"))), { environmentId: "work", ...profile });
  assert.deepEqual(JSON.parse(readFileSync(join(data, "secrets/seszat.json"))).person, person);
  assert.equal(JSON.parse(readFileSync(join(data, "secrets/tet/config.json"))).mergedOwnerSubject, "owner");
  using before = new DatabaseSync(join(source, "state.sqlite"), { readOnly: true });
  using after = new DatabaseSync(join(data, "state.sqlite"), { readOnly: true });
  assert.deepEqual(rows(after, "SELECT * FROM auth_sessions"), rows(before, "SELECT * FROM auth_sessions"));
});

test("the inactive operator installation cannot supply or replace the engine signing key", t => {
  const homes = pairOfHomes(t);
  const key = "userdata/secrets/server-signing-key.bin";
  writeFileSync(join(homes.operator, key), Buffer.alloc(32, 2));
  const agentKey = join(homes.agent, key);
  rmSync(agentKey);
  assert.throws(() => migrateBoth(homes), /original agent session signing key/);
  assert.ok(!existsSync(homes.output));
  writeFileSync(agentKey, Buffer.alloc(32, 1));
  migrateBoth(homes);
  assert.equal(digest(join(homes.output, key)), digest(agentKey));
});

test("offline merge preserves independent grants, the Work ledger and both histories", t => {
  const homes = pairOfHomes(t);
  const data = join(homes.output, "userdata"), folder = join(data, "secrets/tet");
  const original = join(homes.tet, "userdata/secrets/tet"), before = digest(join(original, "tet.sqlite"));
  const result = migrateBoth(homes);
  assert.deepEqual(result.jobs, { imported: 1, removed: 0, present: 0, left: 1 });
  assert.equal(digest(join(homes.operator, "userdata/secrets/seszat.json.lock")), digest(join(data, "secrets/seszat.json.lock")));
  const read = path => JSON.parse(readFileSync(path, "utf8"));
  assert.equal(digest(join(original, "tet.sqlite")), before);
  assert.equal(digest(join(original, "tasks/tasks.db")), digest(join(folder, "tasks/tasks.db")));
  assert.equal(digest(join(original, "connect.json")), digest(join(folder, "connect.json")));
  assert.equal(read(join(data, "secrets/seszat.json")).home, homes.output);
  assert.equal(read(join(data, "secrets/seszat.json")).hostOnly, true);
  const config = read(join(folder, "config.json"));
  assert.equal(config.homeEnvironmentId, "old");
  assert.equal(config.mergedEngineId, "work");
  assert.equal(config.tetOnly, false);
  assert.equal(config.sessionId, undefined);
  assert.equal(config.hosts, undefined);
  assert.deepEqual(read(join(data, "settings.json")), { theme: "dark", providerInstances: { personal: { applicationOnly: true } } });
  assert.deepEqual(readdirSync(join(data, "attachments")).sort(), ["old", "work"]);
  using db = new DatabaseSync(join(folder, "tet.sqlite"));
  assert.equal(db.prepare("SELECT digest FROM tet_devices").get().digest, null);
  assert.equal(db.prepare("SELECT threadId FROM tet_contact").get().threadId, "tet");
  using combined = new DatabaseSync(join(data, "state.sqlite"));
  assert.equal(combined.prepare("SELECT count(*) n FROM orchestration_v2_projection_threads").get().n, 2);
  assert.throws(() => migrateBoth(homes), /new output/);
});

test("a native agent keeps its revocations, peer history and shared preferences under the new paths", t => {
  const homes = pairOfHomes(t);
  const src = join(homes.operator, "userdata/secrets"), data = join(homes.output, "userdata");
  const old = join(src, "seszat.json"), current = join(src, "connect.json");
  const binding = JSON.parse(readFileSync(old));
  delete binding.home;
  writeFileSync(current, JSON.stringify(binding));
  rmSync(old);
  rmSync(old + ".lock");
  renameSync(old + ".fleet.sqlite", current + ".fleet.sqlite");
  {
    using peers = new DatabaseSync(current + ".peers.sqlite");
    peers.exec("CREATE TABLE fixture(id INTEGER PRIMARY KEY)");
  }
  writeFileSync(join(src, "settings-sync-token-example"), "fixture");
  writeFileSync(join(homes.agent, "userdata/settings-sync.json"), JSON.stringify({ tokenFile: "/old/settings-sync-token-example" }));
  const result = migrateBoth({ ...homes, home: "/new" });
  assert.equal(result.jobs.imported, 1);
  for (const suffix of [".fleet.sqlite", ".peers.sqlite"]) {
    assert.equal(digest(join(data, "secrets/seszat.json" + suffix)), digest(current + suffix));
  }
  assert.equal(JSON.parse(readFileSync(join(data, "settings-sync.json"))).tokenFile, "/new/userdata/secrets/settings-sync-token-example");
});

test("host preference sync keeps the agent's pending edits and refuses a second queue", t => {
  const homes = pairOfHomes(t);
  for (const [file, value] of [
    ["settings-sync-host.json", { id: "agent", use: "local" }],
    ["settings-sync-host-state.json", { connectionId: "agent", sequence: 3, pending: { theme: "dark" } }],
  ]) {
    writeFileSync(join(homes.agent, "userdata", file), JSON.stringify(value));
    const conflict = join(homes.tet, "userdata", file);
    writeFileSync(conflict, JSON.stringify(value));
    assert.throws(() => migrateBoth(homes), /shared preferences/);
    rmSync(conflict);
  }
  migrateBoth(homes);
  for (const file of ["settings-sync-host.json", "settings-sync-host-state.json"]) {
    assert.equal(digest(join(homes.output, "userdata", file)), digest(join(homes.agent, "userdata", file)));
  }
});

test("an interrupted output stays untouched and a fresh attempt rejects missing revocations or linked files", t => {
  const homes = pairOfHomes(t);
  const partial = join(homes.output, "userdata.partial");
  mkdirSync(partial, { recursive: true });
  writeFileSync(join(partial, "fixture"), "previous");
  assert.throws(() => migrateBoth(homes), /new output/);
  const fresh = { ...homes, output: homes.output + "-retry" };
  const ledger = join(homes.operator, "userdata/secrets/seszat.json.fleet.sqlite");
  renameSync(ledger, ledger + ".saved");
  assert.throws(() => migrateBoth(fresh), /regular file/);
  renameSync(ledger + ".saved", ledger);
  const link = join(homes.tet, "userdata/attachments/linked");
  symlinkSync(ledger, link);
  assert.throws(() => migrateBoth(fresh), /regular file/);
  assert.ok(!existsSync(fresh.output));
  rmSync(link);
  migrateBoth(fresh);
  assert.ok(existsSync(join(fresh.output, "userdata/state.sqlite")));
  assert.equal(readFileSync(join(partial, "fixture"), "utf8"), "previous");
});

test("the move requires a confirmed pairing and explicit consent to retire dedicated management", t => {
  const homes = pairOfHomes(t);
  const path = join(homes.tet, "userdata/secrets/tet/connect.json.fleet.sqlite");
  const update = sql => { using db = new DatabaseSync(path); db.exec(sql); };
  update("UPDATE contact_scope SET managed=1");
  assert.throws(() => migrateBoth(homes), /manage the dedicated Tet engine/);
  assert.ok(!existsSync(homes.output));
  const confirmed = { ...homes, agentManagementOnly: true, output: homes.output + "-confirmed" };
  migrateBoth(confirmed);
  assert.equal(JSON.parse(readFileSync(join(confirmed.output, "userdata/secrets/tet/config.json"))).mergedEngineId, "work");
  update("UPDATE contact_scope SET operator='another-device', managed=0");
  assert.throws(() => migrateBoth({ ...homes, agentManagementOnly: true }), /Refresh the dedicated Tet pairing/);
  assert.throws(() => migrateBoth(homes), /Refresh the dedicated Tet pairing/);
  update("DROP TABLE contact_scope");
  assert.throws(() => migrateBoth(homes), /Refresh the dedicated Tet pairing/);
  assert.ok(!existsSync(homes.output));
});

test("refuses cross-account pairing and can retry a partial export after a file collision", t => {
  const homes = pairOfHomes(t);
  const file = join(homes.operator, "userdata/secrets/seszat.json");
  const original = readFileSync(file);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(original), accountId: "b".repeat(43) }));
  assert.throws(() => migrateBoth(homes), /same owner/);
  assert.ok(!existsSync(homes.output));
  writeFileSync(file, original);
  const clash = join(homes.tet, "userdata/attachments/work");
  writeFileSync(clash, "different");
  assert.throws(() => migrateBoth(homes), /different files/);
  assert.ok(!existsSync(homes.output));
  rmSync(clash);
  migrateBoth(homes);
});
