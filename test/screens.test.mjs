// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../overlay/src/zen/urlbar/NostrekaScreens.sys.mjs", import.meta.url), "utf8")
  .replace(/^import .*$/gm, "").replace(/^export /gm, "");

// As much of a window as the screens touch. The browser shows every tab that comes to the front.
function openWindow() {
  let clock = 0, selected;
  const saved = new Map(), listeners = {}, inner = new Set(), asked = [];
  const emit = (type, target) => { for (const run of listeners[type] ?? []) run({ target }); };
  const win = { document: { getElementById: () => null }, setTimeout() {}, addEventListener(type, run) { (listeners[type] ??= []).push(run); },
    BrowserCommands: { back() { asked.push("browser"); } }, gZenCommonActions: { shouldCloseTabOnBack: () => false }, openPreferences: async () => {} };
  const gBrowser = win.gBrowser = { tabs: [], webNavigation: { canGoBack: false }, tabContainer: { _invalidateCachedVisibleTabs() {} },
    get visibleTabs() { return this.tabs.filter(tab => !tab.hidden); },
    get selectedTab() { return selected; },
    set selectedTab(tab) {
      selected = tab;
      tab.lastAccessed = ++clock;
      if (tab.hidden) { tab.attributes.delete("hidden"); emit("TabShow", tab); }
    },
    showTab(tab) { tab.removeAttribute("hidden"); emit("TabShow", tab); },
    setSuccessor(tab, next) { tab.successor = next; },
    removeTab(tab) {
      tab.closing = true;
      emit("TabClose", tab);
      this.tabs.splice(this.tabs.indexOf(tab), 1);
      if (selected === tab) this.selectedTab = tab.successor;
    } };
  win.gBrowser = gBrowser;
  const { installScreens, hideScreen } = runInNewContext(source + "\n({ installScreens, hideScreen })", {
    SessionStore: { getCustomTabValue: tab => saved.get(tab) ?? "", setCustomTabValue: (tab, key, value) => saved.set(tab, value),
      deleteCustomTabValue: tab => saved.delete(tab) },
    Services: { wm: { getEnumerator: () => [win] } } });
  const add = name => {
    const attributes = new Map();
    const tab = { name, attributes, isConnected: true, closing: false, lastAccessed: ++clock, ownerDocument: { defaultView: win },
      get hidden() { return attributes.has("hidden"); }, get selected() { return selected === tab; },
      removeAttribute: key => attributes.delete(key), hasAttribute: key => attributes.has(key), setAttribute: (key, value) => attributes.set(key, value) };
    gBrowser.tabs.push(tab);
    return tab;
  };
  const screens = installScreens(win, { inner: tab => inner.has(tab), back: tab => { inner.delete(tab); asked.push("page"); } });
  return { win, gBrowser, add, emit, saved, inner, asked, screens,
    open(name) {
      const tab = add(name);
      hideScreen(tab);
      screens.enter(tab);
      gBrowser.selectedTab = tab;
      return tab;
    },
    back() { win.BrowserCommands.back(); return selected.name; },
    listed: () => gBrowser.visibleTabs.map(tab => tab.name) };
}

test("provider sign-in leaves the original settings form in a visible tab", async () => {
  const { win, gBrowser, add, screens, saved, listed, emit } = openWindow();
  const from = gBrowser.selectedTab = add("page");
  const settings = add("Settings");
  settings.linkedBrowser = { currentURI: { specIgnoringRef: "about:preferences" } };
  screens.showSettings(settings, from);
  gBrowser.selectedTab = settings;
  assert.deepEqual(listed(), ["page"]);
  gBrowser.addTab = () => add("Sign in");
  const open = runInNewContext(shell("openProviderSignIn") + "\nopenProviderSignIn", {
    URL, windows: new Set([win]), screens: new Map([[win, screens]]),
    Services: { scriptSecurityManager: { createNullPrincipal() {} } },
    setBrowserHistory() {}, focusTab: (_, tab) => { gBrowser.selectedTab = tab; },
  });
  await open(win, "https://example.org/sign-in");
  assert.deepEqual(listed(), ["page", "Settings", "Sign in"]);
  assert.equal(saved.has(settings), false);
  emit("SSTabRestoring", settings);
  gBrowser.selectedTab = settings;
  assert.equal(settings.hidden, false);
});

// Catches screens that turn up among the tabs, and Back that ends somewhere else than where the person came from.
test("screens stay out of the tabs and Back walks through them to where the person was", () => {
  const { gBrowser, add, open, back, listed, inner, asked } = openWindow();
  add("another page");
  gBrowser.selectedTab = add("page");
  open("space");
  inner.add(open("project"));
  assert.deepEqual(listed(), ["another page", "page"]);
  // The page first leaves its own files or task.
  assert.equal(back(), "project");
  assert.deepEqual(asked, ["page"]);
  assert.equal(back(), "space");
  assert.equal(back(), "page");
  assert.equal(back(), "page");
  assert.deepEqual(asked, ["page", "browser"]);
  assert.deepEqual(listed(), ["another page", "page"]);
});

