// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const tick = () => new Promise(resolve => setTimeout(resolve, 2));

function fakeDom() {
  class FakeNode {
    constructor(tag = "div") {
      this.tag = tag;
      this.className = "";
      this.children = [];
      this.dataset = {};
      this.hidden = false;
      this.disabled = false;
      this.value = "";
      this.type = "";
      this.ariaPressed = "";
      this.ariaLabel = "";
      this.isConnected = true;
      this.parentNode = null;
      this.classList = {
        toggle: (cls, force) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          if (force === undefined ? !set.has(cls) : force) set.add(cls);
          else set.delete(cls);
          this.className = [...set].join(" ");
        },
        add: cls => this.classList.toggle(cls, true),
        remove: cls => this.classList.toggle(cls, false),
      };
    }
    set textContent(v) {
      this._text = String(v ?? "");
      this.children = [];
    }
    get textContent() {
      return this._text ?? this.children.map(c => (typeof c === "string" ? c : c.textContent)).join("");
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n === null || n === undefined || n === false) continue;
        if (typeof n === "object") n.parentNode = this;
        this.children.push(n);
      }
    }
    replaceChildren(...nodes) {
      this.children = [];
      this._text = undefined;
      this.append(...nodes);
    }
    focus() {
      focused = this;
    }
    scrollIntoView() {}
    click() {
      return this.onclick?.({ currentTarget: this, preventDefault() {} });
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] ?? null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = node => {
        if (!node || typeof node !== "object") return;
        for (const child of node.children ?? []) {
          if (typeof child !== "object") continue;
          const attrMatch = sel.match(/^\[([^=\]]+)="([^"]+)"\](?:\s+(.+))?$/);
          if (attrMatch) {
            const [, attr, val, rest] = attrMatch;
            const key = attr.replace(/^data-/, "").replace(/-([a-z])/g, (_, c) => c.toUpperCase());
            if (child.dataset?.[key] === val) {
              if (rest) out.push(...child.querySelectorAll(rest));
              else out.push(child);
            }
          } else if (sel === "button" && child.tag === "button") {
            out.push(child);
          } else if (sel.startsWith(".") && child.className?.split(/\s+/).includes(sel.slice(1))) {
            out.push(child);
          }
          walk(child);
        }
      };
      walk(this);
      return out;
    }
  }
  let focused = null;
  const Option = function (label, value = label) {
    const n = new FakeNode("option");
    n.textContent = label;
    n.value = value;
    return n;
  };
  const el = (tag, cls = "", ...children) => {
    const n = new FakeNode(tag);
    if (cls) n.className = cls;
    n.append(...children);
    return n;
  };
  const button = (label, action, cls = "") => {
    const b = el("button", cls, label);
    b.type = "button";
    b.onclick = action;
    return b;
  };
  const field = (placeholder, _multiline, value = "") => {
    const i = el("input");
    i.placeholder = placeholder;
    i.value = value;
    return i;
  };
  const notices = [];
  const ui = {
    el,
    button,
    field,
    tool: button,
    dialog: () => el("dialog"),
    hostError: msg => msg,
    notice: (msg, action) => notices.push({ msg, action }),
    report: () => {},
    run: (_, fn) => fn(),
    t: en => en,
  };
  return { FakeNode, Option, ui, notices, getFocused: () => focused };
}

function loadSpaceTopics(answers) {
  const dom = fakeDom();
  const calls = [];
  const ui = {
    ...dom.ui,
    request: async (method, params) => {
      calls.push([method, params]);
      const fn = answers[method];
      if (!fn) throw new Error("Unexpected request: " + method);
      return fn(params);
    },
  };
  const code = source("client/view/space-topics.js")
    .replace(/^import .* from "\.\/ui\.js";\n/m, "")
    .replace(/export function spaceTopics/, "function spaceTopics")
    + "\nspaceTopics;";
  const factory = runInNewContext(code, {
    ...ui,
    Option: dom.Option,
    CSS: { escape: s => s },
    Map,
    Set,
  });
  return { factory, calls, dom };
}

