// SPDX-License-Identifier: MPL-2.0
// `nostreka-ai settings-sync` turns on sharing Seszat preferences through the person's Tet home. Seszat keeps
// the connection, the queue and the choice. This finds the right installation and checks whose it is.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { inspectSeszat } from "../shared/host-grant.mjs";
import { binding, bindingPath, requireBinding } from "./pair.mjs";
import { peerOwner } from "./peer-engine.mjs";

const usage = `Usage: nostreka-ai settings-sync on [--use shared|local]
       nostreka-ai settings-sync off
       nostreka-ai settings-sync status`;

// The Seszat this NOSTREKA_HOME runs: its own, or the existing one that setup kept.
export function installation(home) {
  const own = existsSync(join(home, "userdata/environment-id"));
  const saved = binding(bindingPath(home, !own));
  return { saved, engine: own ? home : saved?.home };
}

export async function requireOwnHome({ saved, engine }, inspect = inspectSeszat) {
  if (!saved) {
    // Everything on one computer needs no pairing.
    if (existsSync(join(engine, "userdata/secrets/tet/config.json"))) return;
    throw new Error("Pair this computer with your Tet home first.");
  }
  requireBinding(saved);
  const roster = await inspect(engine).catch(() => { throw new Error("Start Nostreka AI on this computer first."); });
  // Another person's home must never receive the owner's preferences or change them.
  if (!peerOwner(saved, roster)) throw new Error("Only the owner of this Seszat can share its settings.");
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
  const command = action === "on" ? ["connect", "--host", ...(use ? ["--use", use] : [])] : [action === "off" ? "disconnect" : "status"];
  const { status } = spawnSync(fileURLToPath(new URL("../seszat", import.meta.url)), ["settings-sync", ...command],
    { stdio: "inherit", env: { ...process.env, SESZAT_HOME: target.engine } });
  return status ?? 1;
}

if (import.meta.main) {
  try { process.exitCode = await main(process.argv.slice(2), process.env.NOSTREKA_HOME); } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
