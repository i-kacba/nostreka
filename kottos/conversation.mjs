// SPDX-License-Identifier: MPL-2.0
// Automated Playwright conversation scenarios (S1: send + reload history; S2: stop + follow-up)
// runnable both with Kottos and locally without Kottos.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import {
  approveBrowserSession,
  launchBrowser,
  readTimelineMessages,
  sendMessage,
  startThreadInSpace,
  withTracedPage,
} from "./playwright.mjs";

const execFileAsync = promisify(execFile);
const nostrekaScript = fileURLToPath(new URL("nostreka.mjs", import.meta.url));
const defaultPackageDir = fileURLToPath(new URL(".release/nostreka-ai", import.meta.url));
const defaultProfilePath = fileURLToPath(new URL("kottos.profile.json", import.meta.url));

export const S1_PROMPT = "Ping S1-001";
export const S1_REPLY = "Pong S1-001";
export const S2_LONG_PROMPT = "Długa odpowiedź S2-A";
export const S2_FOLLOWUP_PROMPT = "Krótka odpowiedź S2-B";
export const S2_FOLLOWUP_REPLY = "Odpowiedź S2-B gotowa";

/** Deterministic provider rules matching N01/N05 scenarios S1 and S2. */
export function buildProviderConfig({ s2LeakAfterInterrupt = 0, s2Chunks = 15, s2DelayMs = 200 } = {}) {
  return {
    rules: [
      {
        match: S1_PROMPT,
        mode: "stream",
        text: S1_REPLY,
        chunks: 4,
        delayMs: 25,
      },
      {
        match: S2_LONG_PROMPT,
        mode: "stream",
        numbered: true,
        chunks: s2Chunks,
        delayMs: s2DelayMs,
        chunkPrefix: "CHUNK-",
        leakAfterInterrupt: s2LeakAfterInterrupt,
      },
      {
        match: S2_FOLLOWUP_PROMPT,
        mode: "stream",
        text: S2_FOLLOWUP_REPLY,
        chunks: 4,
        delayMs: 25,
      },
    ],
  };
}

/** Verifies S1 timeline invariants before and after reload. */
export function assertS1History(messages, { phase, prompt = S1_PROMPT, reply = S1_REPLY } = {}) {
  const userIdx = messages.findIndex(m => m.role === "user" && m.text.includes(prompt));
  const assistantIdx = messages.findIndex(m => m.role === "assistant" && m.text.includes(reply));
  assert.ok(userIdx >= 0, `S1 (${phase}): user message "${prompt}" missing from timeline. Saw: ${JSON.stringify(messages)}`);
  assert.ok(assistantIdx >= 0, `S1 (${phase}): assistant reply "${reply}" missing from timeline. Saw: ${JSON.stringify(messages)}`);
  assert.ok(userIdx < assistantIdx, `S1 (${phase}): user message must precede assistant reply (user=${userIdx}, assistant=${assistantIdx}).`);
  assert.equal(messages[assistantIdx].streaming, false, `S1 (${phase}): assistant reply must finish streaming.`);
}

/** Verifies S2 timeline invariants for the stopped turn and follow-up turn. */
export function assertS2History(messages, {
  phase,
  longPrompt = S2_LONG_PROMPT,
  followupPrompt = S2_FOLLOWUP_PROMPT,
  followupReply = S2_FOLLOWUP_REPLY,
  expectedStoppedText,
} = {}) {
  const user1 = messages.findIndex(m => m.role === "user" && m.text.includes(longPrompt));
  const assistant1 = messages.findIndex((m, idx) => idx > user1 && m.role === "assistant");
  const user2 = messages.findIndex((m, idx) => idx > assistant1 && m.role === "user" && m.text.includes(followupPrompt));
  const assistant2 = messages.findIndex((m, idx) => idx > user2 && m.role === "assistant" && m.text.includes(followupReply));
  assert.ok(user1 >= 0, `S2 (${phase}): first user message "${longPrompt}" missing. Saw: ${JSON.stringify(messages)}`);
  assert.ok(assistant1 > user1, `S2 (${phase}): interrupted assistant message missing after first user message. Saw: ${JSON.stringify(messages)}`);
  assert.ok(user2 > assistant1, `S2 (${phase}): follow-up user message "${followupPrompt}" missing after interrupted turn. Saw: ${JSON.stringify(messages)}`);
  assert.ok(assistant2 > user2, `S2 (${phase}): follow-up assistant reply "${followupReply}" missing after follow-up message. Saw: ${JSON.stringify(messages)}`);
  if (expectedStoppedText) {
    assert.equal(
      messages[assistant1].text,
      expectedStoppedText,
      `S2 (${phase}): interrupted reply changed from expected stopped text.`,
    );
  }
  assert.equal(messages[assistant2].streaming, false, `S2 (${phase}): follow-up assistant reply must finish streaming.`);
}

