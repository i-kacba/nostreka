// SPDX-License-Identifier: MPL-2.0
// Provider, model, keybinding and worktree preferences that the person's computers share. Each Seszat keeps
// its own copy and a queue of edits, and works from them while this home is away.
import { randomUUID } from "node:crypto";
import { decodeUnknownSync } from "effect/Schema";
import { SharedPreferenceWrite } from "@seszat/contracts";
import { fail } from "../shared/seszat.mjs";

const decode = decodeUnknownSync(SharedPreferenceWrite);
const portable = /^(server\.|providers\.|keybindings\.rules$)/;
const count = value => Number.isSafeInteger(value) && value >= 0;

export function createSeszatPreferences(db, now = Date.now) {
  db.exec(`CREATE TABLE IF NOT EXISTS tet_seszat_record (id INTEGER PRIMARY KEY CHECK(id=1), record TEXT NOT NULL, revision INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS tet_seszat_preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL,
      revision INTEGER NOT NULL, at INTEGER NOT NULL, writer TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS tet_seszat_writers (writer TEXT PRIMARY KEY, sequence INTEGER NOT NULL)`);
  const sql = db.createTagStore();
  sql.run`INSERT OR IGNORE INTO tet_seszat_record VALUES (1,${randomUUID()},0)`;
  const head = () => sql.get`SELECT record, revision FROM tet_seszat_record`;

  function save(input) {
    let write;
    try { write = decode(input); } catch { fail(400, "Invalid preferences."); }
    // The schema drops keys it does not know. Refuse them, so an edit is saved whole or not at all.
    const { writerId, sequence, changes } = write, { at, seen } = input;
    if (!count(at) || !count(seen) || !Object.keys(input.changes).every(key => portable.test(key))) fail(400, "Invalid preferences.");
    db.exec("BEGIN IMMEDIATE");
    try {
      // A computer that lost the answer sends the same edit again. Save it once.
      if (sequence > (sql.get`SELECT sequence FROM tet_seszat_writers WHERE writer=${writerId}`?.sequence ?? 0)) {
        const revision = head().revision + 1, made = Math.min(at, now());
        let changed = false;
        for (const [key, value] of Object.entries(changes)) {
          const saved = sql.get`SELECT value, revision, at, writer FROM tet_seszat_preferences WHERE key=${key}`;
          // The writer had not seen the saved value. The later edit stays, whichever arrived first.
          if (saved && saved.writer !== writerId && seen < saved.revision && made < saved.at) continue;
          const text = JSON.stringify(value);
          if (saved?.value === text) continue;
          sql.run`INSERT OR REPLACE INTO tet_seszat_preferences VALUES (${key},${text},${revision},${made},${writerId})`;
          changed = true;
        }
        if (changed) sql.run`UPDATE tet_seszat_record SET revision=${revision}`;
        sql.run`INSERT OR REPLACE INTO tet_seszat_writers VALUES (${writerId},${sequence})`;
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return sequence;
  }

  // Null when nothing changed after the given revision.
  return function preferences({ record, after, write }) {
    const current = head();
    if (record !== undefined && record !== current.record) fail(409, "These preferences belong to another home.");
    const acknowledgedSequence = write === undefined ? undefined : save(write);
    const { revision } = head();
    if (write === undefined && record !== undefined && after === revision) return null;
    const rows = sql.all`SELECT key, value FROM tet_seszat_preferences ORDER BY key`;
    return { record: current.record, revision, values: Object.fromEntries(rows.map(row => [row.key, JSON.parse(row.value)])),
      ...(acknowledgedSequence !== undefined && { acknowledgedSequence }) };
  };
}
