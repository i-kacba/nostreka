// SPDX-License-Identifier: MPL-2.0

"use strict";

// Our sections name groups that belong to Firefox and Zen. An update that renames one would leave a gap here.
add_task(async function test_every_section_has_its_settings() {
  await BrowserTestUtils.withNewTab("about:preferences", async browser => {
    const { contentWindow: win, contentDocument: doc } = browser;
    await win.gSearchResultsPane.initializeCategories();
    const choices = doc.querySelectorAll("#syncSettings input[role=switch]");
    Assert.deepEqual(Array.from(choices, input => input.id), ["tabsSwitch", "bookmarksSwitch", "historySwitch", "settingsSwitch"]);
    ok(!doc.getElementById("settingsSwitch").checked, "A new profile starts with settings sync off");
    const buttons = doc.querySelectorAll("#categories > moz-page-nav-button[view]:not(.hidden-category, [hidden])");
    Assert.greater(buttons.length, 18, "The page lists browser, AI and computer sections");
    for (const button of buttons) {
      const view = button.getAttribute("view");
      await win.gotoPref(view);
      const section = doc.querySelector(`#mainPrefPane > [data-category="${view}"]`);
      ok(BrowserTestUtils.isVisible(section), view + " opens");
      ok(button.textContent.trim(), view + " has a name");
      const missing = Array.from(section.querySelectorAll("setting-group")).filter(group => !group.config);
      Assert.deepEqual(missing.map(group => group.groupId), [], view + " has all of its groups");
    }
  });
});

add_task(async function test_old_address_opens_the_same_section() {
  const tab = gBrowser.addTrustedTab("chrome://browser/content/nostreka/settings.xhtml#providers");
  try {
    await TestUtils.waitForCondition(() => tab.linkedBrowser.currentURI.spec === "about:preferences#providers",
      "A tab saved before Settings moved opens the new page");
  } finally {
    BrowserTestUtils.removeTab(tab);
  }
});

// Firefox translates its own screens as soon as the preference changes, and ours would stay in the old language.
add_task(async function test_a_new_language_waits_for_the_restart() {
  const { chooseLanguage, languageChoice, languageNeedsRestart, polish } =
    ChromeUtils.importESModule("resource:///modules/NostrekaLanguage.sys.mjs");
  const before = languageChoice(), next = polish ? "en" : "pl";
  chooseLanguage(next);
  Assert.equal(languageChoice(), next, "Settings shows the choice");
  ok(languageNeedsRestart(), "Settings offers the restart");
  ok(!Services.prefs.prefHasUserValue("intl.locale.requested"), "The screens keep one language until then");
  chooseLanguage(before);
  ok(!languageNeedsRestart(), "Going back needs no restart");
});

add_task(async function test_portable_preferences_and_custom_keys() {
  const { settingsCollector, mergeSettings, applySettings, observeSettings } =
    ChromeUtils.importESModule("resource:///modules/NostrekaSettingsSync.sys.mjs");
  const { CustomKeys } = ChromeUtils.importESModule("moz-src:///browser/components/customkeys/CustomKeys.sys.mjs");
  const id = "nostreka-tet", key = "key:" + id;
  const side = "zen.tabs.vertical.right-side";
  const local = "nostreka.microphone";
  await SpecialPowers.pushPrefEnv({ set: [[local, "Device"]] });
  const collect = await settingsCollector();
  const before = collect();
  const changes = [];
  const stop = observeSettings(name => changes.push(name));
  try {
    ok(Object.hasOwn(before, key), "The shortcut is editable on this computer");
    ok(!Object.hasOwn(before, local), "Microphone selection stays local");
    const binding = { key: "M", modifiers: "accel,shift" };
    const value = !Services.prefs.getBoolPref(side, false);
    applySettings(before, { [key]: binding, [side]: value, [local]: null });
    const after = collect();
    Assert.deepEqual(after[key], binding);
    Assert.equal(after[side] ?? Services.prefs.getBoolPref(side), value);
    Assert.equal(Services.prefs.getStringPref(local), "Device");
    ok(changes.length >= 2 && changes.every(name => name === "settings"), "Both changes wake Settings");
    CustomKeys.clearKey(id);
    const cleared = collect();
    Assert.deepEqual(mergeSettings(after, cleared, {})[key], {}, "Removing a binding disables its command");
    CustomKeys.resetKey(id);
    Assert.equal(mergeSettings(cleared, collect(), {})[key], null, "Reset restores the platform default");
    applySettings(collect(), { [key]: { key: "Q", command: "other" }, [side]: "false" });
    Assert.equal(collect()[key], null, "Malformed bindings stay out of CustomKeys");
    Assert.equal(Services.prefs.getBoolPref(side), value, "The wrong preference type is ignored");
  } finally {
    stop();
    applySettings(collect(), before);
    await SpecialPowers.popPrefEnv();
  }
});
