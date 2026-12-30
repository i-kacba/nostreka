// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";

function element(tag) {
  const listeners = {};
  const classes = new Set();
  const node = {
    tag,
    children: [],
    value: "",
    disabled: false,
    style: {},
    classList: {
      toggle(name, force) {
        if (force === undefined) {
          if (classes.has(name)) classes.delete(name);
          else classes.add(name);
        } else if (force) classes.add(name);
        else classes.delete(name);
      },
      contains: name => classes.has(name),
    },
    set className(value) {
      classes.clear();
      for (const name of String(value || "").split(/\s+/).filter(Boolean)) classes.add(name);
    },
    get className() { return [...classes].join(" "); },
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
    setAttribute(name, value) { this[name] = value; },
    getAttribute(name) { return this[name]; },
    addEventListener(type, listener) { listeners[type] = listener; },
    fire(type, event = {}) { return listeners[type]?.(event); },
    focus() { globalThis.document.activeElement = this; },
    querySelectorAll(selector) { return this.all(n => n.tag === selector); },
    get lastChild() { return this.children.at(-1); },
    get text() { return [this.textContent, ...this.children.map(c => c.text ?? c)].filter(Boolean).join(" "); },
    all(match) { return [...(match(this) ? [this] : []), ...this.children.flatMap(c => c.all?.(match) ?? [])]; },
  };
  return node;
}

function setupDom(locale = "en") {
  globalThis.window = new EventTarget();
  globalThis.document = {
    body: {},
    activeElement: null,
    documentElement: { dataset: { locale } },
    createElement: element,
    createElementNS: (_, tag) => element(tag),
  };
  globalThis.document.activeElement = globalThis.document.body;
  return () => {
    delete globalThis.window;
    delete globalThis.document;
  };
}

const levels = {
  cautious: { configuration: "ask", access: "ask", repair: "wait", details: "ask", acceptance: "all", report: "off" },
  balanced: { configuration: "act", access: "ask", repair: "repair", details: "choose", acceptance: "marked", report: "off" },
  high: { configuration: "act", access: "act", repair: "rollback", details: "choose", acceptance: "marked", report: "daily" },
};

function makeHome() {
  let state = { level: "balanced", items: {}, spaces: {} };
  const snapshot = () => ({
    level: state.level,
    items: { ...levels[state.level], ...state.items },
    changed: Object.keys(state.items),
    spaces: { ...state.spaces },
    levels,
  });
  return {
    call(method, params = {}) {
      assert.equal(method, "autonomySettings");
      if (params.level !== undefined) {
        state = { ...state, level: params.level, items: {} };
      }
      if (params.items) {
        const nextItems = { ...state.items };
        for (const [k, v] of Object.entries(params.items)) {
          if (v === levels[state.level][k]) delete nextItems[k];
          else nextItems[k] = v;
        }
        state = { ...state, items: nextItems };
      }
      if (params.spaces) {
        const nextSpaces = { ...state.spaces };
        for (const [id, v] of Object.entries(params.spaces)) {
          if (v === null) delete nextSpaces[id];
          else nextSpaces[id] = v;
        }
        state = { ...state, spaces: nextSpaces };
      }
      return snapshot();
    },
  };
}

