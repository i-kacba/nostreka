// SPDX-License-Identifier: MPL-2.0
import { hash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { chmodSync, constants, copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { mergeEngines } from "./engine.mjs";
import { migrateTetDatabase, migrateWorkDatabase } from "./tet.mjs";

class MigrationError extends Error {}
function requireState(ok, message) { if (!ok) throw new MigrationError(message); }
const stat = path => lstatSync(path, { throwIfNoEntry: false });
function directory(path) {
  requireState(stat(path)?.isDirectory() && realpathSync(path) === path, "Expected an absolute directory without links.");
  return path;
}
function regular(path) {
  requireState(stat(path)?.isFile(), "Expected a regular file. Check for missing files and links.");
  return path;
}
function json(path) {
  const raw = readFileSync(regular(path), "utf8");
  try { return JSON.parse(raw); } catch { throw new Error(`Invalid ${basename(path)}.`); }
}
function save(path, object) {
  writeFileSync(path, JSON.stringify(object) + "\n", { flag: "wx", mode: 0o600 });
}
function cold(path) {
  for (const suffix of ["-wal", "-journal"]) {
    const info = stat(path + suffix);
    requireState(!info || (info.isFile() && !info.size), "Use checkpointed offline copies without pending journals.");
  }
  return regular(path);
}
function readDb(path) {
  // Checkpointed copies can still be in WAL mode. Opening them must not create sidecars.
  return new DatabaseSync(`${pathToFileURL(cold(path))}?immutable=1`, { readOnly: true });
}
function checkDb(path) {
  using db = readDb(path);
  requireState(db.prepare("PRAGMA quick_check").get().quick_check === "ok", "Damaged SQLite input.");
}
function copyTree(from, to, { omit = [], databases = false } = {}) {
  const info = stat(from);
  if (!info) return;
  if (info.isDirectory()) {
    mkdirSync(to, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(from)) {
      if (omit.includes(name)) continue;
      // Shutdown can leave a private Tet socket. It holds no data.
      if (databases && /^[a-f0-9]{16}\.sock$/.test(name) && stat(join(from, name))?.isSocket()) continue;
      if (databases && /\.(sqlite|db)-(wal|shm|journal)$/.test(name)) {
        cold(join(from, name.replace(/-(wal|shm|journal)$/, "")));
        continue;
      }
      copyTree(join(from, name), join(to, name), { databases: databases && !["spaces", "space-staging"].includes(name) });
    }
    return;
  }
  regular(from);
  if (databases && /\.(sqlite|db)$/.test(from)) cold(from);
  if (stat(to)) {
    requireState(readFileSync(regular(to)).equals(readFileSync(from)), "Two different files have the same destination.");
    return;
  }
  copyFileSync(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  chmodSync(to, 0o600);
}

function identity(data, operator, localOwner = false) {
  const id = readFileSync(regular(join(data, "environment-id")), "utf8").trim();
  requireState(id, "Missing environment ID.");
  const person = operator?.person;
  const oidc = join(data, "oidc.json");
  requireState(!stat(join(data, "local-owner.json")), "Expected an original, unconverted home.");
  requireState(!localOwner || person, "A local owner requires the individually paired agent.");
  let owner;
  if (person) {
    const settings = json(oidc);
    const { subject, accountId, prefix } = person;
    requireState(typeof subject === "string" && subject && subject.trim() === subject && accountId === operator.accountId &&
      Array.isArray(settings.ownerSubjects) && settings.ownerSubjects.length === 1 && settings.ownerSubjects[0] === subject &&
      (settings.environmentOwnerSubject === undefined || settings.environmentOwnerSubject === subject) &&
      typeof prefix === "string" && prefix === (settings.sessionSubjectPrefix ?? "oidc:"),
      "The agent must be paired with its only OIDC owner.");
    if (localOwner) {
      const { ownerNames, ownerProfiles, ownerUsers } = settings;
      const valid = (map, check) => map === undefined || (map && typeof map === "object" && !Array.isArray(map) &&
        Object.entries(map).every(([key, value]) => key === subject && typeof value === "string" && check(value)));
      requireState(/^[a-z][a-z0-9_-]*:$/.test(prefix) && !["peer:", "mcp-approval:"].includes(prefix) &&
        valid(ownerNames, value => value && value === value.trim()) &&
        valid(ownerProfiles, value => /^[a-z][a-z0-9-]*$/.test(value)) &&
        valid(ownerUsers, () => false), "Review the agent's owner profile or Linux user mapping.");
      owner = { environmentId: id, ownerSubjects: [subject], sessionSubjectPrefix: prefix, ownerNames, ownerProfiles };
    }
  } else requireState(!stat(oidc), "Only an individually paired agent may retain OIDC settings.");
  // A retired person's closed threads stay in the original agent with their owner unchanged.
  // Never import a second person's history from the other engine or resume their work.
  using db = readDb(join(data, "state.sqlite"));
  const other = db.prepare(`SELECT 1 FROM orchestration_v2_projection_threads
    WHERE json_extract(payload_json, '$.ownerSubject') IS NOT NULL
      AND (? IS NULL OR payload_json->>'$.ownerSubject' = ? OR
        (deleted_at IS NULL AND payload_json->>'$.settledAt' IS NULL AND payload_json->>'$.archivedAt' IS NULL)) LIMIT 1`)
    .get(person?.subject ?? null, person?.subject ?? null);
  requireState(!other, "The engine contains threads with a separate owner that cannot be merged.");
  return { id, owner };
}

// The two devices retain their original roles, manager pins and revocation records.
// A common local username is not evidence that they belong to the same person.
function verifyBindings(agent, tet, engineId, contactId) {
  const valid = id => typeof id === "string" && /^[\w-]{43}$/.test(id);
  requireState(engineId !== contactId && agent.environmentId === engineId && tet.environmentId === contactId &&
    agent.hostOnly === true && !agent.owner && !tet.hostOnly && !tet.home && tet.owner === `local:${contactId}` &&
    !tet.person && [agent, tet].every(b => !b.storageOnly && !b.browserOnly && valid(b.managerId) && valid(b.accountId) &&
      b.credentials?.origin && b.credentials.pinnedOrigin === b.credentials.origin) &&
    agent.accountId === tet.accountId && agent.managerId === tet.managerId &&
    ["origin", "instance", "salt"].every(k => agent.credentials[k] && agent.credentials[k] === tet.credentials[k]),
    "Expected an agent and a dedicated Tet paired with the same owner and Connect server.");
}

function settings(agent, tet, dest, home) {
  const read = data => stat(join(data, "settings.json")) ? json(join(data, "settings.json")) : {};
  const work = read(agent), privateSettings = read(tet);
  const syncFiles = ["settings-sync-state.json", "settings-sync-host.json", "settings-sync-host-state.json"];
  requireState(!["settings-sync.json", ...syncFiles].some(name => stat(join(tet, name))),
    "Resolve shared preferences on the dedicated engine before merging.");
  for (const name of syncFiles) copyTree(join(agent, name), join(dest, name));
  for (const [name, profile] of Object.entries(privateSettings.providerInstances ?? {})) {
    requireState(profile.applicationOnly === true, "Review the dedicated engine’s non-reserved provider before merging.");
    work.providerInstances ??= {};
    requireState(!Object.hasOwn(work.providerInstances, name) ||
      JSON.stringify(work.providerInstances[name]) === JSON.stringify(profile), "Conflicting provider instances.");
    Object.defineProperty(work.providerInstances, name, { value: profile, enumerable: true, configurable: true });
  }
  if (Object.keys(work).length) save(join(dest, "settings.json"), work);
  if (stat(join(agent, "settings-sync.json"))) {
    const sync = json(join(agent, "settings-sync.json"));
    const file = basename(sync.tokenFile);
    requireState(file.startsWith("settings-sync-token-") && stat(join(dest, "secrets", file))?.isFile(),
      "Missing shared settings credential.");
    sync.tokenFile = join(home, "userdata/secrets", file);
    save(join(dest, "settings-sync.json"), sync);
  }
}

export function migrateBoth({ agent, operator = agent, tet, output, home = output, localOwner = false, agentManagementOnly = false }) {
  requireState([agent, tet, operator, output, home].every(path => typeof path === "string" && isAbsolute(path)),
    "Use absolute paths for --agent, --tet and --output, and optionally --operator and --home.");
  const work = directory(join(directory(agent), "userdata"));
  if (stat(join(work, "secrets"))) directory(join(work, "secrets"));
  const op = directory(join(directory(operator), "userdata/secrets"));
  const personal = directory(join(directory(tet), "userdata"));
  const folder = directory(join(directory(join(personal, "secrets")), "tet"));
  requireState(resolve(home) === home && resolve(output) === output &&
    directory(dirname(output)) && !stat(output) && [agent, operator, tet].every(dir => !output.startsWith(dir + sep)),
    "Use a new output directory outside both source trees.");
  const external = stat(join(op, "seszat.json"));
  const bindingName = external ? "seszat.json" : "connect.json";
  const binding = json(join(op, bindingName));
  const { id: engineId, owner } = identity(work, external ? binding : null, localOwner);
  const { id: contactId } = identity(personal);
  // Only the engine that owns state.sqlite can supply the signing key for its sessions.
  const signingKey = "server-signing-key.bin";
  const key = stat(join(work, "secrets", signingKey));
  requireState(key?.isFile() && key.size === 32, "Include the original agent session signing key.");
  requireState(external || !binding.person, "An individual pairing requires the original external operator.");
  const contact = json(join(folder, "connect.json"));
  const config = json(join(folder, "config.json"));
  verifyBindings(binding, contact, engineId, contactId);
  requireState(config.tetOnly === true && config.homeEnvironmentId === contactId && config.owner === contact.owner &&
    config.hosts?.length === 1 && config.hosts[0].environmentId === contactId && config.devices?.length === 1 &&
    !config.connectFile && !config.mergedEngineId && !Object.hasOwn(config, "mergedOwnerSubject") && !stat(join(work, "secrets/tet/config.json")) &&
    !(external && stat(join(op, "connect.json"))), "Review conflicting roles or bindings before merging.");
  checkDb(join(folder, "tet.sqlite"));
  checkDb(join(directory(join(folder, "tasks")), "tasks.db"));
  requireState(binding.credentials.publicKey && contact.credentials.publicKey &&
    binding.credentials.publicKey !== contact.credentials.publicKey, "Expected two distinct paired devices.");
  const contactDevice = hash("sha256", contact.credentials.publicKey, "base64url");
  const contactFile = join(folder, "connect.json");
  for (const file of [join(op, bindingName), contactFile]) {
    using history = readDb(file + ".fleet.sqlite");
    history.prepare("SELECT id, operator, retired FROM routes LIMIT 0").all();
    history.prepare("SELECT id FROM blocked LIMIT 0").all();
    if (file !== contactFile) continue;
    // Management of the private engine cannot authorize changes to the agent.
    const scope = history.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='contact_scope'").get() &&
      history.prepare("SELECT managed FROM contact_scope WHERE operator=?").get(contactDevice);
    requireState(scope, "Refresh the dedicated Tet pairing with this release before making new offline copies.");
    requireState(scope.managed === 0 || (scope.managed === 1 && agentManagementOnly === true),
      "A device can manage the dedicated Tet engine. Confirm agent-only management with --agent-management-only.");
  }
  if (external) {
    using sessions = readDb(join(op, "seszat.json.lock"));
    sessions.prepare("SELECT tag, route FROM sessions LIMIT 0").all();
  }
  if (operator !== agent && stat(join(work, "secrets"))) {
    const dir = join(work, "secrets");
    requireState(!["connect.json", "seszat.json", "work.sqlite"].some(name => stat(join(dir, name))),
      "The engine and operator both contain pairing data. Choose one operator.");
  }
  const dest = join(output, "userdata.partial"), secrets = join(dest, "secrets"), target = join(secrets, "tet");
  mkdirSync(output, { mode: 0o700 });
  try {
    mkdirSync(target, { recursive: true, mode: 0o700 });
    const report = mergeEngines({ agent: join(work, "state.sqlite"), tet: join(personal, "state.sqlite"),
      output: join(dest, "state.sqlite") });
    for (const data of [work, personal]) {
      for (const name of ["attachments", "conversations", "html-versions", "browser-artifacts", "themes"]) {
        copyTree(join(data, name), join(dest, name));
      }
    }
    copyTree(join(agent, "workflows"), join(output, "workflows"));
    requireState(!stat(join(tet, "workflows")) || !readdirSync(directory(join(tet, "workflows"))).length,
      "Review dedicated workflow definitions before enabling them on an agent.");
    if (owner) save(join(dest, "local-owner.json"), owner);
    else {
      for (const name of ["oidc.json", "nostreka-account.json"]) copyTree(join(work, name), join(dest, name));
    }
    for (const name of ["environment-id", "keybindings.json", "model-routing.sqlite"]) {
      copyTree(join(work, name), join(dest, name), { databases: true });
    }
    const omit = ["tet", "seszat.json", "connect.json", "connect.json.lock", "connect.json.lock-journal",
      "seszat.json.lock", "seszat.json.lock-journal", "tasks-bridge.json", "seszat.json.connected", "connect.json.connected",
      "seszat.json.peer", "connect.json.peer", "addons.json.lock"];
    if (stat(join(work, "secrets"))) {
      copyTree(join(work, "secrets"), secrets, { omit, databases: true });
    }
    if (operator !== agent) copyTree(op, secrets, { omit: [...omit, signingKey], databases: true });
    save(join(secrets, "seszat.json"), { ...binding, home });
    if (external) {
      copyTree(join(op, "seszat.json.lock"), join(secrets, "seszat.json.lock"));
    } else {
      // The external listener looks up revocations and peer history beside its new binding.
      for (const suffix of [".fleet.sqlite", ".peers.sqlite"]) {
        const from = join(secrets, "connect.json" + suffix), to = join(secrets, "seszat.json" + suffix);
        requireState(!stat(to), "Conflicting Connect histories. Review the previous operator.");
        if (stat(from)) renameSync(from, to);
      }
    }
    settings(work, personal, dest, home);
    copyTree(folder, target, { databases: true, omit: ["config.json", "managed-status.json", "lock", "tet.sqlite.lock", "tet.log", "tet.log.1",
      "tasks-local.json", "connect.json.connected", "connect.json.lock", "connect.json.lock-journal"] });
    const tetDb = join(target, "tet.sqlite");
    report.references = migrateTetDatabase(tetDb, contactId, engineId);
    const jobs = join(secrets, "work.sqlite");
    if (stat(jobs)) {
      report.jobs = migrateWorkDatabase(tetDb, jobs, engineId, contactDevice,
        hash("sha256", binding.credentials.publicKey, "base64url"));
    }
    // The local SDK grant and runtime descriptors belonged to the old private engine.
    // The supervisor issues a new local session. Device grants stay in tet.sqlite.
    for (const key of ["hosts", "sessionId", "expiresAt", "ownerLibrary", "ownerSubject", "socket", "hostPid", "pid", "port"]) delete config[key];
    if (binding.person) config.mergedOwnerSubject = binding.person.subject;
    save(join(target, "config.json"), { ...config, tetOnly: false, mergedEngineId: engineId });
    // A killed process leaves an incomplete sibling that setup cannot mistake for a home.
    renameSync(dest, join(output, "userdata"));
    return report;
  } catch (error) {
    rmSync(output, { recursive: true, force: true });
    throw error;
  }
}

if (import.meta.main) {
  try {
    process.umask(0o077);
    const { values } = parseArgs({ options: {
      ...Object.fromEntries(["agent", "operator", "tet", "output", "home"].map(key => [key, { type: "string" }])),
      "local-owner": { type: "boolean" },
      "agent-management-only": { type: "boolean" },
    } });
    const result = migrateBoth({ ...values, localOwner: values["local-owner"], agentManagementOnly: values["agent-management-only"] });
    console.log(JSON.stringify({ imported: result.imported, skipped: result.skipped,
      references: result.references, jobs: result.jobs, locationEnvironmentsToReattach: result.locationEnvironments.length }));
  } catch (error) {
    // Driver errors and invalid JSON can contain a row, credentials or private paths.
    const hint = error instanceof MigrationError ? error.message :
      error.message.startsWith("Rules & Skills limited") ? "Review rules and Git sources limited to the old Tet engine." :
      error.message.startsWith("A Space keeps") ? "Move Space files stored on the agent to the Tet home first." :
      error.message.includes("moved outside the grant's Space") ? "A job moved to another Space. Resolve its assignment before merging." :
      error.message.startsWith("A thread is still") ? "Finish pending thread moves before copying." :
      error.message.includes("migration 36") || error.message.includes("schema") ? "Use matching Seszat schemas at migration 36." :
      "Check the offline databases, Connect histories and conflicting records.";
    console.error("Migration stopped.", hint);
    process.exitCode = 1;
  }
}
