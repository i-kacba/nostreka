// SPDX-License-Identifier: MPL-2.0
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { takeTraffic } from "./transport.mjs";

const daysKept = 30;
let keeping = false;

// Add what this process sent and received to { day: { service: { direct, relay } } }.
// The file never leaves this computer.
function save(file) {
  const counted = Object.entries(takeTraffic());
  if (!counted.length) return;
  let days = {};
  try { days = JSON.parse(readFileSync(file, "utf8")); } catch { /* The first write, or a damaged file. */ }
  const today = days[new Date().toISOString().slice(0, 10)] ??= {};
  for (const [service, { direct, relay }] of counted) {
    const row = today[service] ??= { direct: 0, relay: 0 };
    row.direct += direct;
    row.relay += relay;
  }
  const kept = Object.fromEntries(Object.entries(days).sort(([a], [b]) => a < b ? -1 : 1).slice(-daysKept));
  try {
    writeFileSync(file + ".tmp", JSON.stringify(kept, null, 2) + "\n", { mode: 0o600 });
    renameSync(file + ".tmp", file);
  } catch { /* Numbers are not worth interrupting a connection for. */ }
}

// The counters belong to the process, so its first file gets them all.
export function keepTraffic(file) {
  if (keeping) return;
  keeping = true;
  setInterval(save, 60_000, file).unref();
  process.on("exit", () => save(file));
}