test("spaceTopics filters with Polish diacritics, opens reader with place, and suspends/restores filters in Organize mode", async () => {
  let topicsState = {
    spaceId: "ops",
    revision: 1,
    projects: [
      { id: "p-mail", name: "mail-app", archived: false },
      { id: "p-db", name: "server-ops", archived: false },
    ],
    areas: [
      { id: "a1", category: "current", title: "Kopie zapasowe", description: "Gdzie trafiają kopie.", sortOrder: 0 },
      { id: "a2", category: "history", title: "Archiwum", description: "Stare plany.", sortOrder: 0 },
    ],
    topics: [
      { id: "t1", areaId: "a1", category: "current", title: "Łączenie skrzynek", description: "Kopia poczty.", targetSpaceId: "p-mail", targetProjectName: "mail-app", targetPath: "mail.md", available: true, sortOrder: 0 },
      { id: "t2", areaId: "a1", category: "current", title: "Do decyzji", description: "Pytania o kopie.", targetSpaceId: "ops", targetProjectName: null, targetPath: "to-decide.md", available: true, sortOrder: 1 },
      { id: "t3", areaId: "a2", category: "history", title: "Dawna migracja", description: "Zakończony plan.", targetSpaceId: "p-db", targetProjectName: "server-ops", targetPath: "old.md", available: true, sortOrder: 0 },
    ],
  };

  const { factory, calls } = loadSpaceTopics({
    spaceTopics: () => topicsState,
    editSpaceTopics: params => {
      if (params.action === "deleteTopic") {
        const removed = topicsState.topics.find(t => t.id === params.id);
        topicsState = { ...topicsState, topics: topicsState.topics.filter(t => t.id !== params.id) };
        return { ...topicsState, removed };
      }
      if (params.action === "restoreTopic") {
        topicsState = { ...topicsState, topics: [...topicsState.topics, params.topic] };
        return topicsState;
      }
      return topicsState;
    },
  });

  const opened = [];
  const view = factory({
    space: { id: "ops", name: "Operations" },
    openDocument: (topic, place) => opened.push({ topic, place }),
    openFiles: () => {},
  });

  await view.load();
  await tick();

  // Search with ASCII for Polish diacritics ("laczenie") matches "Łączenie skrzynek"
  const search = view.node.querySelector(".topic-search");
  search.value = "laczenie";
  search.oninput();
  const rows = view.node.querySelectorAll(".topic-row-btn");
  assert.equal(rows.length, 1);
  assert.ok(rows[0].textContent.includes("Łączenie skrzynek"));

  // Opening topic passes exact place for return
  rows[0].click();
  assert.equal(opened.length, 1);
  assert.equal(opened[0].topic.targetPath, "mail.md");
  assert.equal(opened[0].place.query, "laczenie");
  assert.equal(opened[0].place.topicId, "t1");

  // Entering Organize suspends search and shows all items in category; Done restores search
  const organizeBtn = view.node.querySelector(".topic-organize");
  organizeBtn.click();
  assert.equal(view.isOrganizing(), true);
  assert.equal(view.node.querySelectorAll(".topic-row-btn").length, 2);

  organizeBtn.click();
  assert.equal(view.isOrganizing(), false);
  assert.equal(search.value, "laczenie");
  assert.equal(view.node.querySelectorAll(".topic-row-btn").length, 1);
  assert.ok(calls.some(([m]) => m === "spaceTopics"));
});

test("spaceTopics keeps initialPlace.projectFilter across async load()", async () => {
  const topicsState = {
    spaceId: "ops",
    revision: 1,
    projects: [
      { id: "p-mail", name: "mail-app", archived: false },
      { id: "p-db", name: "server-ops", archived: false },
    ],
    areas: [
      { id: "a1", category: "current", title: "Kopie zapasowe", description: "Gdzie trafiają kopie.", sortOrder: 0 },
    ],
    topics: [
      { id: "t1", areaId: "a1", category: "current", title: "Łączenie skrzynek", description: "Kopia poczty.", targetSpaceId: "p-mail", targetProjectName: "mail-app", targetPath: "mail.md", available: true, sortOrder: 0 },
      { id: "t2", areaId: "a1", category: "current", title: "Do decyzji", description: "Pytania o kopie.", targetSpaceId: "ops", targetProjectName: null, targetPath: "to-decide.md", available: true, sortOrder: 1 },
    ],
  };

  const { factory } = loadSpaceTopics({
    spaceTopics: async () => {
      await tick();
      return topicsState;
    },
  });

  const view = factory({
    space: { id: "ops", name: "Operations" },
    initialPlace: { projectFilter: "p-mail" },
    openDocument: () => {},
    openFiles: () => {},
  });

  await view.load();
  await tick();

  assert.equal(view.place().projectFilter, "p-mail");
  const rows = view.node.querySelectorAll(".topic-row-btn");
  assert.equal(rows.length, 1);
  assert.ok(rows[0].textContent.includes("Łączenie skrzynek"));
});
