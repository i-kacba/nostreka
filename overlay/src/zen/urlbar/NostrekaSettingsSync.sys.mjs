// SPDX-License-Identifier: MPL-2.0
import { BrowserWindowTracker } from "resource:///modules/BrowserWindowTracker.sys.mjs";
import { CustomKeys } from "moz-src:///browser/components/customkeys/CustomKeys.sys.mjs";
import { ZenKeyboardShortcuts } from "resource:///modules/zen/kbs/ZenKeyboardShortcuts.sys.mjs";
import { canonicalJSON } from "resource:///modules/zen/ZenSpacesSyncModel.sys.mjs";
import { chooseLanguage, languageChoice } from "./NostrekaLanguage.sys.mjs";

// No preference branches or arbitrary strings. Both directions use the same
// list. A default is null, distinct from false and from an unassigned key ({}).
const layout = ["zen.view.use-single-toolbar", "zen.view.sidebar-expanded"];
const booleans = [
  ...layout, "zen.tabs.vertical.right-side",
  "zen.tabs.show-newtab-vertical", "zen.view.show-newtab-button-top", "zen.browser-toolbar.tint-from-page",
  "zen.view.compact.toolbar-flash-popup", "zen.workspaces.continue-where-left-off",
  "zen.tabs.ctrl-tab.ignore-pending-tabs", "zen.tabs.ctrl-tab.ignore-essential-tabs",
  "zen.tabs.select-recently-used-on-close", "zen.tabs.close-on-back-with-no-history",
  "zen.pinned-tab-manager.restore-pinned-tabs-to-pinned-url", "zen.glance.open-essential-external-links",
  "zen.urlbar.site-search.space-key", "browser.tabs.loadInBackground", "browser.tabs.warnOnClose",
];
const appearance = "layout.css.prefers-color-scheme.content-override";
const topics = ["nostreka-shortcuts-changed", "nostreka-language-changed"];
const same = (a, b) => canonicalJSON(a) === canonicalJSON(b);

export function observeSettings(changed) {
  const notify = () => changed("settings");
  for (const name of [...booleans, appearance]) Services.prefs.addObserver(name, notify);
  for (const topic of topics) Services.obs.addObserver(notify, topic);
  return () => {
    for (const name of [...booleans, appearance]) Services.prefs.removeObserver(name, notify);
    for (const topic of topics) Services.obs.removeObserver(notify, topic);
  };
}

function binding(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { key, keycode, modifiers, "zen-website-conflict": conflict } = value;
  if (!Object.keys(value).length) return true;
  if (Object.keys(value).some(k => !["key", "keycode", "modifiers", "zen-website-conflict"].includes(k))) return false;
  if (conflict !== undefined && !["zen", "website", "ask"].includes(conflict)) return false;
  if (modifiers !== undefined && (typeof modifiers !== "string" ||
      !/^(?:accel|control|alt|shift|meta)(?:,(?:accel|control|alt|shift|meta)){0,4}$/.test(modifiers))) return false;
  if (keycode !== undefined) return key === undefined && typeof keycode === "string" && /^VK_[A-Z0-9_]{1,32}$/.test(keycode);
  return typeof key === "string" && [...key].length === 1 && !!modifiers && modifiers !== "shift";
}

export async function settingsCollector() {
  const win = BrowserWindowTracker.getTopWindow({ private: false });
  if (!win) throw new Error("No normal window");
  const groups = await ZenKeyboardShortcuts.getShortcuts(win);
  // Use only commands offered by the editor. A system shortcut on macOS
  // overrides the browser's binding and belongs to that computer alone.
  const ids = groups.flatMap(group => group.keys.filter(k => !k.internal && !k.systemAssigned).map(k => k.id));
  // Looking up the editor's list is asynchronous. Reading and applying the
  // values remain synchronous so a local edit cannot slip into our baseline.
  return () => collectSettings(ids);
}

function collectSettings(ids) {
  const current = {};
  for (const id of ids) {
    const value = CustomKeys.customization(id);
    if (value === undefined || binding(value)) current["key:" + id] = value ?? null;
  }
  const { prefs } = Services;
  for (const name of booleans) {
    if (!prefs.prefIsLocked(name)) current[name] = prefs.prefHasUserValue(name) ? prefs.getBoolPref(name) : null;
  }
  if (layout.some(name => !Object.hasOwn(current, name))) {
    for (const name of layout) delete current[name];
  }
  if (!prefs.prefIsLocked(appearance)) {
    const value = prefs.prefHasUserValue(appearance) ? prefs.getIntPref(appearance) : null;
    if ([null, 0, 1, 2].includes(value)) current[appearance] = value;
  }
  if (!prefs.prefIsLocked("intl.locale.requested")) current.language = languageChoice() === "system" ? null : languageChoice();
  return current;
}

// A joining browser contributes only customizations that nobody has shared.
// Thereafter merge edits per preference or command. Keep explicit resets and
// leave newer clients' fields alone, including shortcuts absent on this OS.
export function mergeSettings(base, current, shared) {
  const merged = { ...shared };
  // The layout picker writes two prefs. A default is part of the choice, even on first sync.
  if (layout.every(name => Object.hasOwn(current, name))) {
    const known = layout.some(name => Object.hasOwn(shared, name));
    const changed = layout.every(name => Object.hasOwn(base, name))
      ? layout.some(name => current[name] !== base[name])
      : !known && layout.some(name => current[name] !== null);
    if (changed || known) {
      for (const name of layout) merged[name] = changed ? current[name] : shared[name] ?? null;
    }
  }
  for (const [name, value] of Object.entries(current)) {
    if (layout.includes(name)) continue;
    if (Object.hasOwn(base, name) ? !same(base[name], value) : value !== null && !Object.hasOwn(shared, name)) {
      merged[name] = value;
    }
  }
  return merged;
}

export function applySettings(current, merged) {
  const { prefs } = Services;
  for (const [name, before] of Object.entries(current)) {
    const value = merged[name];
    if (value === undefined || same(before, value)) continue;
    if (name.startsWith("key:")) {
      const id = name.slice(4);
      if (value === null) CustomKeys.resetKey(id);
      else if (binding(value)) CustomKeys.changeKey(id, { "zen-website-conflict": null, ...value });
    } else if (name === "language") {
      if ([null, "pl", "en"].includes(value)) chooseLanguage(value ?? "system");
    } else if (value === null) prefs.clearUserPref(name);
    else if (name === appearance) {
      if ([0, 1, 2].includes(value)) prefs.setIntPref(name, value);
    } else if (typeof value === "boolean") prefs.setBoolPref(name, value);
  }
}
