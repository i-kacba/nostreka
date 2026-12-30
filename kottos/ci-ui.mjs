// SPDX-License-Identifier: MPL-2.0
// Runs the Kottos UI scenarios (S1–S5) for CI or local verification, recording duration,
// retries/flakiness, and failure diagnostics without ever silently skipping a scenario.
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { SCENARIO_NAMES } from "./check.mjs";
import { runConversationSuite, startStandaloneNostreka } from "./conversation.mjs";
import { launchBrowser } from "./playwright.mjs";

const defaultPackageDir = fileURLToPath(new URL(".release/nostreka-ai", import.meta.url));
export const REQUIRED_SCENARIOS = Object.keys(SCENARIO_NAMES);

const readable = error => stripVTControlCharacters(String(error?.message ?? error)).trim().slice(0, 4000);
const firstLine = text => String(text ?? "").split("\n")[0].trim();
const seconds = since => Math.round((Date.now() - since) / 100) / 10;

function readCiContext(env = process.env) {
  if (!env.GITHUB_ACTIONS) return null;
  const pick = key => env[key] || null;
  return {
    event: pick("GITHUB_EVENT_NAME"),
    ref: pick("GITHUB_REF_NAME") || pick("GITHUB_REF"),
    sha: pick("GITHUB_SHA"),
    run_id: pick("GITHUB_RUN_ID"),
    run_attempt: pick("GITHUB_RUN_ATTEMPT"),
    workflow: pick("GITHUB_WORKFLOW"),
    job: pick("GITHUB_JOB"),
  };
}

function archiveScenarioArtifacts(artifactsDir, scenarioId, attempt) {
  const prefix = `${scenarioId.toLowerCase()}-`;
  if (!existsSync(artifactsDir)) return;
  const files = readdirSync(artifactsDir).filter(name => name.startsWith(prefix) && (name.endsWith(".png") || name.endsWith("-trace.zip")));
  if (!files.length) return;
  const destDir = join(artifactsDir, "attempts", `attempt-${attempt}`);
  mkdirSync(destDir, { recursive: true });
  for (const name of files) {
    copyFileSync(join(artifactsDir, name), join(destDir, name));
  }
}

function summarizeCounts(scenarios) {
  const counts = { total: scenarios.length, passed: 0, failed: 0, flaky: 0, not_run: 0, interrupted: 0 };
  for (const s of scenarios) {
    if (s.result === "passed") {
      counts.passed++;
      if (s.flaky) counts.flaky++;
    } else if (s.result === "failed") {
      counts.failed++;
    } else if (s.result === "interrupted") {
      counts.interrupted++;
    } else {
      counts.not_run++;
    }
  }
  return counts;
}

