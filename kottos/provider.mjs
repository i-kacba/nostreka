// SPDX-License-Identifier: MPL-2.0
// Deterministic local model provider speaking Codex's CLI and app-server JSON-RPC protocol.
// Works with an unmodified packaged Nostreka AI release for both Seszat and Tet without network calls.
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export const PROVIDER_VERSION = "0.180.0";
export const PROVIDER_MODEL = "kottos-controlled";
export const PROVIDER_NAME = "kottos";

const DEFAULT_CHUNKS = 4;
const DEFAULT_DELAY_MS = 20;

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function logEvent(event) {
  const path = process.env.NOSTREKA_KOTTOS_PROVIDER_LOG;
  if (!path) return;
  try {
    appendFileSync(path, JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n");
  } catch { /* Logging is best-effort for tests. */ }
}

function loadConfig() {
  const path = process.env.NOSTREKA_KOTTOS_PROVIDER_CONFIG;
  if (!path) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) ?? {};
  } catch {
    return {};
  }
}

function parseDirectiveAttrs(body) {
  const attrs = {};
  const pattern = /([a-zA-Z_][a-zA-Z0-9_]*)=(?:"([^"]*)"|'([^']*)'|(\S+))/g;
  for (const match of body.matchAll(pattern)) {
    attrs[match[1]] = match[2] ?? match[3] ?? match[4];
  }
  return attrs;
}

function positiveInt(value, fallback, min = 0) {
  const n = Number(value);
  return Number.isInteger(n) && n >= min ? n : fallback;
}

/** Isolates the current user request from Seszat/Tet wrappers and replayed conversation context. */
export function extractCurrentMessage(raw) {
  let text = String(raw ?? "").trim();
  if (!text) return "";
  const marker = "\nCurrent request:\n";
  const markerAt = text.lastIndexOf(marker);
  if (markerAt !== -1) text = text.slice(markerAt + marker.length).trim();
  text = text
    .replace(/<(?:context|archive|memory|selection|guidance)[^>]*>[\s\S]*?<\/(?:context|archive|memory|selection|guidance)>/gi, "")
    .trim();
  // Tet prepends a JSON state/replay object before the user's message on fresh or warm turns.
  const lines = text.split(/\r?\n/);
  while (lines.length > 1) {
    const first = lines[0].trim();
    if (!first) { lines.shift(); continue; }
    if (first.startsWith("{") && first.endsWith("}")) {
      try {
        JSON.parse(first);
        lines.shift();
        continue;
      } catch { /* Not a standalone JSON context line. */ }
    }
    break;
  }
  return lines.join("\n").trim() || String(raw ?? "").trim();
}

/** Extracts the person's text from either a plain Seszat prompt or a Tet context envelope. */
export function extractUserText(raw) {
  const current = extractCurrentMessage(raw);
  if (!current) return "";
  const lines = current.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return (lines.at(-1) ?? current).slice(0, 240);
}

/** Splits text into N non-empty chunks (or fewer if text is shorter). */
function splitIntoChunks(text, count) {
  if (!text) return ["(empty)"];
  const n = Math.max(1, Math.min(count, text.length));
  const size = Math.ceil(text.length / n);
  const chunks = [];
  for (let i = 0; i < text.length; i += size) chunks.push(text.slice(i, i + size));
  return chunks;
}

