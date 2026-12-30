// SPDX-License-Identifier: MPL-2.0

"use strict";

// Closing the full view or recreating the window must not route the button back to the popup.
add_task(async function test_tet_button_remembers_full_view() {
  const { installTet } = ChromeUtils.importESModule("resource:///modules/NostrekaTet.sys.mjs");
  await window.gZenWorkspaces.promiseInitialized;
  await SpecialPowers.pushPrefEnv({ set: [["nostreka.tetFullView", false]] });
  const button = document.querySelector("#nostreka-conversations .tet").cloneNode(true);
  button.hidden = false;
  const page = gBrowser.selectedTab;
  let tab;
  const options = {
    closeBar() {}, created() {}, removed() {}, opened() {},
    currentTab: () => tab,
    focusFull(target) {
      tab = target || gBrowser.addTrustedTab("about:blank", { skipAnimation: true, inBackground: true });
      tab.setAttribute("nostreka-tet", "true");
      gBrowser.selectedTab = tab;
    },
  };
  let panel = installTet(window, button, options);
  try {
    panel.full = true;
    panel.destroy();
    panel = installTet(window, button, options);
    button.click();
    is(gBrowser.selectedTab, tab, "The button recreates a closed full view");
    const first = tab;
    gBrowser.selectedTab = page;
    button.click();
    is(gBrowser.selectedTab, first, "A background Tet tab is reused");
    is(button.getAttribute("aria-current"), "true", "The button indicates the current view");
    ok(!panel.browser, "No popover was created");
    gBrowser.removeTab(tab, { animate: false });
    tab = null;
    ok(panel.fullForSelection({ pinned: true }, true), "Blocked splits keep full mode");
    panel.full = false;
    ok(!panel.fullForSelection({ pinned: true }, true), "A pinned page keeps the popup");
    ok(!panel.fullForSelection({ splitView: true }, true), "An existing split keeps the popup");
    ok(panel.fullForSelection({}, true), "An eligible page can open Tet beside it");
    button.click();
    ok(panel.browser && !panel.browser.hidden, "Explicitly shrinking restores the popup");
  } finally {
    panel.destroy();
    if (tab?.isConnected) gBrowser.removeTab(tab, { animate: false });
  }
});

// Tet must stay on the edge and Search must fit even with both status indicators.
add_task(async function test_tet_header_geometry() {
  await window.gZenWorkspaces.promiseInitialized;
  await SpecialPowers.pushPrefEnv({ set: [["zen.view.sidebar-expanded", true]] });
  const header = document.getElementById("nostreka-conversations").cloneNode(true);
  header.style.cssText = "position: fixed; visibility: hidden; top: 0; left: 0";
  for (const button of header.querySelectorAll("button")) button.hidden = false;
  header.querySelector(".say").textContent = "Your turn";
  header.querySelector(".threads").setAttribute("data-offline", "");
  const count = header.querySelector(".spaces b");
  count.hidden = false;
  count.textContent = "99+";
  const rect = selector => header.querySelector(selector).getBoundingClientRect();
  document.body.append(header);
  try {
    for (const width of [132, 144, 148, 188, 189, 212, 213, 220, 308, 340, 600]) {
      header.style.width = width + "px";
      const bar = rect(".threadbar");
      is(bar.width, width, "The sheet fills the header");
      is(bar.height, 42, "The bar stays on one line");
      is(rect(".avatar").bottom - bar.top, 2, "Tet stands on the edge");
      ok(rect(".tet").right <= rect(".spaces").left, "Tet leaves room for Spaces");
      ok(rect(".spaces b").width >= 16 && rect(".spaces b").right <= width, "The count stays readable at " + width);
      if (width >= 144) is(rect(".threads span").left - bar.left, 14, "Threads aligns with Tabs");
      is(!!rect(".find").width, width > 188, "Search fits alongside the title");
      is(!!rect(".say").width, width > 212, "Speech follows the available width");
    }
    header.querySelector(".tet").hidden = true;
    is(rect(".sky").height, 50, "Spaces keeps the top tier");
    header.querySelector(".spaces").hidden = true;
    is(rect(".sky").height, 0, "An empty top tier takes no space");
  } finally {
    header.remove();
  }
});

// The names of both buttons above the list must never be cut off, and one of name and icon always shows.
add_task(async function test_new_tab_and_thread_buttons_fit() {
  await window.gZenWorkspaces.promiseInitialized;
  await SpecialPowers.pushPrefEnv({ set: [["zen.view.sidebar-expanded", true]] });
  const starters = document.getElementById("nostreka-new").cloneNode(true);
  starters.style.cssText = "position: fixed; visibility: hidden; top: 0; left: 0; margin: 0";
  document.body.append(starters);
  try {
    for (const width of [132, 155, 156, 172, 214, 215, 240, 340]) {
      starters.style.width = width + "px";
      for (const button of starters.children) {
        const [icon, name] = button.children;
        ok(button.scrollWidth <= button.clientWidth, name.textContent + " fits at " + width);
        ok(icon.getBoundingClientRect().width || name.getBoundingClientRect().width, "The button shows what it does");
      }
    }
  } finally {
    starters.remove();
  }
});

// When the last web tab is selected, Zen must never fall back to closing protected tabs.
add_task(async function test_clear_only_ordinary_tabs() {
  const page = gBrowser.selectedTab;
  const tabs = [];
  try {
    for (const attr of ["nostreka-thread", "nostreka-thread-tab", "nostreka-child", "pictureinpicture", "soundplaying"]) {
      const tab = gBrowser.addTrustedTab("about:blank", { skipAnimation: true, inBackground: true });
      tabs.push(tab);
      tab.setAttribute(attr, "true");
    }
    const closable = window.gZenWorkspaces.closableTabs;
    ok(![page, ...tabs].some(tab => closable.includes(tab)), "Selected, nested and live media tabs stay open");
    tabs[0].removeAttribute("nostreka-thread");
    ok(window.gZenWorkspaces.closableTabs.includes(tabs[0]), "An ordinary background page can be cleared");
  } finally {
    for (const tab of tabs) gBrowser.removeTab(tab, { animate: false, skipSessionStore: true });
  }
});