/** Runs the UI scenarios against a packaged Nostreka instance and always returns a structured report. */
export async function runCiUiSuite({
  packageDir = defaultPackageDir,
  artifactsDir,
  overlay,
  scenarios = REQUIRED_SCENARIOS,
  retries = 0,
  requireAll = true,
  blocking = false,
  signal,
  env = process.env,
  deps = {},
} = {}) {
  const startedAtMs = Date.now();
  const started_at = new Date(startedAtMs).toISOString();
  const selected = scenarios.map(s => String(s).trim().toLowerCase()).filter(Boolean);
  const resolvedPkg = resolve(packageDir);
  const resolvedArtifacts = artifactsDir ? resolve(artifactsDir) : mkdtempSync(join(tmpdir(), "kottos-ci-ui-report-"));
  mkdirSync(resolvedArtifacts, { recursive: true });

  const unknown = selected.filter(id => !Object.hasOwn(SCENARIO_NAMES, id));
  const missing = requireAll ? REQUIRED_SCENARIOS.filter(id => !selected.includes(id)) : [];

  const report = {
    version: 1,
    result: null,
    blocking,
    started_at,
    finished_at: null,
    package_dir: resolvedPkg,
    package: null,
    retries,
    counts: null,
    timings_sec: {},
    scenarios: selected
      .filter(id => Object.hasOwn(SCENARIO_NAMES, id))
      .map(id => ({
        id: id.toUpperCase(),
        checks: SCENARIO_NAMES[id],
        result: "not_run",
        flaky: false,
        attempts: 0,
        seconds: null,
        attempts_detail: [],
        error: null,
        first_error: null,
      })),
    error: null,
    artifacts: resolvedArtifacts,
    ci: readCiContext(env),
  };

  const checkBrowser = deps.launchBrowser ?? launchBrowser;
  const startInstance = deps.startStandaloneNostreka ?? startStandaloneNostreka;
  const runSuite = deps.runConversationSuite ?? runConversationSuite;

  const finalize = () => {
    report.timings_sec.total = seconds(startedAtMs);
    report.finished_at = new Date().toISOString();
    report.counts = summarizeCounts(report.scenarios);
    return report;
  };

  if (unknown.length) {
    report.result = "error";
    report.error = `Unknown scenario(s): ${unknown.join(", ")}. Expected: ${REQUIRED_SCENARIOS.join(", ")}.`;
    return finalize();
  }
  if (!selected.length) {
    report.result = "error";
    report.error = "No scenarios selected; skipping UI scenarios is not allowed.";
    return finalize();
  }
  if (missing.length) {
    report.result = "error";
    report.error = `Required UI scenarios were omitted: ${missing.map(s => s.toUpperCase()).join(", ")}. Skipping scenarios is treated as a failure.`;
    return finalize();
  }
  if (!Number.isInteger(retries) || retries < 0) {
    report.result = "error";
    report.error = `Invalid --retries value: ${retries}. Expected a non-negative integer.`;
    return finalize();
  }
  if (!existsSync(resolvedPkg)) {
    report.result = "error";
    report.error = `Nostreka AI package directory does not exist: ${resolvedPkg}`;
    return finalize();
  }

  let data = null;
  let instance = null;
  try {
    signal?.throwIfAborted();
    const browserCheckStart = Date.now();
    const browser = await checkBrowser();
    await browser.close();
    report.timings_sec.browser_check = seconds(browserCheckStart);

    signal?.throwIfAborted();
    data = mkdtempSync(join(tmpdir(), "kottos-ci-ui-data-"));
    const startBegan = Date.now();
    instance = await startInstance({ data, packageDir: resolvedPkg, overlay, signal });
    report.timings_sec.start = seconds(startBegan);
    const { release, test_package: built, overlay: overlayInfo } = instance;
    report.package = {
      ...(built ? { test_revision: built.revision } : {}),
      ...(release ? { release_build: release.build ?? null, release_commit: release.commit ?? null } : {}),
      ...(overlayInfo ? { overlay_sha256: overlayInfo.sha256, overlay_files: overlayInfo.changed_files } : {}),
    };

    const scenariosStart = Date.now();
    const maxAttempts = retries + 1;
    for (const scenario of report.scenarios) {
      signal?.throwIfAborted();
      const scenarioStart = Date.now();
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        signal?.throwIfAborted();
        const attemptStart = Date.now();
        console.error(`${scenario.id} (attempt ${attempt}/${maxAttempts}): ${scenario.checks}`);
        try {
          await runSuite({
            scenarios: [scenario.id],
            origin: instance.origin,
            data: instance.data,
            packageDir: resolvedPkg,
            artifactsDir: resolvedArtifacts,
            signal,
          });
          const elapsed = seconds(attemptStart);
          scenario.attempts = attempt;
          scenario.attempts_detail.push({ attempt, result: "passed", seconds: elapsed });
          scenario.result = "passed";
          scenario.flaky = attempt > 1;
          scenario.error = null;
          break;
        } catch (error) {
          const elapsed = seconds(attemptStart);
          const message = readable(signal?.aborted ? signal.reason : error);
          const status = signal?.aborted ? "interrupted" : "failed";
          scenario.attempts = attempt;
          scenario.attempts_detail.push({ attempt, result: status, seconds: elapsed, error: message });
          if (!scenario.first_error) scenario.first_error = message;
          scenario.result = status;
          scenario.error = message;
          if (status === "interrupted") break;
          if (attempt < maxAttempts) {
            archiveScenarioArtifacts(resolvedArtifacts, scenario.id, attempt);
            console.error(`${scenario.id} failed on attempt ${attempt}, retrying: ${firstLine(message)}`);
          }
        }
      }
      scenario.seconds = seconds(scenarioStart);
    }
    report.timings_sec.scenarios_total = seconds(scenariosStart);

    signal?.throwIfAborted();
    const notRun = report.scenarios.filter(s => s.result !== "passed" && s.result !== "failed");
    if (notRun.length) {
      report.result = "error";
      report.error = `Scenarios did not complete: ${notRun.map(s => `${s.id} (${s.result})`).join(", ")}.`;
    } else {
      report.result = report.scenarios.every(s => s.result === "passed") ? "passed" : "failed";
    }
  } catch (error) {
    report.result = signal?.aborted ? "interrupted" : "error";
    report.error = readable(signal?.aborted ? signal.reason : error);
  } finally {
    await instance?.stop?.().catch(() => {});
    if (data) rmSync(data, { recursive: true, force: true });
  }
  return finalize();
}

