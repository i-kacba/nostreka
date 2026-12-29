// SPDX-License-Identifier: MPL-2.0
// Release jobs that the person's home may ask this computer for by name. The operator of this computer names them in
// userdata/secrets/release-jobs.json, together with the command that knows how. Only names, inputs and results leave here.
//
// `command run` gets { id, job, ...inputs } as JSON on standard input. `command show ID` prints what became of it as JSON
// with a `state`, and fails for an ID it doesn't know. The same ID never does finished work again, goes on after an
// interruption and is refused while it is at work.
import { execFile, spawn } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { fail } from "../shared/seszat.mjs";

const uuid = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/, jobName = /^[a-z][a-z\d-]{0,63}$/, inputName = /^[a-z][A-Za-z\d_]{0,63}$/;
const states = ["done", "later", "held", "running"];
const simple = value => Number.isSafeInteger(value) || (typeof value === "string" && value.length <= 1000);
const plain = value => !!value && typeof value === "object" && !Array.isArray(value);

export const validJob = name => typeof name === "string" && jobName.test(name);
export const validInputs = inputs => plain(inputs) && Object.keys(inputs).length <= 20 && Object.entries(inputs).every(([name, value]) =>
  inputName.test(name) && !["id", "job"].includes(name) && (simple(value) || (Array.isArray(value) && value.length <= 100 && value.every(simple))));

// Read each time, so a name taken off the list counts at once. A file that others can change allows nothing.
export function releaseJobs(home) {
  try {
    const file = join(home, "userdata/secrets/release-jobs.json"), info = lstatSync(file);
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o022)) return { jobs: [] };
    const { command, jobs } = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(command) || !command.every(part => typeof part === "string") || !isAbsolute(command[0] ?? "") ||
        !Array.isArray(jobs) || !jobs.every(validJob)) return { jobs: [] };
    return { command, jobs: [...new Set(jobs)] };
  } catch { return { jobs: [] }; }
}

// `settings` gives the command and the allowed names, and `patience` is how long a new request waits for an early refusal.
export function createReleaseJobs(db, settings, patience = 10_000) {
  db.exec("CREATE TABLE IF NOT EXISTS release_jobs (id TEXT PRIMARY KEY, request TEXT NOT NULL, refused INTEGER NOT NULL DEFAULT 0)");
  const sql = db.createTagStore();

  async function show(id, { command }) {
    if (!command) return;
    let found;
    try {
      const { stdout } = await promisify(execFile)(command[0], [...command.slice(1), "show", id], { timeout: 30_000, maxBuffer: 1 << 20 });
      found = JSON.parse(stdout);
    } catch { return; }
    if (!states.includes(found?.state)) return;
    const { state, reason, result } = found;
    return { state, ...(typeof reason === "string" && { reason: reason.slice(0, 2500) }), ...(state === "done" && plain(result) && { result }) };
  }
  // "unconfirmed" means that nobody can say. Asking again with the same ID is safe then.
  const outcome = async (id, config) => await show(id, config) ??
    { state: sql.get`SELECT refused FROM release_jobs WHERE id=${id}`?.refused ? "refused" : "unconfirmed" };

  // It outlives this process, because the channel that asked may close long before a release is out.
  const start = ({ command }, request) => new Promise(resolve => {
    const child = spawn(command[0], [...command.slice(1), "run"], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
    const timer = setTimeout(resolve, patience);
    child.once("error", () => { clearTimeout(timer); resolve(true); });
    child.once("exit", code => { clearTimeout(timer); resolve(code !== 0); });
    child.stdin.on("error", () => {});
    child.stdin.end(request);
    child.unref();
  });

  // `lookup` only says what became of an earlier request: null means that it never got here. `confirm` asks the home once
  // more whether the person still agrees, right before the job starts.
  return async ({ commandId: id, lookup, job, inputs, confirm }, signal) => {
    if (!uuid.test(id ?? "") || !validJob(job) || !validInputs(inputs)) fail(400, "Invalid release job.");
    const config = settings(), request = JSON.stringify({ ...inputs, id, job });
    const sent = sql.get`SELECT request FROM release_jobs WHERE id=${id}`;
    if (sent && sent.request !== request) fail(409, "This request was already used for another job.");
    if (lookup) return sent ? outcome(id, config) : null;
    if (!config.jobs.includes(job)) fail(403, "This computer doesn’t offer this job.");
    if (sent) {
      const known = await show(id, config);
      if (known?.state === "done") return known;
    }
    if (await confirm?.() !== true) fail(403, "The person's consent could not be confirmed.");
    signal?.throwIfAborted();
    // Written before the job starts, so its answer can be read after a crash in between.
    sql.run`INSERT INTO release_jobs (id,request) VALUES (${id},${request}) ON CONFLICT (id) DO UPDATE SET refused=0`;
    const failed = await start(config, request);
    const known = await show(id, config);
    if (known) return known;
    if (!failed) return { state: "unconfirmed" };
    if (db.isOpen) sql.run`UPDATE release_jobs SET refused=1 WHERE id=${id}`;
    return { state: "refused" };
  };
}

export const localReleaseJobs = (db, home) => createReleaseJobs(db, () => releaseJobs(home));
