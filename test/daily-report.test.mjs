// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createDailyReport } from "../tet/daily-report.mjs";

const at = time => Date.parse("2026-03-" + time + ":00Z");
const closed = { issue_uid: "done", type: "issue.closed", actor: "seszat", created_at: "2026-03-28T15:00:00Z",
  payload: { reason: "done", message: "Rollback after changing access. Phone not checked." } };
function setup(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const spaces = [{ id: "personal", seesOthers: true }];
  for (const id of ["one", "two", "hidden", "off", "archived"]) {
    spaces.push({ id, name: id, visibleToOthers: id !== "hidden", archived: id === "archived" },
      { id: id + "-project", parentId: id, kataProject: id, visibleToOthers: true });
  }
  const state = { time: at("29T06:00"), spaces, reads: [], prompts: [], sent: [], events: [closed],
    settings: { items: { report: "daily" }, spaces: {}, levels: { balanced: { report: "off" }, high: { report: "daily" } } },
    quietHours: { timeZone: "Europe/Warsaw", start: "22:00", end: "08:00" } };
  state.open = () => createDailyReport(db, {
    now: () => state.time, enabled: () => !state.disabled, spaces: () => spaces, settings: () => state.settings,
    care: row => ({ mode: row.id === "off" ? "off" : "work" }), quietHours: state.quietHours,
    async events(rows) {
      state.reads.push(rows.map(row => row.kataProject));
      return { events: new Map(rows.map(row => [row.id, state.events])), partial: state.partial };
    },
    async write(prompt) {
      state.prompts.push(prompt);
      state.duringWrite?.();
      return { output: { text: state.text ?? "The change was rolled back." } };
    },
    async deliver(id, text, signal, current) {
      assert.ok(current());
      state.sent.push({ id, text });
      if (state.lost) throw Error("acknowledgement lost");
    },
  });
  return state;
}

test("one message across visible projects at local eight on the DST boundary, also after restart", async t => {
  const s = setup(t), report = s.open();
  s.time = at("29T05:59");
  await report.check();
  assert.deepEqual(s.reads, []);
  s.time = at("29T06:00");
  await Promise.all([report.check(), report.check()]);
  await report.close();
  await s.open().check();
  assert.deepEqual(s.reads, [["one", "two"]]);
  assert.match(s.prompts[0], /Rollback after changing access/);
  assert.equal(s.sent.length, 1);
  s.time = at("30T06:00");
  await s.open().check();
  assert.equal(s.reads.length, 2);
  assert.equal(s.prompts.length, 1);
});

test("global choice, Space exceptions, background work and a late quiet end", async t => {
  const s = setup(t), report = s.open();
  s.settings.items.report = "off";
  await report.check();
  s.settings.spaces.one = "high";
  s.disabled = true;
  await report.check();
  s.disabled = false;
  s.quietHours.end = "12:30";
  s.time = at("29T10:29");
  await report.check();
  assert.deepEqual(s.reads, []);
  s.time = at("29T10:30");
  await report.check();
  assert.deepEqual(s.reads, [["one"]]);
});

test("no partial report or stale disclosure when access changes during writing", async t => {
  const s = setup(t), report = s.open();
  s.partial = true;
  await report.check();
  assert.equal(s.prompts.length, 0);
  s.partial = false;
  s.duringWrite = () => { s.spaces.find(row => row.id === "two").visibleToOthers = false; };
  await report.check();
  assert.equal(s.sent.length, 0);
  await report.check();
  assert.deepEqual(s.reads.at(-1), ["one"]);
  assert.doesNotMatch(s.prompts.at(-1), /"two"/);
  assert.equal(s.sent.length, 1);
});

test("model outage keeps the interval and a lost acknowledgement retries the same event without writing again", async t => {
  const s = setup(t);
  s.duringWrite = () => { throw Error("offline"); };
  await assert.rejects(s.open().check(), /offline/);
  s.duringWrite = undefined;
  s.time = at("30T06:00");
  s.lost = true;
  await assert.rejects(s.open().check(), /lost/);
  s.lost = false;
  await s.open().check();
  assert.equal(s.prompts.length, 2);
  assert.equal(s.sent.length, 2);
  assert.deepEqual(s.sent[0], s.sent[1]);
});

test("a standing question alone stays quiet, new decisions arrive without thread data or deleted tasks", async t => {
  const s = setup(t), report = s.open();
  const question = { ...closed, issue_uid: "question", type: "issue.metadata_updated",
    payload: { diff: { "nostreka.now": { to: { state: "decide", text: "Choose an option", next: "A or B?" } },
      "seszat.threads": { to: ["private-thread"] } } } };
  s.events = [{ ...question, created_at: "2026-03-25T05:00:00Z" }, closed, { ...closed, type: "issue.soft_deleted" }];
  await report.check();
  assert.deepEqual(s.prompts, []);
  s.time = at("30T06:00");
  s.events.push({ ...question, issue_uid: "second", created_at: "2026-03-29T08:30:00Z" });
  s.text = "too long".repeat(200);
  await report.check();
  assert.equal(s.sent.length, 0);
  s.text = "A or B?";
  await report.check();
  assert.match(s.prompts.at(-1), /A or B/);
  assert.doesNotMatch(s.prompts.at(-1), /Rollback after|private-thread/);
  assert.equal(s.sent.length, 1);
});

test("a busy day fits the tool-free prompt and keeps outcomes ahead of routine updates", async t => {
  const s = setup(t);
  s.events = Array.from({ length: 200 }, (_, i) => ({ ...closed, issue_uid: String(i), type: "issue.metadata_updated",
    payload: { diff: { "nostreka.now": { to: { state: "working", text: "a".repeat(2000) } } } } }));
  s.events.push(closed);
  await s.open().check();
  assert.ok(s.prompts[0].length <= 128000);
  assert.match(s.prompts[0], /Rollback after changing access/);
  assert.match(s.prompts[0], /omitted/);
});