/** Formats a Markdown report suitable for report.md and $GITHUB_STEP_SUMMARY. */
export function formatCiReport(report) {
  const mode = report.blocking ? "blocking" : "non-blocking";
  const badge = report.result === "passed" && report.counts?.flaky > 0
    ? "PASSED WITH FLAKES"
    : String(report.result || "error").toUpperCase();
  const lines = [`## Kottos UI tests: ${badge} (${mode})`, ""];

  const c = report.counts ?? { total: 0, passed: 0, failed: 0, flaky: 0, not_run: 0, interrupted: 0 };
  const summaryParts = [
    `Passed: **${c.passed}/${c.total}**`,
    `Failed: **${c.failed}**`,
    `Flaky: **${c.flaky}**`,
    `Not run / interrupted: **${c.not_run + c.interrupted}**`,
  ];
  lines.push(summaryParts.join(" · "));

  const timingParts = [];
  if (report.timings_sec?.total !== undefined) timingParts.push(`total ${report.timings_sec.total} s`);
  if (report.timings_sec?.start !== undefined) timingParts.push(`start ${report.timings_sec.start} s`);
  if (report.timings_sec?.scenarios_total !== undefined) timingParts.push(`scenarios ${report.timings_sec.scenarios_total} s`);
  if (timingParts.length) lines.push(`- Time: ${timingParts.join(", ")}`);
  if (report.ci?.sha) {
    const refPart = report.ci.ref ? ` on \`${report.ci.ref}\`` : "";
    const eventPart = report.ci.event ? ` (${report.ci.event})` : "";
    lines.push(`- Commit: \`${report.ci.sha.slice(0, 12)}\`${refPart}${eventPart}`);
  }
  if (report.error) {
    lines.push(`- Error: ${firstLine(report.error)}`);
  }

  if (report.scenarios?.length) {
    lines.push("", "| Scenario | Result | Attempts | Flaky | Time |", "|---|---|---:|---|---:|");
    for (const s of report.scenarios) {
      const time = s.seconds === null || s.seconds === undefined ? "" : `${s.seconds} s`;
      lines.push(`| ${s.id}: ${s.checks} | ${s.result} | ${s.attempts} | ${s.flaky ? "yes" : "no"} | ${time} |`);
    }
  }

  const failed = (report.scenarios ?? []).filter(s => s.result === "failed" || s.result === "interrupted");
  const notRun = (report.scenarios ?? []).filter(s => s.result === "not_run");
  const flaky = (report.scenarios ?? []).filter(s => s.flaky);

  if (failed.length) {
    lines.push("", "### Failures", "");
    for (const s of failed) {
      lines.push(`- **${s.id}**: ${firstLine(s.error)}`);
    }
  }
  if (notRun.length) {
    lines.push("", "### Skipped / Not run", "");
    lines.push(`- ${notRun.map(s => s.id).join(", ")} (treated as failure)`);
  }
  if (flaky.length) {
    lines.push("", "### Flaky scenarios (passed on retry)", "");
    for (const s of flaky) {
      lines.push(`- **${s.id}** (${s.attempts} attempts): ${firstLine(s.first_error)}`);
    }
  }

  lines.push("", `Artifacts: \`${report.artifacts}\` (\`report.json\`, \`report.md\`, Playwright traces and screenshots).`, "");
  return lines.join("\n");
}

