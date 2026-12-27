// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { getReplyDraft, setReplyDraft } from "../client/view/task-drafts.js";

function node(tag) {
  return { tag, children: [], style: {}, dataset: {}, classList: { toggle() {}, add() {} },
    prepend(...items) { this.children.unshift(...items); },
    setAttribute(name, value) { this[name] = value; },
    addEventListener(type, fn) { this["on" + type] = fn; },
    click() { if (!this.disabled) return this.onclick(); },
    focus() { document.activeElement = this; },
    closest() { return null; },
    append(...items) { this.children.push(...items.map(item => typeof item === "object" ? item : { data: String(item) })); },
    replaceChildren(...items) { this.children = []; this.append(...items); },
    get lastChild() { return this.children.at(-1); },
    querySelectorAll(selector) {
      return this.children.flatMap(child => [
        ...(selector.split(",").includes(child.tag) ? [child] : []), ...child.querySelectorAll?.(selector) ?? [],
      ]);
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0]; },
  };
}

globalThis.document = { documentElement: { dataset: { locale: "en" } }, createElement: node, createElementNS: (_, tag) => node(tag) };
globalThis.window = new EventTarget();
globalThis.Option = class { constructor(text, value) { Object.assign(this, { text, value }); } };
const { spaceQueue } = await import("../client/view/space-queue.js");
const { taskBoard, taskWork } = await import("../client/view/task-board.js");
const button = (parent, label) => parent.querySelectorAll("button").find(b => b.children.some(child => child.data === label));
const projects = [{ id: "p1", name: "One" }, { id: "p2", name: "Two" }];
const task = (ref, day, extra = {}) => ({ uid: ref, ref, project: "p1", title: ref, stage: "ready", updatedAt: `2026-01-0${day}T08:00:00Z`, ...extra });

function boardFor(tasks) {
  const list = node("div");
  let displayed, opened;
  const keyed = build => ({ list, sync(items) {
    displayed = items.map(item => item.task.ref);
    list.replaceChildren(...items.map(build));
  } });
  const board = taskBoard({ keyed, openTask: row => { opened = row; }, place: { tasks, projects } });
  return { ...board, list, displayed: () => displayed, opened: () => opened };
}

test("home filters replace the current search and scope by project ID, stage and tab", async () => {
  const tasks = [task("old", 1, { stage: "done" }), task("first", 2), task("other", 3, { project: "p2" }), task("ask", 4, { stage: "decide" })];
  const board = boardFor(tasks);
  const search = board.node.querySelector("input");
  search.value = "#other";
  search.oninput();
  assert.deepEqual(board.displayed(), ["other"]);
  board.filter({ project: "p1", stage: "decide" });
  assert.equal(search.value, "");
  assert.deepEqual(board.displayed(), ["ask"]);
  await board.list.querySelectorAll("button").find(b => b.className === "ticket-open").click();
  assert.equal(board.opened(), tasks[3]);
  board.filter({ tab: "done" });
  assert.deepEqual(board.displayed(), ["old"]);
  board.filter({ project: "p1", tab: "all" });
  assert.deepEqual(board.displayed(), ["ask", "first", "old"]);
  const change = board.node.querySelectorAll("button").find(b => b.ariaLabel?.startsWith("Sort by Updated"));
  await change.click();
  assert.deepEqual(board.displayed(), ["old", "first", "ask"]);
});

test("the caretaker shortcut limits closed tasks to the current day until the filter is cleared", async () => {
  const board = boardFor([task("old", 1, { stage: "done", closedAt: "2001-01-01" }),
    task("today", 2, { stage: "done", closedAt: new Date().toISOString() })]);
  board.filter({ tab: "done", today: true });
  assert.deepEqual(board.displayed(), ["today"]);
  await button(board.node, "Clear").click();
  assert.deepEqual(board.displayed(), ["today", "old"]);
});

test("decisions and acceptance share the editor, without carrying a draft to a new question", async t => {
  const first = task("queue", 1, { stage: "decide", asked: "original" });
  const take = task("take", 2, { stage: "accept", asked: "check" });
  const other = task("next", 2, { stage: "decide", asked: "next" });
  const bar = node("aside");
  document.querySelector = () => bar;
  t.after(() => { delete document.querySelector; });
  let rows = [first, other, take];
  const queue = spaceQueue({ changed(result) {
    rows = rows.map(row => row.ref === result.ref ? result : row);
    queue.update(rows, projects);
  } });
  queue.node.isConnected = true;
  queue.update(rows, projects);
  const input = () => queue.node.querySelector("textarea");
  const tab = label => queue.node.querySelectorAll("button").find(b => b.children[0]?.children?.[0]?.data === label);
  const type = value => { input().value = value; input().oninput(); };
  type("My reply");
  const kept = input();
  queue.update(structuredClone(rows).reverse(), projects);
  assert.equal(input(), kept);
  assert.equal(queue.node.querySelectorAll("button").find(b => b.className === "queue-select").title, first.title);
  await tab("To accept").click();
  assert.equal(input().value, "");
  type("Needs work");
  assert.equal(button(queue.node, "Accept").disabled, true);
  await tab("Decisions").click();
  assert.equal(input().value, "My reply");
  await button(queue.node, "Later").click();
  assert.equal(input().value, "");
  await button(bar, "Undo").click();
  assert.equal(input().value, "My reply");
  rows[0] = { ...first, asked: "new" };
  queue.update(rows, projects);
  assert.equal(input().value, "");
  assert.equal(getReplyDraft(first), "My reply");
  type("New reply");
  let sent;
  window.addEventListener("WebChannelMessageToChrome", ({ detail }) => {
    const { requestId, params } = JSON.parse(detail).message;
    sent = params;
    const value = { ...first, stage: "answered", asked: undefined, text: sent.text };
    window.dispatchEvent(new CustomEvent("WebChannelMessageToContent", { detail: { id: "nostreka", message: { requestId, value } } }));
  }, { once: true });
  await button(queue.node, "Save decision").click();
  assert.deepEqual(sent, { ref: "queue", project: "p1", asked: "new", action: "answer", text: "New reply" });
  assert.equal(input().value, "");
  await tab("To accept").click();
  assert.equal(input().value, "Needs work");
  queue.update([], []);
  assert.equal(queue.node.hidden, true);
});

