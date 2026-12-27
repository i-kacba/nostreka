// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { deliveryData, merged, plannedStarts } from "../client/view/space-delivery-data.js";

const at = "2026-03-28T19:00:00Z", releasedAt = "2026-03-28T20:00:00Z";
const pull = (id, fields = {}) => ({ url: "https://github.com/org/repo/pull/" + id, state: "queued", at, ...fields });
const task = (project, pulls) => ({ project, ref: "abcd", title: project, delivery: { pulls } });

test("one PR links to each task without carrying a review over to its new head", () => {
  const first = pull(1, { head: "old", review: "ok", reviewedAt: releasedAt });
  const next = pull(1, { head: "new", at: "2026-03-28T19:30:00Z" });
  const data = deliveryData([task("one", [next]), task("two", [{ ...first, url: first.url + "/#comment" }])]);
  assert.equal(data.pulls.length, 1);
  assert.equal(data.pulls[0].head, "new");
  assert.equal(data.pulls[0].review, undefined);
  assert.deepEqual(data.pulls[0].tasks.map(t => t.project), ["one", "two"]);
});

test("a confirmed release wins over an equally dated handover regardless of task order", () => {
  const tasks = [task("one", [pull(1)]), task("two", [pull(1, { state: "done", releasedAt: at })])];
  for (const rows of [tasks, tasks.toReversed()]) assert.equal(deliveryData(rows).releases[0].tasks.size, 2);
});

test("merged is distinct from released, even for done and stopped handovers", () => {
  const data = deliveryData([task("one", [pull(1, { state: "done" }), pull(2, { state: "merged" }),
    pull(3, { state: "stopped", mergedAt: at }), pull(4, { state: "cancelled" })])]);
  assert.equal(data.pulls.filter(merged).length, 3);
  assert.deepEqual(data.releases, []);
});

test("a release groups by product and tag across separate confirmations, counting each task once", () => {
  const released = { state: "done", version: "v1", releasedAt, places: ["browser", "web"] };
  const shared = pull(2, { ...released, places: ["web", "browser"] });
  const data = deliveryData([task("one", [pull(1, released), shared]), task("two", [shared,
    pull(3, { ...released, version: "v2" }), pull(4, { ...released, places: ["phone"] }),
    pull(5, { ...released, releasedAt: "2026-03-28T21:00:00Z" })])]);
  assert.equal(data.releases.length, 2);
  const group = data.releases[0];
  assert.equal(group.releasedAt, "2026-03-28T21:00:00Z");
  assert.equal(group.pulls.length, 4);
  assert.deepEqual(group.places, ["browser", "phone", "web"]);
  assert.equal(group.tasks.size, 2);
});

test("a phone release does not hide another project's trains or get an invented start time", () => {
  const phone = task("mobile", [pull(1, { at: releasedAt })]), web = task("web", [pull(2)]);
  phone.delivery.schedule = { zone: "Europe/Warsaw", phone: true };
  web.delivery.schedule = { zone: "Europe/Warsaw", everyHours: 3, nightlyHour: 4 };
  assert.deepEqual(plannedStarts(phone.delivery.schedule, Date.now()), []);
  for (const tasks of [[phone, web], [web, phone]]) assert.deepEqual(deliveryData(tasks).schedule,
    { ...web.delivery.schedule, phone: true });
});

test("the train uses the scheduler's wall clock across both Warsaw DST transitions", () => {
  const schedule = { zone: "Europe/Warsaw", everyHours: 3, nightlyHour: 4 };
  const firstTwo = now => plannedStarts(schedule, Date.parse(now)).slice(0, 2).map(s => [s.kind, new Date(s.at).toISOString()]);
  assert.deepEqual(firstTwo("2026-03-28T23:00:00Z"), [
    ["train", "2026-03-29T01:00:00.000Z"], ["nightly", "2026-03-29T02:00:00.000Z"],
  ]);
  assert.deepEqual(firstTwo("2026-10-24T22:00:00Z"), [
    ["train", "2026-10-25T02:00:00.000Z"], ["nightly", "2026-10-25T03:00:00.000Z"],
  ]);
  assert.deepEqual(plannedStarts(undefined, Date.now()), []);
});

test("a non-hour UTC offset and a simultaneous nightly slot keep their real instants", () => {
  const slots = plannedStarts({ zone: "Asia/Kathmandu", everyHours: 6, nightlyHour: 0 }, Date.parse("2026-03-28T18:14:59Z"));
  assert.deepEqual(slots.slice(0, 2), ["train", "nightly"].map(kind => ({ kind, at: Date.parse("2026-03-28T18:15:00Z") })));
});

test("the PR filter survives refresh, a shared PR closes on loss of one project, and reset clears the schedule", async t => {
  function node(tag) {
    return { tag, children: [], dataset: {}, classList: { add() {} },
      setAttribute() {}, addEventListener(name, callback) { this["on" + name] = callback; },
      append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = items; },
      contains(element) { return this === element || this.children.some(c => c.contains?.(element)); },
      querySelectorAll() { return this.children.flatMap(c => c.querySelectorAll ? [c, ...c.querySelectorAll()] : []); },
      focus() { document.activeElement = this; },
      showModal() { this.open = true; }, close() { this.open = false; this.onclose(); },
    };
  }
  globalThis.document = { documentElement: { dataset: { locale: "en" } }, body: node("body"), createElement: node,
    createElementNS: (_, tag) => node(tag), querySelector: () => null };
  globalThis.window = new EventTarget();
  globalThis.Option = class {};
  t.after(() => { delete globalThis.window; delete globalThis.document; delete globalThis.Option; });
  const { spaceDelivery } = await import("../client/view/space-delivery.js");
  let opened;
  const ui = spaceDelivery({ openTask: row => { opened = row; } });
  const projects = [{ id: "one", name: "One" }, { id: "two", name: "Two" }];
  const shared = pull(1, { state: "done", releasedAt });
  const rows = [task("one", [shared, pull(2)]), task("two", [shared])];
  rows[0].delivery.schedule = { zone: "Europe/Warsaw", everyHours: 3 };
  const find = (root, key) => root.querySelectorAll().find(c => c.dataset.delivery === key);
  ui.update(rows, projects, false);
  find(ui.prs, "merged").focus();
  await document.activeElement.onclick();
  ui.update(rows, projects, true);
  assert.equal(find(ui.prs, "merged"), document.activeElement);
  assert.equal(find(ui.prs, pull(2).url), undefined);
  await find(ui.prs, shared.url).onclick();
  const box = document.body.children.at(-1);
  assert.equal(box.open, true);
  ui.update(rows.slice(0, 1), projects.slice(0, 1), false);
  assert.equal(box.open, false);
  await find(ui.prs, shared.url).onclick();
  await find(document.body.children.at(-1), "one#abcd").onclick();
  assert.equal(opened, rows[0]);
  await find(ui.summary, "schedule").onclick();
  const schedule = document.body.children.at(-1);
  assert.equal(schedule.open, true);
  ui.reset();
  assert.equal(schedule.open, false);
  assert.equal(find(ui.summary, "schedule"), undefined);
  assert.equal(find(ui.prs, shared.url), undefined);
});
