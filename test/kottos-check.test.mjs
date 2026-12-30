// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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

test("an unreadable change still leaves both reports and claims no coverage", async t => {
  const dir = repository(tempDir(t, "git"), { "a.txt": "a" });
  const artifacts = join(tempDir(t, "art"), "report");
  const { status, stdout } = spawnSync(process.execPath, [new URL("../kottos/check.mjs", import.meta.url).pathname,
    "--source", dir, "--artifacts", artifacts], { encoding: "utf8" });
  assert.equal(status, 1);
  const report = JSON.parse(readFileSync(join(artifacts, "report.json"), "utf8"));
  assert.deepEqual([report.result, report.coverage, report.scenarios], ["error", null, []]);
  assert.match(report.error, /Cannot compare with origin\/main/);
  assert.equal(readFileSync(join(artifacts, "report.md"), "utf8") + "\n", stdout);
  assert.match(stdout, /Cannot compare with origin\/main/);

  const interrupted = await checkChange({ source: dir, base: "main", artifactsDir: artifacts, signal: AbortSignal.abort(new Error("Interrupted by SIGINT.")) });
  assert.deepEqual([interrupted.result, interrupted.error, interrupted.coverage], ["interrupted", "Interrupted by SIGINT.", null]);
});

// Checks a change of one file on the package under test, which takes the place of the earlier test package.
async function checkWebChange(t, file, css) {
  const dir = makeOverlayWorktree(tempDir(t, "wt"), packageDir);
  try { inspectWorktreeChanges(dir, packageDir); } catch (error) {
    if (error.code !== "full_build_required") throw error;
    return t.skip("NOSTREKA_AI_PACKAGE was built from other sources.");
  }
  git(dir, "init", "-q", "-b", "main");
  write(dir, ".git/info/exclude", "client/node_modules\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  write(dir, file, readFileSync(join(dir, file), "utf8") + css);
  const artifactsDir = tempDir(t, "art");
  // A release from other sources, so the check has to go on to the test package.
  const releaseDir = tempDir(t, "release");
  write(releaseDir, "nostreka-ai/inputs.sha256", `${"0".repeat(64)}  tet/main.mjs\n`);
  return checkChange({ source: dir, base: "main", artifactsDir, releaseDir, testPackage: packageDir });
}

test("web changes run on an overlay", { skip, timeout: 240_000, concurrency: true }, t => Promise.all([
  t.test("a failed scenario doesn't hide the others", async t => {
    const report = await checkWebChange(t, "client/view/space-home.css", "\n.new-space-task { min-width: 520px; }\n");
    if (!report) return;
    assert.deepEqual([report.result, report.build_mode], ["failed", "overlay"], report.error);
    assert.deepEqual(report.package.overlay_files, ["client/view/space-home.css"]);
    assert.deepEqual(report.scenarios.map(({ id, result }) => [id, result]), [["S3", "passed"], ["S4", "passed"], ["S5", "failed"]]);
    assert.match(report.scenarios[2].error, /outside the 390×844 screen/);
    assert.ok(existsSync(join(report.artifacts, "s5-trace.zip")));
  }),
  t.test("also when inputs.sha256 lacks the only changed file", async t => {
    const file = "overlay/src/zen/tabs/nostreka-tet.css";
    const report = await checkWebChange(t, file, "\n.new-space-task { min-width: 520px; }\n");
    if (!report) return;
    assert.equal(report.build_mode, "overlay", report.error);
    assert.ok(report.package.unverified_files.includes(file));
    // The rule in this file breaks S5, so the change really was in the copy.
    assert.deepEqual(report.scenarios.map(({ id, result }) => [id, result]),
      [["S1", "passed"], ["S2", "passed"], ["S3", "passed"], ["S4", "passed"], ["S5", "failed"]]);
  }),
]));
