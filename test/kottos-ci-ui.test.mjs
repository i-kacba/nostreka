// SPDX-License-Identifier: MPL-2.0
// Tests for the Kottos CI UI runner (N13): required scenario enforcement, retry/flakiness tracking,
// failure reporting, interruption cleanup, and GitHub Actions workflow constraints.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  formatCiReport,
  formatGithubAnnotations,
  parseCliArgs,
  REQUIRED_SCENARIOS,
  runCiUiSuite,
} from "../kottos/ci-ui.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const ciUiScript = fileURLToPath(new URL("../kottos/ci-ui.mjs", import.meta.url));
const ciWorkflowPath = join(repoRoot, ".github/workflows/ci.yml");

function tempDir(t, name) {
  const dir = mkdtempSync(join(tmpdir(), `kottos-n13-${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeDeps({ onScenario, onStart } = {}) {
  const state = { browserClosed: false, stopped: false, dataDir: null, calls: [] };
  return {
    state,
    deps: {
      async launchBrowser() {
        return { async close() { state.browserClosed = true; } };
      },
      async startStandaloneNostreka({ data, signal }) {
        signal?.throwIfAborted();
        state.dataDir = data;
        if (onStart) await onStart({ data, signal });
        return {
          origin: "http://127.0.0.1:43210",
          data,
          release: { build: 2185, commit: "a".repeat(40) },
          async stop() { state.stopped = true; },
        };
      },
      async runConversationSuite({ scenarios, artifactsDir, signal }) {
        signal?.throwIfAborted();
        const id = scenarios[0].toLowerCase();
        state.calls.push(id);
        if (onScenario) await onScenario({ id, artifactsDir, signal });
      },
    },
  };
}

test("parseCliArgs parses defaults and options", () => {
  const def = parseCliArgs([]);
  assert.equal(def.help, false);
  assert.deepEqual(def.scenarios, REQUIRED_SCENARIOS);
  assert.equal(def.retries, 0);
  assert.equal(def.requireAll, true);
  assert.equal(def.blocking, false);
  assert.equal(def.annotations, false);

  const custom = parseCliArgs([
    "--package", "/tmp/pkg",
    "--artifacts", "/tmp/art",
    "--retries", "2",
    "--scenario", "s1,s5",
    "--no-require-all",
    "--summary", "/tmp/summary.md",
    "--annotations",
  ]);
  assert.equal(custom.packageDir, "/tmp/pkg");
  assert.equal(custom.artifactsDir, "/tmp/art");
  assert.equal(custom.retries, 2);
  assert.deepEqual(custom.scenarios, ["s1", "s5"]);
  assert.equal(custom.requireAll, false);
  assert.equal(custom.summaryPath, "/tmp/summary.md");
  assert.equal(custom.annotations, true);

  assert.equal(Number.isNaN(parseCliArgs(["--retries", ""]).retries), true);
  assert.equal(Number.isNaN(parseCliArgs(["--retries=-1"]).retries), true);
});

test("omitted scenarios fail instead of silently passing", async t => {
  const pkg = tempDir(t, "pkg");
  const art = tempDir(t, "art");
  const report = await runCiUiSuite({
    packageDir: pkg,
    artifactsDir: art,
    scenarios: ["s1", "s2"],
    requireAll: true,
  });
  assert.equal(report.result, "error");
  assert.match(report.error, /Required UI scenarios were omitted: S3, S4, S5/);
  assert.equal(report.counts.not_run, 2);
  const annotations = formatGithubAnnotations(report);
  assert.equal(annotations.length, 1);
  assert.match(annotations[0], /^::error title=Kottos UI tests error \(non-blocking\)::/);
});

test("missing Playwright or Chromium is reported as error, never skipped green", async t => {
  const pkg = tempDir(t, "pkg");
  const art = tempDir(t, "art");
  const report = await runCiUiSuite({
    packageDir: pkg,
    artifactsDir: art,
    deps: {
      async launchBrowser() {
        throw new Error('Playwright is not installed. Run "npm --prefix kottos ci".');
      },
    },
  });
  assert.equal(report.result, "error");
  assert.match(report.error, /Playwright is not installed/);
  assert.equal(report.counts.not_run, 5);
  const md = formatCiReport(report);
  assert.match(md, /## Kottos UI tests: ERROR \(non-blocking\)/);
  assert.match(md, /S1, S2, S3, S4, S5 \(treated as failure\)/);
});

test("all five scenarios pass, record timings and clean up", async t => {
  const pkg = tempDir(t, "pkg");
  const art = tempDir(t, "art");
  const { state, deps } = fakeDeps();
  const report = await runCiUiSuite({
    packageDir: pkg,
    artifactsDir: art,
    retries: 1,
    env: {
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_REF_NAME: "123/merge",
      GITHUB_SHA: "0123456789abcdef0123456789abcdef01234567",
      GITHUB_RUN_ID: "999",
    },
    deps,
  });
  assert.equal(report.result, "passed");
  assert.deepEqual(state.calls, ["s1", "s2", "s3", "s4", "s5"]);
  assert.equal(state.browserClosed, true);
  assert.equal(state.stopped, true);
  assert.equal(existsSync(state.dataDir), false);
  assert.deepEqual(report.counts, { total: 5, passed: 5, failed: 0, flaky: 0, not_run: 0, interrupted: 0 });
  assert.equal(report.ci.event, "pull_request");
  assert.deepEqual(formatGithubAnnotations(report), []);
  const md = formatCiReport(report);
  assert.match(md, /## Kottos UI tests: PASSED \(non-blocking\)/);
  assert.match(md, /Passed: \*\*5\/5\*\*/);
});

test("flaky scenario retries, preserves attempt-1 artifacts and emits a warning annotation", async t => {
  const pkg = tempDir(t, "pkg");
  const art = tempDir(t, "art");
  let s3Attempts = 0;
  const { deps } = fakeDeps({
    onScenario({ id, artifactsDir }) {
      if (id === "s3") {
        s3Attempts++;
        writeFileSync(join(artifactsDir, "s3-trace.zip"), `PK attempt-${s3Attempts}`);
        writeFileSync(join(artifactsDir, "s3-after-reload.png"), `png-${s3Attempts}`);
        if (s3Attempts === 1) throw new Error("S3: transient timeout");
      }
    },
  });
  const report = await runCiUiSuite({ packageDir: pkg, artifactsDir: art, retries: 1, deps });
  assert.equal(report.result, "passed");
  assert.deepEqual(report.counts, { total: 5, passed: 5, failed: 0, flaky: 1, not_run: 0, interrupted: 0 });
  const s3 = report.scenarios.find(s => s.id === "S3");
  assert.equal(s3.flaky, true);
  assert.equal(s3.attempts, 2);
  assert.match(s3.first_error, /transient timeout/);
  assert.equal(readFileSync(join(art, "attempts/attempt-1/s3-trace.zip"), "utf8"), "PK attempt-1");
  assert.equal(readFileSync(join(art, "s3-trace.zip"), "utf8"), "PK attempt-2");
  const md = formatCiReport(report);
  assert.match(md, /PASSED WITH FLAKES \(non-blocking\)/);
  assert.match(md, /### Flaky scenarios/);
  const annotations = formatGithubAnnotations(report);
  assert.equal(annotations.length, 1);
  assert.match(annotations[0], /^::warning title=Kottos UI tests flaky \(non-blocking\)::/);
});

test("persistent regression fails after retries without hiding remaining scenarios", async t => {
  const pkg = tempDir(t, "pkg");
  const art = tempDir(t, "art");
  const { state, deps } = fakeDeps({
    onScenario({ id }) {
      if (id === "s2") throw new Error("S2 (after Stop): content grew after Stop!");
    },
  });
  const report = await runCiUiSuite({ packageDir: pkg, artifactsDir: art, retries: 1, deps });
  assert.equal(report.result, "failed");
  assert.deepEqual(state.calls, ["s1", "s2", "s2", "s3", "s4", "s5"]);
  assert.equal(state.stopped, true);
  assert.equal(existsSync(state.dataDir), false);
  assert.deepEqual(report.counts, { total: 5, passed: 4, failed: 1, flaky: 0, not_run: 0, interrupted: 0 });
  const s2 = report.scenarios.find(s => s.id === "S2");
  assert.equal(s2.result, "failed");
  assert.equal(s2.flaky, false);
  assert.equal(s2.attempts, 2);
  const annotations = formatGithubAnnotations(report);
  assert.equal(annotations.length, 2);
  assert.match(annotations[0], /^::error title=Kottos UI tests failed \(non-blocking\)::/);
  assert.match(annotations[1], /^::error title=Kottos S2 failed::S2 \(after Stop\): content grew after Stop!/);
});

test("interruption stops Nostreka, removes temp data and records unfinished scenarios", async t => {
  const pkg = tempDir(t, "pkg");
  const art = tempDir(t, "art");
  const controller = new AbortController();
  const { state, deps } = fakeDeps({
    onScenario({ id }) {
      if (id === "s2") {
        controller.abort(new Error("Interrupted by SIGTERM."));
        throw new Error("aborted");
      }
    },
  });
  const report = await runCiUiSuite({
    packageDir: pkg,
    artifactsDir: art,
    signal: controller.signal,
    deps,
  });
  assert.equal(report.result, "interrupted");
  assert.match(report.error, /Interrupted by SIGTERM/);
  assert.equal(state.stopped, true);
  assert.equal(existsSync(state.dataDir), false);
  assert.equal(report.counts.passed, 1);
  assert.equal(report.counts.interrupted, 1);
  assert.equal(report.counts.not_run, 3);
});

test("CLI writes report.json, report.md, summary and annotations on failure", t => {
  const dir = tempDir(t, "cli");
  const art = join(dir, "artifacts");
  const summary = join(dir, "summary.md");
  const res = spawnSync(process.execPath, [
    ciUiScript,
    "--package", join(dir, "missing-pkg"),
    "--artifacts", art,
    "--summary", summary,
    "--annotations",
  ], { encoding: "utf8" });
  assert.equal(res.status, 1);
  const json = JSON.parse(readFileSync(join(art, "report.json"), "utf8"));
  assert.equal(json.result, "error");
  assert.match(json.error, /does not exist/);
  const md = readFileSync(join(art, "report.md"), "utf8");
  assert.match(md, /## Kottos UI tests: ERROR \(non-blocking\)/);
  assert.equal(readFileSync(summary, "utf8"), md + "\n");
  assert.match(res.stdout, /::error title=Kottos UI tests error \(non-blocking\)::/);
});

test("GitHub Actions ci.yml ui-tests job is public-runner, secret-free, non-blocking and requires S1-S5", () => {
  const yml = readFileSync(ciWorkflowPath, "utf8");

  const uploadStart = yml.indexOf("      - name: Upload Linux AI package for UI tests\n");
  assert.ok(uploadStart > 0, "Expected Upload Linux AI package for UI tests step in linux-x64");
  const nextStep = yml.indexOf("\n      - name:", uploadStart + 1);
  const uploadStep = nextStep > 0 ? yml.slice(uploadStart, nextStep) : yml.slice(uploadStart);
  assert.match(uploadStep, /^\s+continue-on-error:\s*true$/m, "UI package upload in linux-x64 must be non-blocking");

  const start = yml.indexOf("\n  ui-tests:\n");
  assert.ok(start > 0, "Expected ui-tests job in .github/workflows/ci.yml");
  const section = yml.slice(start);
  const stepsStart = section.indexOf("\n    steps:\n");
  assert.ok(stepsStart > 0, "Expected steps block in ui-tests job");
  const jobHeader = section.slice(0, stepsStart);

  assert.match(jobHeader, /^\s+runs-on:\s*ubuntu-latest$/m);
  assert.match(jobHeader, /^\s+continue-on-error:\s*true$/m, "ui-tests job must be non-blocking at job level");
  assert.doesNotMatch(section, /self-hosted|secrets\.|pull_request_target/);
  assert.match(section, /persist-credentials:\s*false/);
  assert.match(section, /node kottos\/ci-ui\.mjs/);
  assert.match(section, /--require-all/);
  assert.match(section, /--summary "\$GITHUB_STEP_SUMMARY"/);
  assert.match(section, /--annotations/);
  assert.match(section, /name:\s*kottos-ui-report/);
  assert.match(section, /if:\s*always\(\)/);
});