async function waitForCondition(what, check, timeout = 30_000, signal) {
  const end = Date.now() + timeout;
  let lastError;
  while (Date.now() <= end) {
    signal?.throwIfAborted();
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      signal?.throwIfAborted();
      lastError = error;
    }
    await delay(100, undefined, { signal });
  }
  throw new Error(`Timed out waiting for ${what}.${lastError ? ` Last error: ${lastError.message}` : ""}`);
}

async function waitForAssistantComplete(page, { assistantIndex, expectedText, timeout = 30_000, signal }) {
  return waitForCondition(
    `assistant message #${assistantIndex} containing "${expectedText}" to finish`,
    async () => {
      const messages = await readTimelineMessages(page);
      const assistants = messages.filter(m => m.role === "assistant");
      const target = assistants[assistantIndex];
      if (!target || target.streaming) return null;
      if (expectedText && !target.text.includes(expectedText)) return null;
      const stopVisible = await page.locator("[data-composer-stop]").isVisible().catch(() => false);
      if (stopVisible) return null;
      return messages;
    },
    timeout,
    signal,
  );
}

/** S1: Create a thread in Projekt Alfa, send a message, verify streamed reply and reload persistence. */
export async function runScenarioS1({
  browser,
  origin,
  data,
  packageDir = defaultPackageDir,
  artifactsDir,
  spaceName = "Projekt Alfa",
  providerConfig = buildProviderConfig(),
  injectReloadMessageLoss = false,
  timeout = 45_000,
  signal,
}) {
  signal?.throwIfAborted();
  const startedAt = Date.now();
  mkdirSync(artifactsDir, { recursive: true });
  writeFileSync(join(resolve(data), "provider-config.json"), JSON.stringify(providerConfig, null, 2) + "\n");

  const trace = join(artifactsDir, "s1-trace.zip");
  const screenshot = join(artifactsDir, "s1-after-reload.png");

  const details = await withTracedPage(browser, {
    tracePath: trace,
    screenshotPath: screenshot,
  }, async page => {
    await approveBrowserSession(page, { origin, data, packageDir, timeout });
    await startThreadInSpace(page, spaceName, S1_PROMPT, { timeout });

    const beforeReload = await waitForAssistantComplete(page, {
      assistantIndex: 0,
      expectedText: S1_REPLY,
      timeout,
      signal,
    });
    assertS1History(beforeReload, { phase: "before reload" });

    // Optional intentional regression injection: strip the last assistant message on reload.
    if (injectReloadMessageLoss) {
      const isTargetReply = msg => msg?.role === "assistant" && String(msg.text ?? "").includes(S1_REPLY);
      const stripReply = node => {
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node.messages)) {
          node.messages = node.messages.filter(m => !isTargetReply(m));
        }
        if (Array.isArray(node.rows)) {
          node.rows = node.rows.filter(entry => !(Array.isArray(entry) && isTargetReply(entry[1]?.set)));
        }
        for (const value of Object.values(node)) {
          if (value && typeof value === "object") stripReply(value);
        }
      };
      await page.route(/\/api\/(open|poll)$/, async route => {
        try {
          const response = await route.fetch();
          const body = await response.json();
          stripReply(body);
          await route.fulfill({ response, json: body });
        } catch {
          // Ignore long-poll requests aborted when the page or context closes.
        }
      });
    }

    await page.reload({ waitUntil: "domcontentloaded", timeout });
    await page.locator("#desk").waitFor({ state: "visible", timeout });
    await page.locator("[data-timeline-root]").waitFor({ state: "visible", timeout });

    // Wait until at least one timeline message renders after reload (so we don't race initial hydration).
    const afterReload = await waitForCondition("timeline messages after reload", async () => {
      const messages = await readTimelineMessages(page);
      return messages.length > 0 ? messages : null;
    }, timeout, signal);

    assertS1History(afterReload, { phase: "after reload" });

    const activeThreadButton = page.locator('#recent button[aria-current="page"]').first();
    await activeThreadButton.waitFor({ state: "visible", timeout });
    const activeThreadTitle = (await activeThreadButton.innerText()).trim();

    return {
      messagesBeforeReload: beforeReload.length,
      messagesAfterReload: afterReload.length,
      activeThreadTitle,
    };
  });

  return {
    scenario: "S1",
    ok: true,
    durationMs: Date.now() - startedAt,
    trace,
    screenshot,
    ...details,
  };
}

