// SPDX-License-Identifier: MPL-2.0

"use strict";

add_task(async function test_conversation_ranking() {
  await gZenWorkspaces.promiseInitialized;
  const { host } = ChromeUtils.importESModule("resource:///modules/NostrekaHost.sys.mjs");
  const { ZenUrlbarProviderGlobalActions } = ChromeUtils.importESModule(
    "resource:///modules/ZenUBActionsProvider.sys.mjs"
  );
  const provider = new ZenUrlbarProviderGlobalActions();
  const saved = { enabled: host.enabled, threads: host.threads };
  const newTab = gURLBar.getAttribute("zen-newtab");
  const now = new Date().toISOString();
  const earlier = new Date(Date.now() - 60000).toISOString();
  host.enabled = true;
  host.threads = new Map([
    ["archive", { title: "Plan archive", lastMessageAt: now, archivedAt: now }],
    ["older", { title: "Plan A", lastMessageAt: earlier }],
    ["newer", { title: "Plan B", lastMessageAt: now }],
    ["exact", { title: "Plan", lastMessageAt: earlier, settledAt: now }],
  ]);
  gURLBar.setAttribute("zen-newtab", "true");
  try {
    is(provider.getPriority({ searchString: "Pla" }), 0, "Partial matches leave web search in charge");
    is(provider.getPriority({ searchString: "Plan", isPrivate: true }), 0, "Private searches ignore conversations");
    for (const searchString of ["Plan", "Threads · Plan"]) {
      const context = { searchString, trimmedLowerCaseSearchString: searchString.toLowerCase(), maxResults: 10 };
      is(provider.getPriority(context), 2, "Exact and thread-only queries take priority over web search");
      const results = [];
      await provider.startQuery(context, (_, result) => results.push(result));
      const titles = results.map(result => result.payload.title);
      if (searchString === "Plan") {
        is(titles.shift(), "New thread", "A normal query also offers a new thread");
      }
      Assert.deepEqual(titles, ["Plan", "Plan B", "Plan A", "Plan archive"],
                       "Exact match first, then recent conversations, then archives");
      Assert.deepEqual(results.filter(result => result.heuristic).map(result => result.payload.title),
                       ["Plan"], "Enter opens the exact match");
    }
  } finally {
    Object.assign(host, saved);
    if (newTab === null) gURLBar.removeAttribute("zen-newtab");
    else gURLBar.setAttribute("zen-newtab", newTab);
  }
});

add_task(function test_thread_navigation_order() {
  const strip = document.createXULElement("vbox");
  function row(id, order) {
    const item = document.createXULElement("hbox");
    item.id = id;
    if (order) item.style.setProperty("--nostreka-thread-order", order);
    strip.append(item);
    return item;
  }
  const page = row("page");
  const second = row("second");
  row("older", -3);
  const newest = row("newest", -4);
  row("child", -5).setAttribute("nostreka-fold-hidden", "true");
  row("tile").setAttribute("zen-essential", "true");
  row("pin").pinned = true;
  const rows = Array.from(strip.children);
  window.Nostreka.sortSidebarRows(rows);
  const expanded = document.documentElement.getAttribute("zen-sidebar-expanded") === "true";
  const expected = expanded ? ["tile", "newest", "older", "pin"] : ["tile", "pin", "newest", "older"];
  Assert.deepEqual(rows.map(item => item.id), [...expected, "page", "second"],
                   "Keyboard navigation follows visible sidebar order, skipping folded children");
  is(window.Nostreka.sidebarInsertionPoint(newest), page, "Inserting before a thread targets the start of Tabs");
  is(window.Nostreka.sidebarInsertionPoint(second), second, "An ordinary tab keeps its insertion point");
});

add_task(async function test_files_action_before_library_loads() {
  const { host } = ChromeUtils.importESModule("resource:///modules/NostrekaHost.sys.mjs");
  const { conversationActions } = ChromeUtils.importESModule("resource:///modules/Nostreka.sys.mjs");
  const savedEnabled = host.enabled;
  const newTab = gURLBar.getAttribute("zen-newtab");
  host.enabled = true;
  gURLBar.setAttribute("zen-newtab", "true");
  try {
    ok(!customElements.get("zen-library"), "Library is not loaded at window startup");
    const { actions } = conversationActions({ searchString: "", maxResults: 10 }, window);
    const filesAction = actions.find(action => action.label === "Files" || action.label === "Pliki");
    ok(filesAction, "Files action is offered in a fresh window before Library loads");
    filesAction.command(window);
    const Library = customElements.get("zen-library");
    ok(Library, "Running Files action loads ZenLibrary");
    const lib = document.querySelector("zen-library");
    await TestUtils.waitForCondition(
      () => Library.libraryProgress === 1 && !lib.hasAttribute("transitioning"),
      "Library opens on the Files section"
    );
    is(lib.activeTab, "files", "Library opened on the files section");
    Library.toggle("files");
    await TestUtils.waitForCondition(
      () => !Library.isLibraryOpen && Library.libraryProgress === 0,
      "Library closes cleanly"
    );
  } finally {
    host.enabled = savedEnabled;
    if (newTab === null) gURLBar.removeAttribute("zen-newtab");
    else gURLBar.setAttribute("zen-newtab", newTab);
  }
});

add_task(async function test_open_new_tab_field_follows_computers() {
  const { host, hostsTopic } = ChromeUtils.importESModule("resource:///modules/NostrekaHost.sys.mjs");
  const savedEnabled = host.enabled;
  const enable = value => {
    host.enabled = value;
    Services.obs.notifyObservers(null, hostsTopic);
  };
  const offers = (...labels) => Array.from(gURLBar.view.panel.querySelectorAll(".urlbarView-row"))
    .some(row => labels.some(label => row.textContent.includes(label)));
  enable(false);
  gZenUIManager.handleNewTab(false, false, "tab", true);
  try {
    await TestUtils.waitForCondition(() => offers("Set up local AI", "Skonfiguruj lokalne AI"), "A fresh profile offers setup");
    is(gURLBar.view.selectedRowIndex, 0, "The first action is selected for you");
    enable(true);
    await TestUtils.waitForCondition(
      () => offers("New thread", "Nowy wątek") && !offers("Set up local AI", "Skonfiguruj lokalne AI"),
      "The open field replaces setup once a computer appears"
    );
  } finally {
    gURLBar._zenHandleUrlbarClose?.(true, true);
    gURLBar.view.close();
    enable(savedEnabled);
  }
});