/** Resolves how this turn should behave from prompt directives, config file, or defaults. */
export function resolvePlan(rawPrompt, config = loadConfig()) {
  const current = extractCurrentMessage(rawPrompt);
  const defaults = {
    mode: config.mode ?? "stream",
    chunks: positiveInt(config.chunks, DEFAULT_CHUNKS, 1),
    delayMs: positiveInt(config.delayMs, DEFAULT_DELAY_MS, 0),
    failAfter: positiveInt(config.failAfter, 0, 0),
    errorMessage: config.errorMessage ?? "Controlled provider simulated error.",
    leakAfterInterrupt: positiveInt(config.leakAfterInterrupt, 0, 0),
    replyPrefix: config.replyPrefix ?? "Kottos reply: ",
    chunkPrefix: config.chunkPrefix ?? "CHUNK-",
    text: config.text ?? null,
  };

  let matched = { ...defaults };
  if (Array.isArray(config.rules)) {
    for (const rule of config.rules) {
      if (rule?.match && current.includes(rule.match)) {
        matched = { ...matched, ...rule };
        break;
      }
    }
  }

  const directives = [...current.matchAll(/\[kottos:(stream|error|reply)\b([^\]]*)\]/gi)];
  const directive = directives.at(-1);
  if (directive) {
    const kind = directive[1].toLowerCase();
    const attrs = parseDirectiveAttrs(directive[2] ?? "");
    if (kind === "error") {
      return {
        mode: "error",
        failAfter: positiveInt(attrs.after, 0, 0),
        delayMs: positiveInt(attrs.delay ?? attrs.delayMs, matched.delayMs, 0),
        errorMessage: attrs.message || matched.errorMessage,
        chunks: positiveInt(attrs.chunks, Math.max(1, positiveInt(attrs.after, 0, 0) + 1), 1),
        leakAfterInterrupt: 0,
        chunkPrefix: attrs.prefix ?? matched.chunkPrefix,
        text: null,
        numbered: true,
      };
    }
    if (kind === "stream") {
      const count = positiveInt(attrs.chunks, 10, 1);
      const delayMs = positiveInt(attrs.delay ?? attrs.delayMs, 150, 0);
      const leakAfterInterrupt = positiveInt(attrs.leakAfterInterrupt ?? attrs.leak, 0, 0);
      const chunkPrefix = attrs.prefix ?? matched.chunkPrefix;
      const explicitText = attrs.text ?? null;
      return {
        mode: "stream",
        chunks: count,
        delayMs,
        failAfter: 0,
        errorMessage: matched.errorMessage,
        leakAfterInterrupt,
        chunkPrefix,
        text: explicitText,
        numbered: explicitText === null,
      };
    }
    if (kind === "reply") {
      const text = attrs.text ?? extractUserText(current.replace(directive[0], "").trim());
      return {
        mode: "stream",
        chunks: positiveInt(attrs.chunks, matched.chunks, 1),
        delayMs: positiveInt(attrs.delay ?? attrs.delayMs, matched.delayMs, 0),
        failAfter: 0,
        errorMessage: matched.errorMessage,
        leakAfterInterrupt: positiveInt(attrs.leakAfterInterrupt ?? attrs.leak, 0, 0),
        chunkPrefix: matched.chunkPrefix,
        text,
        numbered: false,
      };
    }
  }

  const userText = extractUserText(current);
  const replyText = matched.text ?? `${matched.replyPrefix}${userText}`;
  return {
    ...matched,
    text: replyText,
    numbered: Boolean(matched.numbered),
  };
}

function buildChunks(plan) {
  if (plan.numbered) {
    // End each numbered chunk with a paragraph break so Seszat's default paragraph streaming flushes it live.
    return Array.from({ length: plan.chunks }, (_, i) =>
      `${plan.chunkPrefix}${String(i + 1).padStart(2, "0")}\n\n`);
  }
  return splitIntoChunks(plan.text ?? "OK", plan.chunks);
}

function minimalValueForSchema(schema) {
  if (!schema || typeof schema !== "object") return "ok";
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  if ("const" in schema) return schema.const;
  if (Array.isArray(schema.anyOf) && schema.anyOf.length) return minimalValueForSchema(schema.anyOf[0]);
  if (Array.isArray(schema.oneOf) && schema.oneOf.length) return minimalValueForSchema(schema.oneOf[0]);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (type === "object" || schema.properties) {
    const out = {};
    const props = schema.properties ?? {};
    const keys = Array.isArray(schema.required) ? schema.required : Object.keys(props);
    for (const key of keys) out[key] = minimalValueForSchema(props[key]);
    return out;
  }
  if (type === "array") return [];
  if (type === "boolean") return false;
  if (type === "integer" || type === "number") return 0;
  if (type === "null") return null;
  return "Kottos test output";
}

async function runExec(args) {
  let outputPath = null;
  let schemaPath = null;
  let jsonOutput = false;
  let readStdin = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--output-last-message" && args[i + 1]) outputPath = args[++i];
    else if (arg === "--output-schema" && args[i + 1]) schemaPath = args[++i];
    else if (arg === "--json") jsonOutput = true;
    else if (arg === "-") readStdin = true;
  }

  let prompt = "";
  if (readStdin) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    prompt = Buffer.concat(chunks).toString("utf8");
  }

  const plan = resolvePlan(prompt);
  logEvent({ kind: "exec", mode: plan.mode, hasSchema: Boolean(schemaPath) });
  if (plan.mode === "error") {
    process.stderr.write(plan.errorMessage + "\n");
    process.exitCode = 1;
    return;
  }

  let reply;
  if (schemaPath) {
    const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
    reply = JSON.stringify(minimalValueForSchema(schema));
  } else {
    reply = buildChunks(plan).join("");
  }

  if (outputPath) writeFileSync(outputPath, reply, "utf8");
  if (jsonOutput) {
    process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 12, output_tokens: 8 } }) + "\n");
  } else {
    process.stdout.write(reply + "\n");
  }
}