/** S2: Start a slow stream, click Stop mid-stream, assert no post-stop growth, send follow-up and reload. */
export async function runScenarioS2({
  browser,
  origin,
  data,
  packageDir = defaultPackageDir,
  artifactsDir,
  spaceName = "Projekt Alfa",
  providerConfig = buildProviderConfig(),
  settleMs = 1500,
  timeout = 45_000,
  signal,
}) {
  signal?.throwIfAborted();
  const startedAt = Date.now();
  mkdirSync(artifactsDir, { recursive: true });
  writeFileSync(join(resolve(data), "provider-config.json"), JSON.stringify(providerConfig, null, 2) + "\n");

  const trace = join(artifactsDir, "s2-trace.zip");
  const screenshot = join(artifactsDir, "s2-after-reload.png");

  const details = await withTracedPage(browser, {
    tracePath: trace,
    screenshotPath: screenshot,
  }, async page => {
    await approveBrowserSession(page, { origin, data, packageDir, timeout });
    await startThreadInSpace(page, spaceName, S2_LONG_PROMPT, { timeout });

    // Wait until streaming has visibly started (CHUNK-01 present) and Stop button is actionable.
    await waitForCondition("first streamed chunk CHUNK-01 and Stop button", async () => {
      const messages = await readTimelineMessages(page);
      const firstAssistant = messages.find(m => m.role === "assistant");
      const stopVisible = await page.locator("[data-composer-stop]").isVisible().catch(() => false);
      return Boolean(firstAssistant?.text.includes("CHUNK-01") && stopVisible);
    }, timeout, signal);

    await page.locator("[data-composer-stop]").click();

    // Wait until Stop lands (Stop button disappears).
    await page.locator("[data-composer-stop]").waitFor({ state: "hidden", timeout });

    const rightAfterStop = await readTimelineMessages(page);
    const stoppedAssistant = rightAfterStop.find(m => m.role === "assistant");
    assert.ok(stoppedAssistant && stoppedAssistant.text.includes("CHUNK-01"),
      `S2 (after Stop): expected partial reply containing CHUNK-01. Saw: ${JSON.stringify(rightAfterStop)}`);
    assert.ok(!stoppedAssistant.text.includes("CHUNK-15"),
      `S2 (after Stop): stream finished before Stop took effect (saw CHUNK-15).`);
    const stoppedText = stoppedAssistant.text;

    // Wait longer than multiple chunk intervals and assert no late chunks are appended.
    await delay(settleMs, undefined, { signal });
    const afterSettle = await readTimelineMessages(page);
    const settledAssistant = afterSettle.find(m => m.role === "assistant");
    assert.ok(settledAssistant, "S2 (after settle): interrupted assistant message disappeared.");
    assert.equal(
      settledAssistant.text,
      stoppedText,
      `S2 (after Stop): content grew after Stop! Before (${stoppedText.length} chars): ${JSON.stringify(stoppedText)} vs After (${settledAssistant.text.length} chars): ${JSON.stringify(settledAssistant.text)}`,
    );
    assert.ok(!settledAssistant.text.includes("LEAK-"),
      `S2 (after Stop): leaked post-interrupt chunks detected: ${JSON.stringify(settledAssistant.text)}`);

    // Send a follow-up message in the same thread.
    await sendMessage(page, S2_FOLLOWUP_PROMPT, { timeout });
    const beforeReload = await waitForAssistantComplete(page, {
      assistantIndex: 1,
      expectedText: S2_FOLLOWUP_REPLY,
      timeout,
      signal,
    });
    assertS2History(beforeReload, { phase: "before reload", expectedStoppedText: stoppedText });

    // Reload and verify both turns remain in order.
    await page.reload({ waitUntil: "domcontentloaded", timeout });
    await page.locator("#desk").waitFor({ state: "visible", timeout });
    const afterReload = await waitForCondition("both turns after reload", async () => {
      const messages = await readTimelineMessages(page);
      return messages.length >= 4 ? messages : null;
    }, timeout, signal);
    assertS2History(afterReload, { phase: "after reload", expectedStoppedText: stoppedText });

    return {
      stoppedText,
      messagesAfterReload: afterReload.length,
    };
  });

  return {
    scenario: "S2",
    ok: true,
    durationMs: Date.now() - startedAt,
    trace,
    screenshot,
    ...details,
  };
}

