// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { acceptPromptLinks, retryPromptLinks, takePromptLinks } from "../overlay/src/zen/urlbar/NostrekaLinks.sys.mjs";

const command = (...list) => ({ list, get length() { return list.length; }, getArgument: i => list[i],
  removeArguments: (from, to) => list.splice(from, to - from + 1) });
const link = (prompt, rest = "") => "nostreka://new?prompt=" + encodeURIComponent(prompt) + rest;

// A crash report clicked while the browser is closed must not open as a page or get lost before the first window.
test("a prompt waits for the first window and leaves other addresses alone", () => {
  const start = command("https://example.org", link("Why did grim & co crash?\n\"100%\" #1", "&computer=this"),
    "nostreka://oauth/callback?code=1", "https://example.org/?u=" + link("x"));
  assert.equal(takePromptLinks(start), false);
  assert.deepEqual(start.list, ["https://example.org", "nostreka://oauth/callback?code=1", "https://example.org/?u=" + link("x")]);
  const opened = [];
  let ready = false;
  acceptPromptLinks(links => { if (ready) opened.push(...links.splice(0)); return true; });
  assert.deepEqual(opened, []);
  ready = true;
  retryPromptLinks();
  assert.deepEqual(opened, [{ prompt: "Why did grim & co crash?\n\"100%\" #1", here: true }]);
  assert.equal(takePromptLinks(command("nostreka://new?computer=other")), true);
  assert.deepEqual(opened[1], { prompt: "", here: false });
  assert.equal(takePromptLinks(command("https://example.org")), false);
});

// The person reviews what they see. A model would also read the hidden part.
test("a prompt loses the characters that its reader can't see", () => {
  let prompt;
  acceptPromptLinks(links => { prompt = links.pop()?.prompt; return true; });
  takePromptLinks(command(link("a\u200Bb\u{E0041}\u202E 👩‍💻 👩🏽‍💻\u200Dc\r\nżółć")));
  assert.equal(prompt, "ab 👩‍💻 👩🏽‍💻c\nżółć");
});

test("a personal host still starting does not hide this computer on Connect", () => {
  const chrome = readFileSync(new URL("../overlay/src/zen/urlbar/Nostreka.sys.mjs", import.meta.url), "utf8");
  const win = { focus() {} };
  const host = { enabled: true, ready: false };
  const other = { ready: true, routeId: "other" };
  const local = { ready: false, routeId: "local" };
  const opened = [];
  const open = runInNewContext(chrome.match(/^let promptTimer[\s\S]*?^}/m)[0] + "\nopenPrompts", {
    BrowserWindowTracker: { orderedWindows: [win] }, windows: new Set([win]), host,
    allHosts: () => [host, other, local], defaultHost: () => other, sync: { hasLocalHost: id => id === "local" },
    canDraft: owner => owner?.ready && !owner.denied, setTimeout: () => 1, clearTimeout() {}, maxPrompt: 8000,
    async openDraft(win, text, selection, space, owner) { opened.push([text, owner]); }, unavailable: assert.fail,
  });
  const links = [{ prompt: "żółć & 1", here: true }];
  open(links);
  assert.equal(opened.length, 0);
  local.ready = true;
  open(links);
  assert.deepEqual(opened, [["żółć & 1", local]]);
  local.loopback = true;
  open([{ prompt: "", here: true }, { prompt: "ordinary", here: false }]);
  assert.deepEqual(opened.slice(1), [["", local], ["ordinary", other]]);
});
