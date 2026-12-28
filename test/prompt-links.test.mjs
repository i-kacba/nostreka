// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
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
