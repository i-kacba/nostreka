// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { checkChange, formatReport, planCheck, readChange } from "../kottos/check.mjs";
import { inspectWorktreeChanges } from "../kottos/overlay.mjs";
import { loadPlaywright, resolveChromiumExecutable } from "../kottos/playwright.mjs";
import { makeOverlayWorktree } from "./fixtures/kottos-worktree.mjs";

const packageDir = process.env.NOSTREKA_AI_PACKAGE;
const skip = !packageDir ? "Set NOSTREKA_AI_PACKAGE to an unpacked package."
  : await loadPlaywright().then(({ chromium }) => !resolveChromiumExecutable(chromium) && "No Chromium browser found.", error => error.message);

function tempDir(t, name) {
  const dir = mkdtempSync(join(tmpdir(), `kottos-n12-${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const git = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });

function write(dir, file, text) {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
}

function repository(dir, files) {
  git(dir, "init", "-q", "-b", "main");
  for (const [file, text] of Object.entries(files)) write(dir, file, text);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  return dir;
}

const summary = files => {
  const { coverage, scenarios, uncovered_areas } = planCheck(files);
  return { coverage, scenarios: scenarios.join(" "), uncovered: uncovered_areas.join(", ") };
};

test("the changed files choose the scenarios and the coverage", () => {
  assert.deepEqual(summary(["client/view/task-create.js", "test/space-page.test.mjs"]), { coverage: "covered_full", scenarios: "s5", uncovered: "" });
  assert.deepEqual(summary(["client/view/conversation.jsx", "client/view/usage.js"]),
    { coverage: "covered_partial", scenarios: "s1 s2", uncovered: "other views of the web app" });
  assert.deepEqual(summary(["tet/space-files.mjs"]), { coverage: "covered_partial", scenarios: "s3 s4", uncovered: "mobile" });
  assert.deepEqual(summary(["client/view/view.css"]), { coverage: "covered_partial", scenarios: "s1 s2 s3 s4 s5", uncovered: "" });
  assert.deepEqual(summary(["connect/pair.mjs"]), { coverage: "uncovered", scenarios: "", uncovered: "Connect and pairing, mobile" });
  assert.deepEqual(summary(["docs/a.html", "README.md"]), { coverage: "not_needed", scenarios: "", uncovered: "" });
  assert.deepEqual(summary(["brand-new/thing.mjs"]), { coverage: "uncovered", scenarios: "", uncovered: "files without a rule in kottos/check.mjs" });
});

test("the author can add an area that the files don't show", () => {
  const { coverage, uncovered_areas } = planCheck(["client/view/task-create.js"], { uncovered: ["mobile"] });
  assert.deepEqual([coverage, uncovered_areas], ["covered_partial", ["mobile"]]);
});

test("the change has committed, uncommitted, new and deleted files, but no newer ones of the base", async t => {
  const dir = repository(tempDir(t, "git"), { "a.txt": "a", "b.txt": "b", "c.txt": "c", ".gitignore": "ignored\n" });
  git(dir, "checkout", "-qb", "work");
  write(dir, "a.txt", "changed");
  git(dir, "commit", "-qam", "work");
  git(dir, "checkout", "-q", "main");
  write(dir, "newer.txt", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "newer");
  git(dir, "checkout", "-q", "work");
  write(dir, "b.txt", "changed");
  rmSync(join(dir, "c.txt"));
  write(dir, "zażółć new.txt", "new");
  write(dir, "ignored", "no");
  const change = await readChange(dir, "main");
  assert.deepEqual(change.files, ["a.txt", "b.txt", "c.txt", "zażółć new.txt"]);
  assert.equal(change.uncommitted, true);
  await assert.rejects(readChange(dir, "missing"), /Cannot compare with missing\..*--base/s);
});

test("a change without a scenario runs nothing and says so", async t => {
  const dir = repository(tempDir(t, "git"), { "connect/pair.mjs": "1" });
  write(dir, "connect/pair.mjs", "2");
  const report = await checkChange({ source: dir, base: "main", artifactsDir: dir });
  assert.deepEqual([report.result, report.build_mode, report.scenarios], ["uncovered", null, []]);
  const text = formatReport(report);
  assert.match(text, /Nothing was run\. No scenario covers this change\./);
  assert.match(text, /No scenario: Connect and pairing \(`connect\/pair\.mjs`\)/);
});

test("a web change runs on an overlay and a failed scenario doesn't hide the others", { skip, timeout: 180_000 }, async t => {
  const dir = makeOverlayWorktree(tempDir(t, "wt"), packageDir);
  try { inspectWorktreeChanges(dir, packageDir); } catch (error) {
    if (error.code !== "full_build_required") throw error;
    return t.skip("NOSTREKA_AI_PACKAGE was built from other sources.");
  }
  git(dir, "init", "-q", "-b", "main");
  write(dir, ".git/info/exclude", "client/node_modules\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  const css = "client/view/space-home.css";
  write(dir, css, readFileSync(join(dir, css), "utf8") + "\n.new-space-task { min-width: 520px; }\n");

  const artifactsDir = tempDir(t, "art");
  // A release from other sources, so the check has to go on to the earlier test package.
  const releaseDir = tempDir(t, "release");
  write(releaseDir, "nostreka-ai/inputs.sha256", `${"0".repeat(64)}  tet/main.mjs\n`);
  const report = await checkChange({ source: dir, base: "main", artifactsDir, releaseDir, testPackage: packageDir });
  assert.deepEqual([report.result, report.build_mode], ["failed", "overlay"], report.error);
  assert.deepEqual(report.package.overlay_files, [css]);
  assert.deepEqual(report.scenarios.map(({ id, result }) => [id, result]), [["S3", "passed"], ["S4", "passed"], ["S5", "failed"]]);
  assert.match(report.scenarios[2].error, /outside the 390×844 screen/);
  assert.ok(existsSync(join(artifactsDir, "s5-trace.zip")));
});