function escapeWorkflowCommand(value) {
  return String(value ?? "").replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

/** Formats GitHub Actions workflow command annotations so failures and flakes stand out on the PR. */
export function formatGithubAnnotations(report) {
  const mode = report.blocking ? "blocking" : "non-blocking";
  const commands = [];
  if (report.result === "passed") {
    const flaky = (report.scenarios ?? []).filter(s => s.flaky);
    if (flaky.length) {
      const detail = flaky.map(s => `${s.id} (${firstLine(s.first_error)})`).join("; ");
      commands.push(`::warning title=Kottos UI tests flaky (${mode})::${escapeWorkflowCommand(detail)}`);
    }
    return commands;
  }

  const c = report.counts ?? { passed: 0, total: 0, failed: 0, not_run: 0, interrupted: 0 };
  const summary = report.error
    ? firstLine(report.error)
    : `${c.failed} failed, ${c.not_run + c.interrupted} not run out of ${c.total} UI scenarios`;
  commands.push(`::error title=Kottos UI tests ${report.result} (${mode})::${escapeWorkflowCommand(summary)}`);
  for (const s of report.scenarios ?? []) {
    if (s.result === "failed" || s.result === "interrupted") {
      commands.push(`::error title=Kottos ${s.id} ${s.result}::${escapeWorkflowCommand(firstLine(s.error))}`);
    }
  }
  return commands;
}

const usage = `Usage:
  node kottos/ci-ui.mjs [--package <dir>] [--artifacts <dir>] [--overlay <dir>]
                        [--scenario s1,s2,s3,s4,s5|all] [--retries <n>]
                        [--no-require-all] [--blocking] [--summary <file>] [--annotations]`;

export function parseCliArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      package: { type: "string", default: process.env.NOSTREKA_AI_PACKAGE || defaultPackageDir },
      artifacts: { type: "string" },
      overlay: { type: "string" },
      scenario: { type: "string", default: "all" },
      retries: { type: "string", default: "0" },
      "require-all": { type: "boolean", default: true },
      "no-require-all": { type: "boolean", default: false },
      blocking: { type: "boolean", default: false },
      summary: { type: "string" },
      annotations: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) return { help: true };
  if (positionals.length) throw new Error(usage);
  const retries = /^\d+$/.test(values.retries) ? Number(values.retries) : NaN;
  const scenarios = values.scenario === "all"
    ? REQUIRED_SCENARIOS
    : values.scenario.split(",").map(s => s.trim()).filter(Boolean);
  return {
    help: false,
    packageDir: values.package,
    artifactsDir: values.artifacts,
    overlay: values.overlay,
    scenarios,
    retries,
    requireAll: values["no-require-all"] ? false : values["require-all"],
    blocking: values.blocking,
    summaryPath: values.summary,
    annotations: values.annotations,
  };
}

async function main(argv) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    console.log(usage);
    return;
  }
  const stopping = new AbortController();
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(name, () => stopping.abort(new Error(`Interrupted by ${name}.`)));
  }

  const report = await runCiUiSuite({
    packageDir: opts.packageDir,
    artifactsDir: opts.artifactsDir,
    overlay: opts.overlay,
    scenarios: opts.scenarios,
    retries: opts.retries,
    requireAll: opts.requireAll,
    blocking: opts.blocking,
    signal: stopping.signal,
  });

  const markdown = formatCiReport(report);
  writeFileSync(join(report.artifacts, "report.json"), JSON.stringify(report, null, 2) + "\n");
  writeFileSync(join(report.artifacts, "report.md"), markdown);
  if (opts.summaryPath) {
    appendFileSync(opts.summaryPath, markdown + "\n");
  }
  if (opts.annotations) {
    for (const line of formatGithubAnnotations(report)) console.log(line);
  }
  console.log(markdown);
  process.exitCode = report.result === "passed" ? 0 : 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  });
}