test("trees sort by the latest change in a branch and search exposes a folded match", async () => {
  const board = boardFor([task("plan", 1), task("unrelated", 3), task("child", 4, { parent: "plan" }), task("sibling", 2, { parent: "plan" })]);
  await button(board.node, "Tree").click();
  assert.deepEqual(board.displayed(), ["plan", "child", "sibling", "unrelated"]);
  await board.list.querySelectorAll("button").find(b => b.ariaExpanded === "true").click();
  assert.deepEqual(board.displayed(), ["plan", "unrelated"]);
  const search = board.node.querySelector("input");
  search.value = "#child";
  search.oninput();
  assert.deepEqual(board.displayed(), ["plan", "child"]);
});

test("feedback on a changed result stays readable and cannot be sent as an answer to the new result", async () => {
  const first = task("result", 1, { stage: "accept", asked: "original" });
  const next = { ...first, asked: "replacement" };
  const work = taskWork({ ...first }, { changed() {}, reread: async () => next });
  const input = work.querySelector("textarea");
  assert.equal(input.value, "");
  assert.equal(button(work, "Accept").disabled, false);
  input.value = "Needs another change";
  input.oninput();
  assert.equal(getReplyDraft(first), input.value);
  assert.equal(button(work, "Accept").disabled, true);
  let sent;
  window.addEventListener("WebChannelMessageToChrome", ({ detail }) => {
    sent = JSON.parse(detail).message;
    window.dispatchEvent(new CustomEvent("WebChannelMessageToContent", { detail: { id: "nostreka",
      message: { requestId: sent.requestId, error: "changed", status: 409 } } }));
  }, { once: true });
  await button(work, "Send back").click();
  assert.equal(sent.params.asked, first.asked);
  assert.equal(sent.params.text, input.value);
  const [fresh, previous] = work.querySelectorAll("textarea");
  assert.equal(fresh.value, "");
  assert.equal(button(work, "Send back").disabled, true);
  assert.equal(previous.value, input.value);
  assert.equal(previous.readOnly, true);
});

test("a late success never clears a newer shared draft", async () => {
  const question = task("question", 1, { stage: "decide", asked: "decision" });
  setReplyDraft(question, "First response");
  const work = taskWork({ ...question }, { changed() {} });
  assert.equal(work.querySelector("textarea").value, "First response");
  window.addEventListener("WebChannelMessageToChrome", ({ detail }) => {
    const { requestId } = JSON.parse(detail).message;
    setReplyDraft(question, "Newer response");
    window.dispatchEvent(new CustomEvent("WebChannelMessageToContent", { detail: { id: "nostreka",
      message: { requestId, value: { ...question, stage: "answered" } } } }));
  }, { once: true });
  await button(work, "Save decision").click();
  assert.equal(getReplyDraft(question), "Newer response");
  assert.equal(work.querySelector("textarea"), undefined);
});

test("a reply queued behind a setting change stays with the original question", async t => {
  const first = task("queued", 1, { stage: "decide", asked: "original" });
  const work = taskWork({ ...first }, { changed() {} });
  const input = work.querySelector("textarea");
  input.value = "For the first question";
  input.oninput();
  const calls = [];
  const receive = ({ detail }) => {
    const { method, requestId } = JSON.parse(detail).message;
    calls.push(method);
    const value = { tasks: [{ ...first, watch: true, asked: "replacement" }], failed: [] };
    window.dispatchEvent(new CustomEvent("WebChannelMessageToContent", { detail: { id: "nostreka", message: { requestId, value } } }));
  };
  window.addEventListener("WebChannelMessageToChrome", receive);
  t.after(() => window.removeEventListener("WebChannelMessageToChrome", receive));
  await Promise.all([button(work, "Watch").click(), button(work, "Save decision").click()]);
  assert.deepEqual(calls, ["changeTasks"]);
  assert.equal(getReplyDraft(first), input.value);
  assert.equal(work.querySelector("textarea").value, "");
});

test("select all and bulk edit stay within the currently visible tasks", async () => {
  const board = boardFor([task("one", 1), task("two", 2), task("closed", 3, { stage: "done" })]);
  const all = board.node.querySelectorAll("input").find(field => field.ariaLabel === "Select all shown tasks");
  all.checked = true;
  all.onchange();
  const picked = () => board.list.querySelectorAll("input").filter(input => input.checked).length;
  assert.equal(picked(), 2);
  const search = board.node.querySelector("input");
  search.value = "#one";
  search.oninput();
  assert.equal(picked(), 1);
  search.value = "";
  search.oninput();
  assert.equal(picked(), 1);
  assert.equal(all.indeterminate, true);
  board.filter({ tab: "all" });
  assert.equal(picked(), 0);
  assert.equal(all.indeterminate, false);
});