// Catches a closed screen that leaves the person on an unrelated tab, and Back into a tab that is gone.
test("closing a screen or the page behind it still leads somewhere the person was", () => {
  const { gBrowser, add, open, back } = openWindow();
  const older = add("older page"), page = add("page");
  gBrowser.selectedTab = older;
  gBrowser.selectedTab = page;
  gBrowser.removeTab(open("space"));
  assert.equal(gBrowser.selectedTab.name, "page");
  open("settings");
  gBrowser.removeTab(page);
  assert.equal(back(), "older page");
});

// Catches hidden pages that pile up behind the window, where nobody can find and close them.
test("only the latest screens stay loaded", () => {
  const { gBrowser, add, open } = openWindow();
  gBrowser.selectedTab = add("page");
  for (let i = 0; i < 40; i++) open("task " + i);
  assert.ok(gBrowser.tabs.length <= 18, String(gBrowser.tabs.length));
  assert.equal(gBrowser.selectedTab.name, "task 39");
  assert.ok(gBrowser.tabs.some(tab => tab.name === "page"));
});

const shell = names => [...readFileSync(new URL("../overlay/src/zen/urlbar/Nostreka.sys.mjs", import.meta.url), "utf8")
  .matchAll(new RegExp(`^(?:export )?(?:async )?function (?:${names})\\([\\s\\S]*?^}`, "gm"))].join("\n").replace(/^export /gm, "");

// Catches the page of every Space and the page of Personal standing in for each other, and a page that stays where it was.
test("the page of all Spaces and the page of Personal are two screens", () => {
  const home = { environmentId: "home", account: "me" }, tabs = [], sessions = new Map(), pushed = [], front = [];
  const { openSpace } = runInNewContext(shell("openSpace") + "\n({ openSpace })", { allSpaces: "all", homeHost: () => home, listedSpace: () => true, tabs: () => tabs,
    viewFor: tab => tab, ownerOf: () => home, protectLocal: JSON.stringify, sessions, valid: () => true, push: (entry, event) => pushed.push(event),
    screens: new Map([[null, { enter() {} }]]), focusTab: (_, tab) => { front.push(tab.id); },
    openScreen(_, view, separate) { tabs.push({ ...view, id: tabs.length, screen: !separate }); } });
  openSpace(null, "personal");
  openSpace(null, "all", undefined, false, { tab: "tasks" });
  assert.deepEqual(tabs.map(({ spaceId, all, show }) => [spaceId, all, show?.tab]), [["personal", undefined, undefined], ["personal", true, "tasks"]]);
  sessions.set(1, { ready: true });
  openSpace(null, "all", undefined, false, { tab: "prs" });
  openSpace(null, "personal", undefined, false, { tab: "files" });
  assert.deepEqual([front, pushed.map(({ type, show }) => [type, show.tab]), tabs[0].show.tab], [[1, 0], [["show", "prs"]], "files"]);
  openSpace(null, "all", undefined, true);
  assert.equal(tabs.length, 3);
});

// Catches an answer that is lost, stopped by the closing view, or goes out twice, when its tab closes before the time to
// take it back runs out.
test("a closing page sends the answer it was holding", async () => {
  const sent = [], sessions = new Map(), arrived = Promise.withResolvers();
  const { handle, release } = runInNewContext(shell("handle|release") + "\n({ handle, release })", { sessions, panels: new Map(), ownerOf() {}, unavailable() {},
    async broker(action, { id, params }) {
      sent.push([action, id, params?.ref]);
      if (params?.ref === "1") await arrived.promise;
    } });
  const open = id => { const entry = { view: { id, mode: "space", spaceId: "personal" } }; sessions.set(id, entry); return entry; };
  const answer = ref => ({ method: "answerTask", params: { ref } });
  const left = open("a"), done = open("b"), undone = open("c");
  await handle(left, "holdAnswer", { answer: answer("1") });
  await handle(done, "holdAnswer", { answer: answer("2") });
  await handle(done, "answerTask", { ref: "2" });
  await handle(undone, "holdAnswer", { answer: answer("3") });
  await handle(undone, "holdAnswer", { answer: null });
  for (const { view } of [left, done, undone]) release(view);
  assert.deepEqual(sent, [["call", "b", "2"], ["call", "a", "1"], ["close", "b", undefined], ["close", "c", undefined]]);
  arrived.resolve();
  await new Promise(setImmediate);
  assert.deepEqual(sent.slice(4), [["close", "a", undefined]]);
});