function runAppServer() {
  const threads = new Map();
  const activeTurns = new Map();
  // Real codex app-server emits globally unique IDs; Seszat derives DB primary keys from native IDs.
  const processTag = randomUUID().slice(0, 8);
  let nextThreadSeq = 1;
  let nextTurnSeq = 1;
  let nextItemSeq = 1;

  function send(message) {
    if (process.stdout.writableEnded || process.stdout.destroyed) return;
    process.stdout.write(JSON.stringify(message) + "\n");
  }

  function respond(id, result) {
    send({ jsonrpc: "2.0", id, result });
  }

  function respondError(id, code, message) {
    send({ jsonrpc: "2.0", id, error: { code, message } });
  }

  function notify(method, params) {
    send({ jsonrpc: "2.0", method, params });
  }

  function makeThread(id, params = {}) {
    const now = nowSeconds();
    const existing = threads.get(id);
    if (existing) return existing;
    const thread = {
      cliVersion: PROVIDER_VERSION,
      createdAt: now,
      cwd: params.cwd || process.cwd(),
      ephemeral: Boolean(params.ephemeral),
      id,
      model: params.model || PROVIDER_MODEL,
      modelProvider: PROVIDER_NAME,
      name: null,
      preview: "",
      projectId: null,
      reasoningEffort: "medium",
      sessionId: id,
      source: "appServer",
      status: { type: "idle" },
      turns: [],
      updatedAt: now,
    };
    threads.set(id, thread);
    return thread;
  }

  function threadResponse(thread) {
    return {
      approvalPolicy: "never",
      approvalsReviewer: "user",
      cwd: thread.cwd,
      instructionSources: [],
      model: thread.model || PROVIDER_MODEL,
      modelProvider: PROVIDER_NAME,
      reasoningEffort: "medium",
      sandbox: { type: "readOnly" },
      serviceTier: null,
      thread,
    };
  }

  async function executeTurn(threadId, turnId, inputItems, plan) {
    const controller = new AbortController();
    const state = { threadId, turnId, interrupted: false, controller };
    activeTurns.set(turnId, state);

    const startedAt = nowSeconds();
    const userItemId = `kottos-user-${processTag}-${nextItemSeq++}`;
    const agentItemId = `kottos-agent-${processTag}-${nextItemSeq++}`;
    const userItem = {
      id: userItemId,
      type: "userMessage",
      content: Array.isArray(inputItems) && inputItems.length ? inputItems : [{ type: "text", text: "" }],
    };

    const emitTurnStarted = {
      threadId,
      turn: { id: turnId, status: "inProgress", startedAt, items: [] },
    };
    notify("turn/started", emitTurnStarted);
    notify("item/started", { threadId, turnId, startedAtMs: Date.now(), item: userItem });
    notify("item/completed", { threadId, turnId, completedAtMs: Date.now(), item: userItem });

    const chunks = buildChunks(plan);
    let emitted = "";
    let chunksSent = 0;

    const failTurn = message => {
      const error = { message, additionalDetails: null, codexErrorInfo: "other" };
      notify("error", { threadId, turnId, willRetry: false, error });
      const items = emitted
        ? [userItem, { id: agentItemId, type: "agentMessage", phase: "final_answer", text: emitted }]
        : [userItem];
      notify("turn/completed", {
        threadId,
        turn: {
          id: turnId,
          status: "failed",
          startedAt,
          completedAt: nowSeconds(),
          error,
          items,
        },
      });
      logEvent({ kind: "turn", threadId, turnId, status: "failed", chunksSent, error: message });
    };

    try {
      if (plan.mode === "error" && plan.failAfter === 0) {
        // Give CodexAdapter time to finish registering activeTurns before emitting terminal turn/completed.
        const waitMs = Math.max(plan.delayMs, 100);
        await delay(waitMs, undefined, { signal: controller.signal }).catch(() => {});
        if (!state.interrupted) {
          failTurn(plan.errorMessage);
          return;
        }
      }

      notify("item/started", {
        threadId,
        turnId,
        startedAtMs: Date.now(),
        item: { id: agentItemId, type: "agentMessage", phase: "final_answer", text: "" },
      });

      for (let i = 0; i < chunks.length; i++) {
        if (state.interrupted) break;
        if (i > 0 && plan.delayMs > 0) {
          try {
            await delay(plan.delayMs, undefined, { signal: controller.signal });
          } catch {
            break;
          }
        }
        if (state.interrupted) break;

        if (plan.mode === "error" && i >= plan.failAfter) {
          notify("item/completed", {
            threadId,
            turnId,
            completedAtMs: Date.now(),
            item: { id: agentItemId, type: "agentMessage", phase: "final_answer", text: emitted },
          });
          failTurn(plan.errorMessage);
          return;
        }

        const delta = chunks[i];
        emitted += delta;
        chunksSent++;
        notify("item/agentMessage/delta", { threadId, turnId, itemId: agentItemId, delta });
      }

      if (state.interrupted) {
        // Optional regression simulation: intentionally leak extra deltas after turn/interrupt.
        for (let i = 0; i < plan.leakAfterInterrupt; i++) {
          await delay(Math.max(25, Math.min(plan.delayMs, 100)));
          const delta = `LEAK-${String(i + 1).padStart(2, "0")}\n\n`;
          emitted += delta;
          chunksSent++;
          notify("item/agentMessage/delta", { threadId, turnId, itemId: agentItemId, delta });
        }
        const agentItem = { id: agentItemId, type: "agentMessage", phase: "final_answer", text: emitted };
        notify("item/completed", { threadId, turnId, completedAtMs: Date.now(), item: agentItem });
        notify("turn/completed", {
          threadId,
          turn: {
            id: turnId,
            status: "interrupted",
            startedAt,
            completedAt: nowSeconds(),
            items: [userItem, agentItem],
          },
        });
        logEvent({ kind: "turn", threadId, turnId, status: "interrupted", chunksSent, leaked: plan.leakAfterInterrupt });
        return;
      }

      if (plan.mode === "error") {
        notify("item/completed", {
          threadId,
          turnId,
          completedAtMs: Date.now(),
          item: { id: agentItemId, type: "agentMessage", phase: "final_answer", text: emitted },
        });
        failTurn(plan.errorMessage);
        return;
      }

      const agentItem = { id: agentItemId, type: "agentMessage", phase: "final_answer", text: emitted };
      notify("item/completed", { threadId, turnId, completedAtMs: Date.now(), item: agentItem });
      notify("turn/completed", {
        threadId,
        turn: {
          id: turnId,
          status: "completed",
          startedAt,
          completedAt: nowSeconds(),
          items: [userItem, agentItem],
        },
      });
      logEvent({ kind: "turn", threadId, turnId, status: "completed", chunksSent });
    } finally {
      activeTurns.delete(turnId);
    }
  }

  function interruptTurn(threadId, turnId) {
    let target = turnId ? activeTurns.get(turnId) : undefined;
    if (!target && threadId) {
      for (const turn of activeTurns.values()) {
        if (turn.threadId === threadId) {
          target = turn;
          break;
        }
      }
    }
    if (!target) return;
    target.interrupted = true;
    target.controller.abort();
  }

  function handleMessage(message) {
    const { id, method, params = {} } = message;
    if (!method) return;
    // Notifications have no id.
    if (id === undefined) return;

    switch (method) {
      case "initialize":
        return respond(id, {
          userAgent: `codex-cli/${PROVIDER_VERSION} (kottos-controlled)`,
          codexHome: process.env.CODEX_HOME || process.cwd(),
          platformFamily: "unix",
          platformOs: process.platform === "darwin" ? "macos" : "linux",
        });

      case "account/read":
        return respond(id, { account: null, requiresOpenaiAuth: false });

      case "model/list":
        return respond(id, {
          data: [{
            id: PROVIDER_MODEL,
            model: PROVIDER_MODEL,
            displayName: "Kottos Controlled",
            description: "Deterministic local test model without network calls",
            hidden: false,
            isDefault: true,
            defaultReasoningEffort: "medium",
            supportedReasoningEfforts: [
              { reasoningEffort: "low", description: "Low" },
              { reasoningEffort: "medium", description: "Medium" },
            ],
            inputModalities: ["text"],
          }],
          nextCursor: null,
        });

      case "skills/list":
        return respond(id, { data: [] });

      case "config/read":
        return respond(id, {
          config: {
            model_provider: PROVIDER_NAME,
            model_providers: { [PROVIDER_NAME]: { base_url: "http://127.0.0.1:0" } },
          },
          origins: {},
        });

      case "configRequirements/read":
        return respond(id, { requirements: null });

      case "plugin/installed":
        return respond(id, { marketplaces: [] });

      case "thread/start": {
        const threadId = `kottos-thread-${processTag}-${nextThreadSeq++}`;
        const thread = makeThread(threadId, params);
        logEvent({ kind: "thread/start", threadId, ephemeral: thread.ephemeral, hasTools: Boolean(params.dynamicTools?.length) });
        return respond(id, threadResponse(thread));
      }

      case "thread/resume": {
        const threadId = params.threadId || `kottos-thread-${processTag}-${nextThreadSeq++}`;
        const thread = makeThread(threadId, params);
        return respond(id, threadResponse(thread));
      }

      case "thread/read": {
        const thread = makeThread(params.threadId || `kottos-thread-${processTag}-${nextThreadSeq++}`, params);
        return respond(id, { thread });
      }

      case "thread/unsubscribe":
        interruptTurn(params.threadId);
        return respond(id, { status: "unsubscribed" });

      case "thread/unarchive":
      case "thread/name/set":
        if (method === "thread/name/set" && threads.has(params.threadId)) {
          threads.get(params.threadId).name = params.name ?? null;
        }
        return respond(id, {});

      case "thread/backgroundTerminals/list":
        return respond(id, { data: [], nextCursor: null });

      case "thread/backgroundTerminals/terminate":
        return respond(id, { terminated: false });

      case "thread/goal/get":
      case "thread/goal/set":
        return respond(id, { goal: null });

      case "thread/goal/clear":
        return respond(id, { cleared: false });

      case "turn/start": {
        const threadId = params.threadId;
        makeThread(threadId);
        const turnId = `kottos-turn-${processTag}-${nextTurnSeq++}`;
        const rawPrompt = Array.isArray(params.input)
          ? params.input.filter(item => item?.type === "text").map(item => item.text).join("\n")
          : "";
        const plan = resolvePlan(rawPrompt);
        respond(id, { turn: { id: turnId, status: "inProgress", startedAt: nowSeconds(), items: [] } });
        queueMicrotask(() => {
          executeTurn(threadId, turnId, params.input, plan).catch(error => {
            logEvent({ kind: "internal_error", threadId, turnId, message: String(error?.message ?? error) });
          });
        });
        return;
      }

      case "turn/interrupt":
        logEvent({ kind: "turn/interrupt", threadId: params.threadId, turnId: params.turnId, active: [...activeTurns.keys()] });
        interruptTurn(params.threadId, params.turnId);
        return respond(id, {});

      default:
        return respondError(id, -32601, `Method not found: ${method}`);
    }
  }

  function shutdown() {
    for (const turn of activeTurns.values()) {
      turn.interrupted = true;
      turn.controller.abort();
    }
    activeTurns.clear();
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    handleMessage(parsed);
  });
  rl.on("close", () => {
    shutdown();
    process.exit(0);
  });
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(sig, () => {
      shutdown();
      process.exit(0);
    });
  }
}

function findSubcommand(args) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--version" || arg === "-V") return { command: "version", rest: [] };
    if (arg === "--config" || arg === "-c" || arg === "--profile" || arg === "-p") {
      i++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return { command: arg, rest: args.slice(i + 1) };
  }
  return { command: null, rest: [] };
}

async function main(args) {
  const { command, rest } = findSubcommand(args);
  if (command === "version") {
    process.stdout.write(`codex-cli ${PROVIDER_VERSION}\n`);
    return;
  }
  if (command === "app-server") {
    runAppServer();
    return;
  }
  if (command === "mcp" && rest[0] === "list") {
    process.stdout.write("[]\n");
    return;
  }
  if (command === "exec") {
    await runExec(rest);
    return;
  }
  process.stderr.write(`kottos controlled codex provider: unsupported command (${args.join(" ")})\n`);
  process.exitCode = 2;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    process.stderr.write(`${error?.message ?? error}\n`);
    process.exitCode = 1;
  });
}
