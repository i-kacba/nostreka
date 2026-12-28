// SPDX-License-Identifier: MPL-2.0
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { writePrivateJsonAtomic } from "./private-json.mjs";
import { readManagedTree } from "./managed-reader.mjs";

const errors = new Set([
  "missing_root", "invalid_root", "unsafe_owner", "unsafe_permissions", "incomplete_tree",
  "invalid_entry", "unsafe_file_type", "limit_exceeded", "duplicate_key", "budget_exceeded",
  "concurrent_swap", "io_error",
]);

function readExistingLastSuccess(file) {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    return typeof raw?.lastSuccessAt === "string" ? raw.lastSuccessAt : null;
  } catch {
    return null;
  }
}

// Installation settings never come from the portable home or a guidance request.
export async function startManagedGuidance(store, tetDir, changed, env = process.env) {
  const base = env.NOSTREKA_TET_DATA_ROOT;
  const root = base ? join(base, "managed") : env.NOSTREKA_MANAGED_DIR;
  if (base && !isAbsolute(base)) return;
  const file = join(base || tetDir, "managed-status.json");
  if (!root && !lstatSync(file, { throwIfNoEntry: false })) return;
  let enrolled = !base || !!store.snapshot();
  let lastSuccessAt = readExistingLastSuccess(file) ?? store.status?.()?.lastSuccessAt ?? null;
  let lastAttemptAt = null;
  let observedDigest = null;
  let errorCode = null;

  function writeReceipt() {
    const accepted = store.snapshot();
    const withdrawn = accepted?.entries.length === 0;
    const enabled = store.isEnabled ? store.isEnabled() : true;
    const effectiveWorkRule = store.hasEffectiveWorkRule ? Boolean(store.hasEffectiveWorkRule()) : false;
    const receipt = {
      format: "nostreka-managed-guidance-status.v1",
      state: errorCode ? "rejected" : !root || !enrolled ? "unconfigured" : withdrawn ? "withdrawn" : "accepted",
      enabled,
      effectiveWorkRule,
      observedDigest,
      acceptedDigest: accepted?.digest ?? null,
      withdrawn,
      entryCount: accepted?.entries.length ?? 0,
      revision: accepted?.revision ?? 0,
      lastAttemptAt,
      lastSuccessAt: lastSuccessAt ?? accepted?.acceptedAt ?? null,
      errorCode,
    };
    store.setStatus?.(receipt);
    writePrivateJsonAtomic(file, receipt);
  }

  async function refresh() {
    lastAttemptAt = new Date().toISOString();
    observedDigest = null;
    errorCode = null;
    let accepted = store.snapshot();
    try {
      // An absent optional selector is normal until the installation supplies it.
      if (root && !enrolled) enrolled = !!lstatSync(root, { throwIfNoEntry: false });
      if (root && enrolled) {
        const candidate = await readManagedTree(root);
        observedDigest = candidate.digest;
        const previous = accepted?.digest;
        accepted = store.accept(candidate, new Date().toISOString());
        lastSuccessAt = new Date().toISOString();
        if (previous !== accepted.digest) changed();
      } else if (!lstatSync(file, { throwIfNoEntry: false })) {
        return;
      }
    } catch (error) {
      errorCode = errors.has(error.code) ? error.code : "io_error";
      if (/^sha256:[a-f0-9]{64}$/.test(error.digest)) observedDigest = error.digest;
    }
    writeReceipt();
  }

  // Allow the home to refresh the value-free receipt immediately when the user toggles
  // the managed source or edits entries affecting local work resolution.
  store.bindReceiptWriter?.(() => {
    try {
      if (enrolled || lstatSync(file, { throwIfNoEntry: false })) writeReceipt();
    } catch { /* ignore */ }
  });

  // A failed receipt write must not take the home down or stop future reads.
  const attempt = () => refresh().catch(() => console.warn("Could not update managed guidance status."));
  await attempt();
  if (!root) return;
  let pending;
  const timer = setInterval(() => {
    pending ??= attempt().finally(() => { pending = null; });
  }, 60_000).unref();
  return async () => {
    clearInterval(timer);
    store.bindReceiptWriter?.(null);
    await pending;
  };
}
