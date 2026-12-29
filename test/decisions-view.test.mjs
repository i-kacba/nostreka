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
    focus() {}
    scrollIntoView() {}
    click() {
      return this.onclick?.({ currentTarget: this, preventDefault() {} });
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = node => {
        if (!node || typeof node !== "object") return;
        for (const child of node.children ?? []) {
          if (typeof child !== "object") continue;
          if (sel === "button" && child.tag === "button") out.push(child);
          else if (sel.startsWith(".") && child.className.split(/\s+/).includes(sel.slice(1))) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] ?? null;
    }
  }

  const el = (tag, cls = "", ...children) => {
    const node = new FakeNode(tag);
    node.className = cls;
    node.append(...children);
    return node;
  };
  const button = (label, action, cls = "") => {
    const node = el("button", cls);
    node.type = "button";
    if (typeof label === "string") node.textContent = label;
    else node.append(label);
    node.onclick = () => action?.call(node);
    return node;
  };
  const field = (placeholder, _multiline, value = "") => {
    const node = el("input");
    node.placeholder = placeholder;
    node.value = value;
    return node;
  };
  const Option = function (text, value) {
    const node = el("option");
    node.textContent = text;
    node.value = value;
    return node;
  };
  return { el, button, field, Option };
}

function loadModule(relPath, mocks) {
  const code = source(relPath)
    .replace(/import\s*\{[^}]+\}\s*from\s*"\.\/ui\.js";\n?/, "")
    .replace(/export\s+function\s+/g, "function ");
  const exported = [...source(relPath).matchAll(/export\s+function\s+(\w+)/g)].map(m => m[1]);
  const ctx = { ...mocks, CSS: { escape: s => s } };
  return runInNewContext(`${code}\n({ ${exported.join(", ")} })`, ctx);
}

test("spaceTopics shows Decisions view only when home advertises decisions:true and opens decision by anchor", async () => {
  const dom = fakeDom();
  let topicsResponse = {
    areas: [],
    topics: [],
    projects: [{ id: "pr-a", name: "Alpha" }],
  };
  const decisionsResponse = {
    scopes: [
      { spaceId: "sp-1", name: "Nostreka", kind: "space", count: 1 },
      { spaceId: "pr-a", name: "Alpha", kind: "project", count: 1 },
    ],
    decisions: [
      { spaceId: "sp-1", slug: "area-rule", title: "Area rule", excerpt: "Applies across the Space.", text: "Applies across the Space." },
      { spaceId: "pr-a", slug: "alpha-rule", title: "Alpha rule", excerpt: "Applies to Alpha.", text: "Applies to Alpha." },
    ],
    partial: false,
  };
  const opened = [];
  const { spaceTopics } = loadModule("client/view/space-topics.js", {
    ...dom,
    t: en => en,
    hostError: () => "",
    notice: () => {},
    report: () => {},
    run: (_el, fn) => fn(),
    dialog: () => ({ close() {} }),
    request: async method => {
      if (method === "spaceTopics") return topicsResponse;
      if (method === "spaceDecisions") return decisionsResponse;
      throw new Error("unexpected " + method);
    },
  });

  // Older home: Decisions button stays hidden.
  const older = spaceTopics({
    space: { id: "sp-1", name: "Nostreka" },
    openDocument: (doc, place) => opened.push({ doc, place }),
    openFiles: () => {},
  });
  await older.load();
  const olderBtn = older.node.querySelectorAll("button").find(b => b.textContent === "Decisions");
  assert.equal(olderBtn.hidden, true);

  // Updated home: Decisions button visible, groups Whole Space then project, hides Organize.
  topicsResponse = { ...topicsResponse, decisions: true };
  const current = spaceTopics({
    space: { id: "sp-1", name: "Nostreka" },
    openDocument: (doc, place) => opened.push({ doc, place }),
    openFiles: () => {},
  });
  await current.load();
  const decBtn = current.node.querySelectorAll("button").find(b => b.textContent === "Decisions");
  assert.equal(decBtn.hidden, false);
  decBtn.click();
  await tick();

  const organizeBtn = current.node.querySelector(".topic-organize");
  assert.equal(organizeBtn.hidden, true);
  const headings = current.node.querySelectorAll(".topic-area-title").map(h => h.textContent);
  assert.deepEqual(headings, ["Whole Space", "Alpha"]);

  const rows = current.node.querySelectorAll(".topic-row-btn");
  assert.equal(rows.length, 2);
  rows[1].click();
  assert.equal(opened.length, 1);
  assert.equal(opened[0].doc.targetSpaceId, "pr-a");
  assert.equal(opened[0].doc.targetPath, "decisions.md");
  assert.equal(opened[0].doc.anchor, "alpha-rule");
  assert.equal(opened[0].place.view, "decisions");
});

test("decisionsPanel shows linked decisions and scope rows, and hides when empty", () => {
  const dom = fakeDom();
  const { decisionsPanel } = loadModule("client/view/document-decisions.js", {
    ...dom,
    t: en => en,
  });

  assert.equal(decisionsPanel({ scopes: [], linked: [], partial: false }, { openDecision() {}, openScope() {} }), null);

  const clicked = [];
  const panel = decisionsPanel(
    {
      scopes: [
        { spaceId: "pr-a", name: "Alpha", kind: "project", count: 5 },
        { spaceId: "sp-1", name: "Area", kind: "space", count: 2 },
      ],
      linked: [{ spaceId: "pr-a", slug: "keep-export", title: "Keep export", excerpt: "Keep it." }],
      partial: false,
    },
    {
      openDecision: d => clicked.push(["decision", d.slug]),
      openScope: s => clicked.push(["scope", s.spaceId]),
    },
  );
  assert.ok(panel);
  assert.equal(panel.children[0].textContent, "Decisions: 1 about this document");
  const buttons = panel.querySelectorAll("button");
  assert.equal(buttons.length, 3);
  buttons[0].click();
  buttons[1].click();
  buttons[2].click();
  assert.deepEqual(clicked, [["decision", "keep-export"], ["scope", "pr-a"], ["scope", "sp-1"]]);
});
