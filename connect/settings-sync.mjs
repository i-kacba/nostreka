// SPDX-License-Identifier: MPL-2.0
// `nostreka-ai settings-sync` turns on sharing Seszat preferences through the person's Tet home. Seszat keeps
// the connection, the queue and the choice. This finds the right installation and checks whose it is.
import { execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { inspectSeszat, requireWorkHost } from "../shared/host-grant.mjs";
import { binding, bindingPath, requireBinding } from "./pair.mjs";
import { peerOwner } from "./peer-engine.mjs";

const usage = `Usage: nostreka-ai settings-sync on [--use shared|local]
       nostreka-ai settings-sync off
       nostreka-ai settings-sync status`;

// The Seszat this NOSTREKA_HOME runs: its own, or the existing one that setup kept.
export function installation(home, config = new URL("../../hosting.json", import.meta.url)) {
  // Setup can keep an existing engine even if an earlier run left an ID in the operator directory.
  const managed = binding(config);
  if (managed?.operator === home && managed.external) {
    const saved = binding(bindingPath(home, true));
    if (managed.initializing || !managed.home || !managed.environmentId ||
        saved?.home !== managed.home || saved.environmentId !== managed.environmentId) {
      throw new Error("The Connect binding does not match the managed Seszat installation.");
    }
    return { saved, engine: managed.home };
  }
  const own = existsSync(join(home, "userdata/environment-id"));
  const saved = binding(bindingPath(home, !own));
  return { saved, engine: own ? home : saved?.home };
}

const refuse = (message, reason) => { throw Object.assign(new Error(message), { reason }); };

export async function requireOwnHome({ saved, engine }, inspect = inspectSeszat) {
  if (!saved) {
    // Everything on one computer needs no pairing.
    if (existsSync(join(engine, "userdata/secrets/tet/config.json"))) return;
    refuse("Pair this computer with your Tet home first.", "home");
  }
  requireBinding(saved);
  const roster = await inspect(engine).catch(() => { throw new Error("Start Nostreka AI on this computer first."); });
  // Another person's home must never receive the owner's preferences or change them.
  if (!peerOwner(saved, roster)) refuse("Only the owner of this Seszat can share its settings.", "owner");
}

const binary = fileURLToPath(new URL("../seszat", import.meta.url));

function seszat(engine, args) {
  return new Promise((resolve, reject) => {
    execFile(binary, ["settings-sync", ...args], { env: { ...process.env, SESZAT_HOME: engine }, timeout: 30000,
      maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      // Its message can name folders on this computer, so it stays here.
      if (error) reject(new Error("Settings sync operation failed."));
      else resolve(stdout);
    });
  });
}

const connectArgs = use => ["connect", "--host", ...(use ? ["--use", use] : [])];

// The whole list of shortcuts is one setting. A page shows how many differ, not the list.
function brief(difference) {
  if (difference.key !== "keybindings.rules") return difference;
  const rules = side => new Set((difference[side] ?? []).map(({ key, command, when }) => JSON.stringify([key, command, when])));
  const shared = rules("shared"), local = rules("local");
  return { key: difference.key, shared: shared.difference(local).size, local: local.difference(shared).size };
}

// The switch in this computer's settings, served on the management channel. That channel already refuses
// everyone except the owner of this Seszat. `run` is the Seszat command of the given installation.
export async function hostSettingsSync(home, method, input = {}, { run = seszat, inspect } = {}) {
  const { on, use, ...rest } = input ?? {};
  const change = method === "settingsSync.set" && typeof on === "boolean" &&
    (use === undefined || on && ["shared", "local"].includes(use));
  if (Object.keys(rest).length || !change && (method !== "settingsSync.state" || on !== undefined || use !== undefined)) {
    throw new Error("Invalid settings sync request.");
  }
  const target = installation(home);
  if (change) {
    if (on) await requireOwnHome(target, inspect);
    await run(target.engine, on ? connectArgs(use) : ["disconnect"]);
  }
  const status = JSON.parse(await run(target.engine, ["status", "--json"]));
  if (status.state === "off") {
    // A dedicated Tet home runs no threads, so it has no settings to share.
    if (!await requireWorkHost(target.engine).then(() => true, () => false)) return { state: "unavailable", reason: "tetOnly" };
    try { await requireOwnHome(target, inspect); } catch (error) {
      if (!error.reason) throw error;
      return { state: "unavailable", reason: error.reason };
    }
  }
  return status.differences ? { ...status, differences: status.differences.map(brief) } : status;
}

export async function main(args, home) {
  let parsed;
  try { parsed = parseArgs({ args, allowPositionals: true, options: { use: { type: "string" } } }); } catch { /* Usage below. */ }
  const { positionals: [action, ...rest] = [], values: { use } = {} } = parsed ?? {};
  if (!["on", "off", "status"].includes(action) || rest.length || use !== undefined && (action !== "on" || !["shared", "local"].includes(use))) {
    console.error(usage);
    return 2;
  }
  const target = installation(home);
  if (!target.engine) throw new Error("There is no Seszat in this NOSTREKA_HOME.");
  if (action === "on") await requireOwnHome(target);
  const command = action === "on" ? connectArgs(use) : [action === "off" ? "disconnect" : "status"];
  const { status } = spawnSync(binary, ["settings-sync", ...command],
    { stdio: "inherit", env: { ...process.env, SESZAT_HOME: target.engine } });
  return status ?? 1;
}

if (import.meta.main) {
  try { process.exitCode = await main(process.argv.slice(2), process.env.NOSTREKA_HOME); } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
