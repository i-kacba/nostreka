// SPDX-License-Identifier: MPL-2.0
// Moves this computer to the new Fleet of the same sign-in account. Only the
// owner of each binding changes. The keys, conversations and other people's
// bindings on this computer stay.
import { DatabaseSync } from "node:sqlite";
import { lstatSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Connect } from "../overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";
import { binding, bindingPath, listen, offeredServices, requireBinding } from "./pair.mjs";

// The accepted owner is written down before Connect may change it, so an
// interrupted move can finish without another code.
const pendingPath = file => file + ".move";

function pendingOwner(file) {
  if (!lstatSync(pendingPath(file), { throwIfNoEntry: false })) return null;
  return binding(pendingPath(file)).owner;
}

function savePending(file, owner) {
  const next = pendingPath(file) + ".next";
  writeFileSync(next, JSON.stringify({ owner }), { mode: 0o600, flush: true });
  renameSync(next, pendingPath(file));
}

function replaceOwner(file, previous, managerId) {
  using lock = new DatabaseSync(file + ".pair.lock", { timeout: 0 });
  lock.exec("BEGIN EXCLUSIVE");
  if (JSON.stringify(binding(file)) !== JSON.stringify(previous)) throw new Error("Binding changed.");
  const next = file + ".next", data = { ...previous, managerId };
  requireBinding(data);
  writeFileSync(next, JSON.stringify(data), { mode: 0o600, flush: true });
  renameSync(next, file);
  rmSync(pendingPath(file), { force: true });
}

async function operators(homes) {
  const files = new Map();
  for (const home of new Set(homes)) {
    for (const file of [bindingPath(home), bindingPath(home, true), join(home, "userdata/secrets/tet/connect.json")]) {
      const saved = binding(file);
      if (saved) files.set(file, { home, file, saved });
    }
  }
  return Promise.all(Array.from(files.values(), async entry => {
    requireBinding(entry.saved);
    const client = await Connect.restore(entry.saved.credentials);
    const status = await client.status().catch(error => {
      // An operator that was removed has nothing to move.
      if (error.status !== 401) throw error;
      return null;
    });
    return { ...entry, client, status };
  }));
}

async function finish(entry, owner) {
  const { client, saved, file, home } = entry;
  const status = await client.status();
  const self = status.devices?.find(d => d.id === client.id);
  // A computer paired from the desktop has no account in its binding.
  if (saved.accountId !== undefined && status.accountId !== saved.accountId || self?.approvedBy !== owner) return false;
  replaceOwner(file, saved, owner);
  // Other services read the file again by themselves.
  if (saved.hostOnly) listen(home, saved.home);
  return true;
}

// Resolves to the operators that still wait for a code.
export async function movable(homes) {
  const waiting = [];
  let finished = 0, unfinished = false;
  for (const entry of await operators(homes)) {
    if (!entry.status || entry.status.status !== "connected") continue;
    const owner = pendingOwner(entry.file);
    if (owner && await finish(entry, owner)) finished++;
    else if (owner && entry.status.devices.find(d => d.id === entry.client.id)?.approvedBy !== entry.saved.managerId) unfinished = true;
    else if (entry.status.replacement) waiting.push(entry);
  }
  // Connect names another owner than the binding, so the service here has no access. Never call that moved.
  if (unfinished) throw Object.assign(new Error("This computer has not finished moving."), { status: 409, code: "move-unfinished" });
  return { waiting, finished, at: waiting[0]?.status.replacement.at, restored: waiting[0]?.status.replacement.restored };
}

export const describe = ({ client, saved, status }) => ({ id: client.id, name: (client.name || "Nostreka").trim().slice(0, 60),
  services: offeredServices(saved.owner, saved.hostOnly, saved.storageOnly, saved.browserOnly),
  home: status.routes.some(r => r.host === client.id && !r.pending && ["tet", "guidance"].includes(r.service)) });

export async function agree(waiting, move) {
  for (const { file, client } of waiting) {
    savePending(file, move.owner);
    await client.agreeToMove(move);
  }
}

export async function complete(waiting, owner) {
  for (const entry of waiting) {
    if (!await finish(entry, owner)) throw new Error("Connect has not moved this computer.");
  }
}

const polish = /^pl/i.test(process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || "");
const t = (en, pl) => polish ? pl : en;

async function main(home) {
  const { waiting, finished, at, restored } = await movable([home]);
  const moved = name => console.log(t(`${name} moved. Agents work as before.`, `${name} przeniesiony. Agenci działają bez zmian.`));
  if (!waiting.length) {
    if (finished) return moved("Nostreka");
    return console.log(t("This computer already belongs to your current Fleet.", "Ten komputer należy już do Twojej obecnej Floty."));
  }
  const date = new Date(at), today = date.toDateString() === new Date().toDateString();
  const time = date.toLocaleTimeString(polish ? "pl" : "en", { hour: "numeric", minute: "2-digit" });
  const day = date.toLocaleDateString(polish ? "pl" : "en", { day: "numeric", month: "long" });
  const when = today ? t(`today at ${time}`, `dzisiaj o ${time}`) : t(`on ${day} at ${time}`, `${day} o ${time}`);
  console.log(restored ? t(`The previous Fleet was restored on your account ${when}.`, `Na Twoim koncie przywrócono poprzednią Flotę, ${when}.`)
    : t(`A new Fleet was started on your account ${when}.`, `Na Twoim koncie założono nową Flotę, ${when}.`));
  console.log(t("Enter the code from the device where you started it. Don’t enter a code someone else gave you.",
    "Wpisz kod z urządzenia, na którym ją zakładasz. Nie wpisuj kodu od innej osoby."));
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (let left = 3; left > 0;) {
      const code = await terminal.question(t("Code: ", "Kod: "));
      if (!code.trim()) return;
      if (!/^\d{6}$/.test(code.replace(/\s/g, ""))) {
        console.log(t("The code has six digits.", "Kod ma sześć cyfr."));
        continue;
      }
      try {
        let owner;
        await waiting[0].client.moveComputer(code, { hosts: waiting.map(describe), agree: move => {
          owner = move.owner;
          return agree(waiting, move);
        } });
        await complete(waiting, owner);
        return moved(describe(waiting[0]).name);
      } catch (error) {
        if (error.code !== "wrong-code") throw error;
        left--;
        console.log(left ? t(`Code doesn’t match. Attempts left: ${left}.`, `Kod nie pasuje. Pozostałe próby: ${left}.`)
          : t("Too many attempts. Enter the new code from the other device.", "Za dużo prób. Wpisz nowy kod z tamtego urządzenia."));
      }
    }
    process.exitCode = 1;
  } finally { terminal.close(); }
}

if (import.meta.main) {
  process.umask(0o077);
  main(process.env.NOSTREKA_HOME).catch(error => {
    console.error(error.code === "move-timeout" ? t("The other device doesn’t answer. Keep the code open on it and try again.",
      "Tamto urządzenie nie odpowiada. Zostaw na nim otwarty kod i spróbuj ponownie.")
      : t("Couldn’t move this computer. Check the connection and run the command again.",
        "Nie udało się przenieść komputera. Sprawdź połączenie i uruchom polecenie ponownie."));
    process.exitCode = 1;
  });
}