test("Agent autonomy handles unreachable, older, refused homes, live saves, rollback, keyboard and Spaces", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(setupDom("en"));
  const { autonomySettings } = await import("../client/view/autonomy-settings.js?en");
  const refuse = status => { throw Object.assign(runInNewContext("new Error('no')"), { status }); };

  const spaces = [
    { id: "personal", name: "Personal" },
    { id: "work", name: "Work" },
    { id: "old", name: "Old", archived: true },
    { id: "proj", name: "Project", parentId: "work" },
  ];

  // 1. Unreachable home
  let handler = () => refuse(503);
  const root = autonomySettings({ call: async (m, p) => handler(m, p), spaces });
  await setImmediate();
  assert.match(root.text, /Can’t reach Tet’s home/);

  // 2. Older home (400)
  const retry = () => root.all(n => n.tag === "button" && /Try again/.test(n.text))[0].fire("click");
  handler = () => refuse(400);
  await retry();
  await setImmediate();
  assert.match(root.text, /older version/);
  assert.match(root.text, /Update Nostreka AI on the computer where Tet runs to set this here\./);

  // 3. Refused (403)
  handler = () => refuse(403);
  await retry();
  await setImmediate();
  assert.match(root.text, /didn’t share its settings/);

  // 4. Live home
  const home = makeHome();
  handler = (m, p) => home.call(m, p);
  await retry();
  await setImmediate();

  const radios = () => root.all(n => n.role === "radio");
  const selects = () => root.all(n => n.tag === "select");
  assert.equal(radios().length, 3);
  assert.equal(radios()[1]["aria-checked"], "true");
  assert.equal(radios()[1].tabIndex, 0);
  assert.equal(radios()[0].tabIndex, -1);
  assert.match(root.text, /These are instructions for agents\. Permissions on a computer are set separately\./);
  assert.match(root.text, /Always ask/);
  // 6 item selects + 2 non-archived top-level spaces (archived and project excluded)
  assert.equal(selects().length, 8);
  assert.equal(selects()[6]["aria-label"], "Personal");
  assert.equal(selects()[7]["aria-label"], "Work");

  // 5. Change one item -> custom state + reset button
  const accessSelect = selects()[1];
  accessSelect.value = "act";
  await accessSelect.fire("change");
  await setImmediate();
  assert.ok(radios().every(r => r["aria-checked"] === "false"));
  assert.match(root.text, /Your own settings based on “Balanced”\./);
  const resetBtn = root.all(n => n.tag === "button" && /Go back to it/.test(n.text))[0];
  assert.ok(resetBtn);
  await resetBtn.fire("click");
  await setImmediate();
  assert.equal(radios()[1]["aria-checked"], "true");
  assert.doesNotMatch(root.text, /Your own settings based on/);

  // 6. Keyboard arrow navigation on radiogroup: Balanced -> High
  let prevented = false;
  await radios()[1].fire("keydown", { key: "ArrowRight", preventDefault() { prevented = true; } });
  await setImmediate();
  assert.equal(prevented, true);
  assert.equal(radios()[2]["aria-checked"], "true");
  assert.equal(globalThis.document.activeElement, radios()[2]);

  // 7. Space exception set and cleared
  const workSelect = selects()[7];
  workSelect.value = "cautious";
  await workSelect.fire("change");
  await setImmediate();
  assert.equal(home.call("autonomySettings", {}).spaces.work, "cautious");

  // 8. Save error reverts UI value and explains
  const calls = [];
  handler = (m, p) => {
    calls.push(p);
    if (p.spaces) refuse(503);
    return home.call(m, p);
  };
  workSelect.value = "";
  await workSelect.fire("change");
  await setImmediate();
  assert.equal(workSelect.value, "cautious");
  assert.match(root.text, /Could not save the change\. Try again\./);

  // 9. Second device / reopen sees saved High + Work=cautious
  handler = (m, p) => home.call(m, p);
  const second = autonomySettings({ call: async (m, p) => handler(m, p), spaces });
  await setImmediate();
  assert.equal(second.all(n => n.role === "radio")[2]["aria-checked"], "true");
  assert.equal(second.all(n => n.tag === "select")[7].value, "cautious");
});

test("Agent autonomy renders approved Polish copy", () => {
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", `
    const el = tag => ({
      tag, children: [], value: "", disabled: false, style: {},
      classList: { toggle() {}, contains() { return false; } },
      append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = items; },
      setAttribute(name, value) { this[name] = value; },
      addEventListener() {}, focus() {}, querySelectorAll() { return []; },
      get text() { return [this.textContent, ...this.children.map(c => c.text ?? c)].filter(Boolean).join(" "); },
    });
    globalThis.window = new EventTarget();
    globalThis.document = { body: {}, activeElement: null, documentElement: { dataset: { locale: "pl" } }, createElement: el, createElementNS: (_, t) => el(t) };
    const { autonomySettings, autonomyTitle } = await import("./client/view/autonomy-settings.js");
    const levels = {
      cautious: { configuration: "ask", access: "ask", repair: "wait", details: "ask", acceptance: "all", report: "off" },
      balanced: { configuration: "act", access: "ask", repair: "repair", details: "choose", acceptance: "marked", report: "off" },
      high: { configuration: "act", access: "act", repair: "rollback", details: "choose", acceptance: "marked", report: "daily" },
    };
    const root = autonomySettings({
      call: async () => ({ level: "balanced", items: levels.balanced, changed: [], spaces: {}, levels }),
      spaces: [{ id: "dom", name: "Dom" }],
    });
    await new Promise(r => setImmediate(r));
    console.log(JSON.stringify({ title: autonomyTitle, text: root.text }));
  `], { cwd: new URL("..", import.meta.url), encoding: "utf8" });
  const { title, text } = JSON.parse(out);
  assert.equal(title, "Samodzielność agentów");
  assert.match(text, /Kiedy Opiekun i agenci mają przyjść do Ciebie/);
  assert.match(text, /To wskazówki dla agentów\. Uprawnienia na komputerze ustawia się osobno\./);
  assert.match(text, /Ostrożna/);
  assert.match(text, /Wyważona/);
  assert.match(text, /Duża/);
  assert.match(text, /Zawsze pytają/);
  assert.match(text, /Wyjątki w Spaces/);
});