/** Starts a clean Nostreka instance directly via kottos/nostreka.mjs (without Kottos). */
export async function startStandaloneNostreka({ data, packageDir = defaultPackageDir, signal }) {
  const child = spawn(process.execPath, [nostrekaScript, "run", "--data", resolve(data), "--package", resolve(packageDir)], {
    env: { PATH: process.env.PATH },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  const done = once(child, "exit");
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await done;
    }
  };
  if (signal) signal.addEventListener("abort", () => { child.kill("SIGTERM"); }, { once: true });

  const [line] = await Promise.race([
    once(child.stdout, "data"),
    done.then(() => { throw new Error(`kottos/nostreka.mjs exited early:\n${stderr}`); }),
  ]);
  const instance = JSON.parse(String(line));
  return { ...instance, stop };
}

/** Opens a Nostreka session through the Kottos CLI and returns a handle that attaches evidence on close. */
export async function openKottosSession({
  kottosBin = "kottos",
  profile = defaultProfilePath,
  policy,
  stateDir,
  signal,
} = {}) {
  signal?.throwIfAborted();
  const args = ["open", resolve(profile), "--json"];
  if (policy) args.push("--policy", resolve(policy));
  if (stateDir) args.push("--state-dir", resolve(stateDir));
  let stdout;
  try {
    ({ stdout } = await execFileAsync(kottosBin, args, { env: process.env, timeout: 150_000, signal }));
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    const detail = [error.stdout, error.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`kottos open failed: ${detail || error.message}`);
  }
  const parsed = JSON.parse(stdout);
  const session = parsed.session ?? parsed;
  const sessionId = session.id ?? session.session_id;
  const origin = session.endpoint || session.url || (session.port ? `http://${session.host || "127.0.0.1"}:${session.port}` : null);
  const data = session.volume_dir;
  if (!sessionId || !origin || !data) throw new Error(`Unexpected kottos open output: ${stdout}`);

  return {
    sessionId,
    origin,
    data,
    artifactsDir: session.artifacts_dir,
    session,
    async close({ result = "pass", screenshots = [], artifacts = [] } = {}) {
      const closeArgs = ["close", sessionId, "--result", result, "--json"];
      if (stateDir) closeArgs.push("--state-dir", resolve(stateDir));
      for (const s of screenshots) if (s && existsSync(s)) closeArgs.push("--screenshot", resolve(s));
      for (const a of artifacts) if (a && existsSync(a)) closeArgs.push("--artifact", resolve(a));
      const { stdout: closeOut } = await execFileAsync(kottosBin, closeArgs, { env: process.env, timeout: 60_000 });
      return JSON.parse(closeOut);
    },
  };
}

