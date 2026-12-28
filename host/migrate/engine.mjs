// SPDX-License-Identifier: MPL-2.0
import { chmodSync, constants, copyFileSync, linkSync, lstatSync, rmSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const APPLICATION_ID = 0x535a5431;
// A later migration can add a table or another stored sequence. Review the lists below before raising this.
const HEAD = { migration_id: 36, name: "ApplicationEventInputs" };

// Access granted to or by Tet's own engine. The secrets behind these rows live outside the database.
const GRANTS = ["auth_pairing_links", "auth_sessions", "peer_environment_links"];

// Triggers fill these while threads, runs, messages and turn items are inserted.
const DERIVED = [
  "orchestration_v2_projection_turn_item_counts", "orchestration_v2_projection_thread_item_counts",
  "orchestration_v2_projection_turn_item_ordinal_buckets",
  ...["orchestration_v2_message_search", "orchestration_v2_message_cjk_search"]
    .flatMap(name => [name, ...["data", "idx", "docsize", "config"].map(part => `${name}_${part}`)]),
];

// Both engines can hold the same key here. Equal rows are one fact, different ones are a conflict.
const SHARED = new Set([
  "external_workspace_owners", "guidance_sessions", "local_guidance", "pull_request_files_viewed",
  "pull_request_review_guides", "workflow_signals",
]);
// The next time of a schedule and the date an account was first seen. The agent's own value stays.
const AGENT_WINS = new Set(["issue_tracker_accounts", "workflow_triggers"]);

// Threads precede messages because the search triggers look the thread up.
const COPIED = [
  "orchestration_events", "orchestration_command_receipts", "provider_session_runtime", "projection_projects",
  "orchestration_v2_projection_threads", "orchestration_v2_projection_runs",
  "orchestration_v2_projection_run_attempts", "orchestration_v2_projection_nodes",
  "orchestration_v2_projection_provider_sessions", "orchestration_v2_projection_provider_session_bindings",
  "orchestration_v2_projection_provider_threads", "orchestration_v2_projection_provider_turns",
  "orchestration_v2_projection_runtime_requests", "orchestration_v2_projection_messages",
  "orchestration_v2_projection_plans", "orchestration_v2_projection_turn_items",
  "orchestration_v2_projection_checkpoint_scopes", "orchestration_v2_projection_checkpoints",
  "orchestration_v2_projection_context_handoffs", "orchestration_v2_projection_context_transfers",
  "orchestration_v2_projection_subagents", "orchestration_v2_turn_item_positions",
  "orchestration_v2_thread_launch_workflows", "orchestration_v2_effect_outbox", "application_event_inputs",
  "mcp_app_model_context", "projection_thread_pull_requests", "pending_settle_scripts",
  "model_routing_allocations", "model_routing_runs",
  "scheduled_tasks", "scheduled_task_webhook_deliveries", "scheduled_task_webhook_replay_keys",
  "scheduled_task_webhook_pending",
  "source_locations", "source_baselines", "source_recording_events", "source_reflog_cursors",
  "conversation_location_operations", "conversation_location_attachments", "conversation_context_snapshots",
  "conversation_context_runs",
  "workflow_runs", "workflow_steps", "workflow_waits", "workflow_mail", "workflow_marks", "workflow_store",
  "workflow_hooks", "workflow_run_references", "workflow_pool_places", "workflow_opened_run_receipts",
  "workflow_run_result_previews",
  "agent_feedback", "home_widgets", "issue_tracker_bindings", "layout_command_approvals", "task_folders",
  "tetra_personal_work", "tetra_personal_work_settlements",
  ...SHARED, ...AGENT_WINS,
];

// Effect creates these when an engine first starts with a workflow. Their ids are snowflakes.
const CLUSTER = ["cluster_migrations", "cluster_messages", "cluster_replies"];
// Process locks that Seszat kept in the database before 1.2.25. Nothing reads them now.
const LOCKS = ["cluster_locks", "cluster_runners", "cluster_runner_migrations"];
// Upgraded agents can still have private tables from before the public schema.
// The agent database is copied intact. Never discard such a table from the incoming engine.
const AGENT_HISTORY = new Set([
  "auth_connect_devices", "maintenance_work_requests", "orchestration_v2_command_receipts",
  "orchestration_v2_events", "orchestration_v2_legacy_imports", "orchestration_v2_projection_work_entities",
  "orchestration_v2_projection_work_routing_records", "private_auth_pairing_link_connect", "private_effect_outbox",
  "private_legacy_sql_migrations", "private_project_managed_forge", "private_sql_migrations", "private_thread_work_context",
  "projection_thread_messages", "projection_thread_sessions", "projection_threads", "scheduled_task_webhook_relay_deliveries",
  "tetra_messages", "tetra_replies", "tetra_work_outcomes", "tetra_work_requests",
]);
const METADATA = "orchestration_v2_projection_metadata";
const PRUNED = "event-log-pruned-through";

const quote = name => `"${name.replaceAll('"', '""')}"`;
const list = names => names.map(name => `'${name}'`).join(",");

function present(path) {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

/**
 * Merges two stopped Seszat engines into the new database `output`. The agent's engine is kept as it
 * is, and Tet's threads, projects, events, tasks and workflows are added to it. Takes absolute paths
 * to consistent offline copies and only reads them. Throws without creating `output` when a row
 * cannot be carried over unambiguously. Returns the rows imported, and those left out, per table.
 */
export function mergeEngines({ agent, tet, output }) {
  for (const [name, path] of Object.entries({ agent, tet, output })) {
    if (typeof path !== "string" || !isAbsolute(path)) throw new Error(`${name} must be an absolute path.`);
  }
  for (const source of [agent, tet]) {
    if (!statSync(source).isFile()) throw new Error(`${source} is not a file.`);
    for (const suffix of ["-wal", "-journal"]) {
      if (statSync(source + suffix, { throwIfNoEntry: false })?.size) {
        throw new Error(`${source}${suffix} holds changes outside the database. Make a consistent copy first.`);
      }
    }
  }
  const partial = `${output}.partial`;
  for (const base of [output, partial]) {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      if (present(base + suffix)) throw new Error(`${base}${suffix} already exists.`);
    }
  }
  // A byte copy keeps every rowid, which the contentless search index refers to. VACUUM INTO may not.
  copyFileSync(agent, partial, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  try {
    chmodSync(partial, 0o600);
    const db = new DatabaseSync(partial);
    let report;
    try {
      report = merge(db, tet);
    } finally {
      db.close();
    }
    // Unlike a rename, a link never replaces a file that appeared meanwhile.
    linkSync(partial, output);
    return report;
  } finally {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(partial + suffix, { force: true });
  }
}

function merge(db, tet) {
  const all = (sql, ...values) => db.prepare(sql).all(...values);
  const value = sql => Object.values(db.prepare(sql).get())[0];
  // Every result also holds the connection's last row ID. Workflow journals have 64-bit ones, which Node 26 refuses as a number.
  const write = (sql, ...values) => {
    const statement = db.prepare(sql);
    statement.setReadBigInts(true);
    return Number(statement.run(...values).changes);
  };
  // The engine turns WAL on again when it opens the database.
  db.exec("PRAGMA journal_mode = DELETE");
  db.prepare("ATTACH ? AS tet").run(`${pathToFileURL(tet)}?immutable=1`);
  db.exec("BEGIN IMMEDIATE");
  const cluster = checkSchemas(db);
  checkConflicts(db);

  // Tet's events follow the agent's, so a client of the agent replays them as new ones.
  const last = (schema, table) =>
    value(`SELECT coalesce(max(seq), 0) FROM ${schema}.sqlite_sequence WHERE name = '${table}'`);
  const events = Math.max(
    last("main", "orchestration_events"),
    value("SELECT coalesce(max(result_sequence), 0) FROM main.orchestration_command_receipts"),
    value(`SELECT coalesce(max(last_sequence), 0) FROM main.${METADATA}`),
  );
  const offsets = {
    orchestration_events: events,
    source_recording_events: last("main", "source_recording_events"),
    workflow_pool_places: last("main", "workflow_pool_places"),
  };
  const moved = (field, offset) =>
    `json_set(payload_json, '$.${field}', json_extract(payload_json, '$.${field}') + ${offset})`;
  const rewritten = {
    orchestration_events: {
      sequence: `sequence + ${events}`,
      // A repeated subagent prompt is stored once, and later events name the event that holds it.
      payload_json: `CASE WHEN event_type IN ('subagent.updated', 'turn-item.updated')
        AND json_type(payload_json, '$.promptSequence') = 'integer'
        THEN ${moved("promptSequence", events)} ELSE payload_json END`,
    },
    // Zero means that the command wrote no event.
    orchestration_command_receipts: {
      result_sequence: `CASE result_sequence WHEN 0 THEN 0 ELSE result_sequence + ${events} END`,
    },
    source_recording_events: { sequence: `sequence + ${offsets.source_recording_events}` },
    source_baselines: {
      payload_json: `CASE WHEN json_extract(payload_json, '$.eventSequence') > 0
        THEN ${moved("eventSequence", offsets.source_recording_events)} ELSE payload_json END`,
    },
    workflow_pool_places: { seq: `seq + ${offsets.workflow_pool_places}` },
  };

  const imported = {}, skipped = {};
  const count = (into, table, rows) => { if (rows) into[table] = rows; };
  for (const table of [...COPIED, ...cluster]) {
    const names = all("SELECT name FROM pragma_table_info(?, 'tet')", table).map(column => column.name);
    if (!names.length) continue;
    const columns = names.map(quote).join(",");
    const values = names.map(name => rewritten[table]?.[name] ?? quote(name)).join(",");
    const { wr: withoutRowid } = db.prepare("SELECT wr FROM pragma_table_list WHERE schema = 'tet' AND name = ?").get(table);
    const from = SHARED.has(table)
      ? `SELECT ${columns} FROM tet.${table} EXCEPT SELECT ${columns} FROM main.${table}`
      // Some reads break ties by rowid, so keep the order the rows were written in.
      : `SELECT ${values} FROM tet.${table}${withoutRowid ? "" : " ORDER BY rowid"}`;
    // Seszat replays Tet events last. A session has one current projection and a separate binding for each thread.
    const conflict = table === "orchestration_v2_projection_provider_sessions"
      ? " ON CONFLICT(provider_session_id) DO UPDATE SET thread_id=excluded.thread_id, updated_at=excluded.updated_at, payload_json=excluded.payload_json"
      : "";
    let changes;
    try {
      changes = write(`INSERT ${AGENT_WINS.has(table) ? "OR IGNORE " : ""}INTO main.${table} (${columns}) ${from}${conflict}`);
    } catch (cause) {
      throw new Error(`Cannot merge ${table}: ${cause.message}`, { cause });
    }
    count(imported, table, changes);
    count(skipped, table, value(`SELECT count(*) FROM tet.${table}`) - changes);
  }
  for (const table of GRANTS) count(skipped, table, value(`SELECT count(*) FROM tet.${table}`));

  // Never hand out a sequence again that Tet used for an event deleted since.
  for (const [table, offset] of Object.entries(offsets)) {
    const used = last("tet", table);
    if (!used) continue;
    write("DELETE FROM main.sqlite_sequence WHERE name = ?", table);
    write("INSERT INTO main.sqlite_sequence (name, seq) VALUES (?, ?)", table, offset + used);
  }
  db.exec(`UPDATE main.${METADATA} SET last_sequence = coalesce((SELECT max(sequence) FROM main.orchestration_events
    WHERE application_event_version = 2 AND aggregate_kind = 'thread'), 0) WHERE projection_name = 'thread-projections'`);
  // Below this boundary a client takes a snapshot instead of replaying a log with gaps.
  db.exec(`INSERT INTO main.${METADATA} (projection_name, schema_version, last_sequence, updated_at)
    SELECT projection_name, schema_version, last_sequence + ${events}, updated_at FROM tet.${METADATA}
    WHERE projection_name = '${PRUNED}' AND last_sequence > 0
    ON CONFLICT (projection_name) DO UPDATE SET last_sequence = excluded.last_sequence, updated_at = excluded.updated_at`);

  const orphans = all("PRAGMA main.foreign_key_check");
  if (orphans.length) throw new Error(`The merged database has broken references in ${orphans[0].table}.`);
  const damage = value("PRAGMA quick_check");
  if (damage !== "ok") throw new Error(`The merged database is damaged: ${damage}`);
  // Seszat compares this ID with its own before it uses a recorded folder.
  const locationEnvironments = all("SELECT DISTINCT environment_id AS id FROM tet.source_locations ORDER BY id")
    .map(row => row.id);
  db.exec("COMMIT");
  return { imported, skipped, locationEnvironments };
}

/** Requires the same known schema in both databases. Returns the workflow engine's tables to copy. */
function checkSchemas(db) {
  const shape = {}, history = {}, workflows = {};
  for (const schema of ["main", "tet"]) {
    const label = schema === "main" ? "agent" : "Tet";
    if (db.prepare(`PRAGMA ${schema}.application_id`).get().application_id !== APPLICATION_ID) {
      throw new Error(`The ${label} database is not a Seszat engine database.`);
    }
    const migrations = db.prepare(
      `SELECT migration_id, name FROM ${schema}.effect_sql_migrations ORDER BY migration_id`,
    ).all();
    const head = migrations.at(-1);
    if (head?.migration_id !== HEAD.migration_id || head.name !== HEAD.name) {
      throw new Error(`The ${label} database is at migration ${head?.migration_id ?? 0}, not ${HEAD.migration_id}. `
        + "Start both engines once with the supported Seszat release.");
    }
    history[schema] = JSON.stringify(migrations);
    const entries = db.prepare(`SELECT type, name, tbl_name, sql FROM ${schema}.sqlite_schema
      WHERE type IN ('table', 'trigger') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY type, name`).all();
    const known = new Set([...COPIED, ...GRANTS, ...DERIVED, ...CLUSTER, ...LOCKS, METADATA, "effect_sql_migrations"]);
    const current = entries.filter(entry => {
      if (schema !== "main") return true;
      if (entry.type === "table") return !AGENT_HISTORY.has(entry.name);
      // This old cleanup hook only runs on deletion. An insert hook could change imported data.
      return !(entry.name === "private_thread_deleted" && entry.tbl_name === "orchestration_v2_projection_threads" &&
        /^CREATE TRIGGER private_thread_deleted AFTER UPDATE OF deleted_at ON orchestration_v2_projection_threads /i.test(entry.sql.replace(/\s+/g, " ")));
    });
    const unknown = current.find(entry => entry.type === "table" && !known.has(entry.name));
    if (unknown) throw new Error(`The ${label} database has an unsupported table ${unknown.name}.`);
    const text = own => JSON.stringify(current
      .filter(entry => !LOCKS.includes(entry.name) && CLUSTER.includes(entry.name) === own)
      .map(entry => {
        // ALTER TABLE put a space before the comma introducing the owner columns.
        const sql = entry.sql.replace(/\s+/g, " ");
        return [entry.name, entry.name === "tetra_personal_work" ? sql.replace(/ +([,)])/g, "$1") : sql];
      }));
    shape[schema] = text(false);
    workflows[schema] = text(true);
  }
  if (history.main !== history.tet || shape.main !== shape.tet) {
    throw new Error("The two databases have different schemas.");
  }
  const metadata = db.prepare(`SELECT projection_name, schema_version FROM main.${METADATA}
    WHERE projection_name != 'legacy-receipts-through'
    UNION SELECT projection_name, schema_version FROM tet.${METADATA}`).all();
  const projections = metadata.filter(row => row.projection_name === "thread-projections");
  const names = ["thread-projections", "event-log-prune-mark", PRUNED];
  if (projections.length !== 1 || metadata.some(row => !names.includes(row.projection_name))) {
    throw new Error("The two databases have different projection versions.");
  }
  if (workflows.tet === "[]") return [];
  if (workflows.main === "[]") {
    const entries = db.prepare(`SELECT sql FROM tet.sqlite_schema WHERE tbl_name IN (${list(CLUSTER)})
      AND sql IS NOT NULL ORDER BY type = 'table' DESC`).all();
    for (const { sql } of entries) db.exec(sql);
    return CLUSTER;
  }
  const version = schema => JSON.stringify(
    db.prepare(`SELECT migration_id, name FROM ${schema}.cluster_migrations ORDER BY migration_id`).all());
  if (workflows.main !== workflows.tet || version("main") !== version("tet")) {
    throw new Error("The two databases have different workflow engine schemas.");
  }
  return CLUSTER.filter(table => table !== "cluster_migrations");
}

/** Conflicts that no unique key of the schema would catch. */
function checkConflicts(db) {
  // An installation can have the same application session on both engines. Never combine unrelated processes.
  const sessions = db.prepare(`SELECT t.provider_session_id AS id, t.provider_instance_id AS instance,
    a.status='stopped' AND t.status='stopped' AND a.driver=t.driver AND a.provider=t.provider
      AND a.provider_instance_id=t.provider_instance_id AND a.model IS t.model AS compatible,
    ta.payload_json->>'$.applicationAgent.agentId' AS agent, tt.payload_json->>'$.applicationAgent.agentId' AS incoming,
    ta.payload_json->>'$.applicationAgent.sessionId' AS session, tt.payload_json->>'$.applicationAgent.sessionId' AS other
    FROM tet.orchestration_v2_projection_provider_sessions t
    JOIN main.orchestration_v2_projection_provider_sessions a USING(provider_session_id)
    LEFT JOIN main.orchestration_v2_projection_threads ta ON ta.thread_id=a.thread_id
    LEFT JOIN tet.orchestration_v2_projection_threads tt ON tt.thread_id=t.thread_id`);
  for (const row of sessions.iterate()) {
    if (!row.compatible || !row.agent || row.agent !== row.incoming || !row.session || row.session !== row.other ||
        row.id !== `provider-session:app:${encodeURIComponent(row.instance)}:${row.session}`) {
      throw new Error("The engines have a conflicting provider session.");
    }
  }
  const stream = db.prepare(`SELECT aggregate_kind AS kind, stream_id AS id FROM tet.orchestration_events
    INTERSECT SELECT aggregate_kind, stream_id FROM main.orchestration_events LIMIT 1`).get();
  if (stream) throw new Error(`Both engines have events of ${stream.kind} ${stream.id}.`);
  // Seszat allows one active project per folder.
  const root = db.prepare(`SELECT rtrim(workspace_root, '/') AS path FROM tet.projection_projects WHERE deleted_at IS NULL
    INTERSECT SELECT rtrim(workspace_root, '/') FROM main.projection_projects WHERE deleted_at IS NULL LIMIT 1`).get();
  if (root) throw new Error(`Both engines have an active project in ${root.path || "/"}.`);
}
