// SPDX-License-Identifier: MPL-2.0
// Spaces and web UI scenarios (N05b): S3 to S5 on a clean copy, and proof that each one
// fails on a web UI with a deliberate bug, applied to the product source with --overlay.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runConversationSuite, startStandaloneNostreka } from "../kottos/conversation.mjs";
import { FIXTURE } from "../kottos/nostreka.mjs";
import { inspectWorktreeChanges } from "../kottos/overlay.mjs";
import { launchBrowser, loadPlaywright, resolveChromiumExecutable } from "../kottos/playwright.mjs";
import { assertOnlySpace, runScenarioS3, runScenarioS4, runScenarioS5 } from "../kottos/spaces.mjs";
import { makeOverlayWorktree } from "./fixtures/kottos-worktree.mjs";

const packageDir = process.env.NOSTREKA_AI_PACKAGE;
const skip = !packageDir ? "Set NOSTREKA_AI_PACKAGE to an unpacked package."
  : await loadPlaywright().then(({ chromium }) => !resolveChromiumExecutable(chromium) && "No Chromium browser found.", error => error.message);
const options = { skip, timeout: 180_000 };

function tempDir(t, name) {
  const dir = mkdtempSync(join(tmpdir(), `kottos-n05b-${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function assertEvidence(dir, screenshot) {
  for (const file of [`${screenshot.slice(0, 2)}-trace.zip`, screenshot]) assert.ok(existsSync(join(dir, file)), `${file} is missing.`);
}

test("a Space is told apart from one whose name starts the same", () => {
  const [alfa, bis] = FIXTURE;
  assertOnlySpace("Sprawdzić raport Alfa\nalfa\nnotatki.md", alfa, "unit");
  assertOnlySpace("Sprawdzić raport Alfa-bis\nalfa-bis\nnotatki.md", bis, "unit");
  assert.throws(() => assertOnlySpace("alfa\nalfa-bis", alfa, "unit"), /S3 \(unit\): Projekt Alfa shows data of another Space/);
  assert.throws(() => assertOnlySpace("Sprawdzić raport Alfa-bis\nSprawdzić raport Alfa", bis, "unit"), /Projekt Alfa-bis shows data/);
});

test("S3, S4 and S5 pass on a clean copy and save traces and screenshots", options, async t => {
  const artifactsDir = tempDir(t, "art");
  const { results } = await runConversationSuite({ scenarios: ["s3", "s4", "s5"], packageDir, artifactsDir });
  assert.deepEqual(results.map(({ scenario, ok }) => [scenario, ok]), [["S3", true], ["S4", true], ["S5", true]]);
  assertEvidence(artifactsDir, "s3-after-switch.png");
  assertEvidence(artifactsDir, "s4-after-reload.png");
  assertEvidence(artifactsDir, "s5-after-reload.png");
});

const BUGS = [
  { name: "S3 fails when documents are remembered by name alone", run: runScenarioS3, screenshot: "s3-after-switch.png",
    file: "client/view/document.jsx", right: 'const file = await request("spaceFilesRead", { path: name, revisionId });',
    wrong: 'const file = (globalThis.readDocuments ??= {})[name] ??= await request("spaceFilesRead", { path: name, revisionId });',
    failure: /S3 \(after switching\): notatki\.md of Projekt Alfa-bis has the wrong content/ },
  { name: "S4 fails when Save only looks successful", run: runScenarioS4, screenshot: "s4-after-reload.png",
    file: "client/view/space-editor.jsx", right: 'const result = await request("spaceFilesWrite", { path, text, baseRevisionId });',
    wrong: "const result = { ...file };", failure: /S4 \(after reload\): the saved edit is missing/ },
  { name: "S5 fails when the form is wider than the screen", run: runScenarioS5, screenshot: "s5-after-reload.png",
    file: "client/view/space-home.css", right: ".new-space-task label {",
    wrong: ".new-space-task { min-width: 520px; }\n.new-space-task label {", failure: /S5: Create task is outside the 390×844 screen/ },
];

// Every bug gets a copy of its own, so a failure has one cause.
test("deliberate bugs in the web UI", { ...options, concurrency: true }, async t => {
  await Promise.all(BUGS.map(({ name, run, screenshot, file, right, wrong, failure }) => t.test(name, async t => {
    const overlay = makeOverlayWorktree(tempDir(t, "wt"), packageDir);
    try { inspectWorktreeChanges(overlay, packageDir); } catch (error) {
      if (error.code !== "full_build_required") throw error;
      return t.skip("NOSTREKA_AI_PACKAGE was built from other sources.");
    }
    const source = readFileSync(join(overlay, file), "utf8");
    assert.equal(source.split(right).length, 2, `${file} no longer contains the line that this test breaks.`);
    writeFileSync(join(overlay, file), source.replace(right, () => wrong));

    const artifactsDir = tempDir(t, "art");
    const instance = await startStandaloneNostreka({ data: tempDir(t, "data"), packageDir, overlay });
    try {
      const browser = await launchBrowser();
      try {
        await assert.rejects(run({ browser, origin: instance.origin, data: instance.data, packageDir, artifactsDir }), failure);
      } finally { await browser.close(); }
    } finally { await instance.stop(); }
    assertEvidence(artifactsDir, screenshot);
  })));
});