/** Runs the requested scenarios (s1, s2, or all) against a fresh or existing Nostreka instance. */
export async function runConversationSuite({
  scenarios = ["s1", "s2"],
  origin,
  data,
  packageDir = defaultPackageDir,
  artifactsDir,
  kottosBin,
  kottosPolicy,
  kottosStateDir,
  kottosProfile = defaultProfilePath,
  executablePath,
  providerConfig,
  injectReloadMessageLoss = false,
  signal,
} = {}) {
  signal?.throwIfAborted();
  if (origin && !data) {
    throw new Error("--origin requires --data <dir> so browser approvals and provider config target the same instance.");
  }
  const selected = scenarios.map(s => s.toLowerCase());
  for (const s of selected) {
    if (!["s1", "s2"].includes(s)) throw new Error(`Unknown scenario "${s}". Expected s1, s2, or all.`);
  }

  const outDir = artifactsDir ? resolve(artifactsDir) : mkdtempSync(join(tmpdir(), "kottos-n05-artifacts-"));
  mkdirSync(outDir, { recursive: true });

  const browser = await launchBrowser({ executablePath });
  const onAbort = () => { browser.close().catch(() => {}); };
  signal?.addEventListener("abort", onAbort, { once: true });
  const results = [];
  let kottosSession = null;
  let standalone = null;
  let tempData = null;

  try {
    signal?.throwIfAborted();
    let targetOrigin = origin;
    let targetData = data;

    if (kottosBin) {
      kottosSession = await openKottosSession({
        kottosBin,
        profile: kottosProfile,
        policy: kottosPolicy,
        stateDir: kottosStateDir,
        signal,
      });
      targetOrigin = kottosSession.origin;
      targetData = kottosSession.data;
    } else if (!targetOrigin) {
      tempData = data ? resolve(data) : mkdtempSync(join(tmpdir(), "kottos-n05-data-"));
      standalone = await startStandaloneNostreka({ data: tempData, packageDir, signal });
      targetOrigin = standalone.origin;
      targetData = standalone.data;
    }

    for (const s of selected) {
      signal?.throwIfAborted();
      if (s === "s1") {
        results.push(await runScenarioS1({
          browser,
          origin: targetOrigin,
          data: targetData,
          packageDir,
          artifactsDir: outDir,
          providerConfig: providerConfig ?? buildProviderConfig(),
          injectReloadMessageLoss,
          signal,
        }));
      } else if (s === "s2") {
        results.push(await runScenarioS2({
          browser,
          origin: targetOrigin,
          data: targetData,
          packageDir,
          artifactsDir: outDir,
          providerConfig: providerConfig ?? buildProviderConfig(),
          signal,
        }));
      }
    }

    let kottosClose = null;
    if (kottosSession) {
      kottosClose = await kottosSession.close({
        result: "pass",
        screenshots: results.map(r => r.screenshot),
        artifacts: results.map(r => r.trace),
      });
      kottosSession = null;
    }

    return {
      ok: true,
      mode: kottosBin ? "kottos" : origin ? "attached" : "standalone",
      artifactsDir: outDir,
      results,
      ...(kottosClose ? { kottos: kottosClose } : {}),
    };
  } catch (error) {
    if (kottosSession) {
      const screenshots = ["s1-after-reload.png", "s2-after-reload.png"].map(f => join(outDir, f)).filter(existsSync);
      const artifacts = ["s1-trace.zip", "s2-trace.zip"].map(f => join(outDir, f)).filter(existsSync);
      await kottosSession.close({ result: "fail", screenshots, artifacts }).catch(() => {});
    }
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await browser.close().catch(() => {});
    if (standalone) await standalone.stop().catch(() => {});
    if (tempData && !data) rmSync(tempData, { recursive: true, force: true });
  }
}

const usage = `Usage:
  node kottos/conversation.mjs [--scenario s1,s2|all] [--artifacts <dir>] [--package <dir>]
                               [--origin <url> --data <dir>]
                               [--with-kottos] [--kottos-bin <path>] [--kottos-policy <file>] [--kottos-state-dir <dir>]
                               [--provider-config <file>] [--inject-reload-loss]`;

export function parseCliArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      scenario: { type: "string", default: "all" },
      artifacts: { type: "string" },
      package: { type: "string", default: process.env.NOSTREKA_AI_PACKAGE || defaultPackageDir },
      origin: { type: "string" },
      data: { type: "string" },
      "with-kottos": { type: "boolean", default: false },
      "kottos-bin": { type: "string" },
      "kottos-policy": { type: "string" },
      "kottos-state-dir": { type: "string" },
      "provider-config": { type: "string" },
      "inject-reload-loss": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) return { help: true };
  if (positionals.length) throw new Error(usage);
  if (values.origin && !values.data) {
    throw new Error("--origin requires --data <dir> so browser approvals and provider config target the same instance.");
  }
  const scenarios = values.scenario === "all"
    ? ["s1", "s2"]
    : values.scenario.split(",").map(s => s.trim()).filter(Boolean);
  const kottosBin = values["kottos-bin"] || (values["with-kottos"] ? "kottos" : undefined);
  const providerConfig = values["provider-config"]
    ? JSON.parse(readFileSync(resolve(values["provider-config"]), "utf8"))
    : undefined;
  return {
    help: false,
    scenarios,
    artifactsDir: values.artifacts,
    packageDir: values.package,
    origin: values.origin,
    data: values.data,
    kottosBin,
    kottosPolicy: values["kottos-policy"],
    kottosStateDir: values["kottos-state-dir"],
    providerConfig,
    injectReloadMessageLoss: values["inject-reload-loss"],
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
  const summary = await runConversationSuite({ ...opts, signal: stopping.signal });
  console.log(JSON.stringify(summary, null, 2));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  });
}
