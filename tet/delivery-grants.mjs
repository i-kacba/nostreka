// SPDX-License-Identifier: MPL-2.0
// Where the person lets Nostreka act on pull requests for them. A consent names one repository, base branch, computer and
// account, and each action has its own. Nothing is allowed without one, and reviews alone never allow anything.
import { randomUUID } from "node:crypto";
import { fail } from "../shared/seszat.mjs";
import { pullLink } from "./pull-reviews.mjs";

const actions = ["merge", "update", "retry", "release"];
const text = (value, most = 250) => typeof value === "string" && value.trim() && value.length <= most ? value.trim() : fail(400, "Invalid consent.");

// `hosts` lists the work computers with the actions each can carry out, `targets` asks one of them about a repository and
// `perform` has one carry out an action.
export function createDeliveryGrants(db, { hosts, targets, handovers, task, active, perform, now = Date.now }) {
  db.exec(`CREATE TABLE IF NOT EXISTS tet_delivery_grants (id TEXT PRIMARY KEY, spaceId TEXT NOT NULL, repository TEXT NOT NULL,
    base TEXT NOT NULL, data TEXT NOT NULL, UNIQUE (spaceId,repository,base));
    CREATE TABLE IF NOT EXISTS tet_pull_actions (id TEXT PRIMARY KEY, environmentId TEXT NOT NULL, request TEXT NOT NULL)`);
  const sql = db.createTagStore();
  const open = row => row && { id: row.id, repository: row.repository, base: row.base, ...JSON.parse(row.data) };
  const at = () => new Date(now()).toISOString();
  const able = id => hosts().find(host => host.environmentId === id);

  function read(space, excludedHost) {
    const computers = hosts().filter(host => host.environmentId !== excludedHost);
    return {
      grants: sql.all`SELECT * FROM tet_delivery_grants WHERE spaceId=${space.id} ORDER BY repository,base`.map(open).map(grant => {
        const host = computers.find(row => row.environmentId === grant.environmentId);
        return { ...grant, actions: Object.keys(grant.actions), host: host?.name ?? grant.host, ready: !!host?.ready, supported: host?.actions ?? [] };
      }),
      hosts: computers.filter(host => host.ready && host.actions.length).map(({ environmentId, name, actions }) => ({ environmentId, name, actions })),
    };
  }

  async function add(space, { repository, base, environmentId, accountId, actions: wanted }, signal) {
    const chosen = [...new Set(Array.isArray(wanted) ? wanted : [])];
    const branch = text(base), host = able(environmentId);
    if (!host?.ready) fail(503, "Reconnect to the selected computer.");
    if (!chosen.length || !chosen.every(action => host.actions.includes(action))) fail(400, "Choose what this computer can do.");
    // The computer names the account. The page only says which one the person saw.
    const found = await targets(environmentId, { repository: text(repository) }, signal);
    signal?.throwIfAborted();
    if (found.accountId !== accountId) fail(409, "Another account is signed in on that computer now. Check it and try again.");
    if (!found.branches.includes(branch)) fail(400, "This branch is not in the repository.");
    if (!active(space.id)) fail(409, "This Space changed. Open it again.");
    const since = at();
    const data = { environmentId, host: host.name, accountId, account: found.account, actions: Object.fromEntries(chosen.map(action => [action, since])) };
    const { changes } = sql.run`INSERT INTO tet_delivery_grants VALUES (${randomUUID()},${space.id},${found.repository},${branch},${JSON.stringify(data)}) ON CONFLICT DO NOTHING`;
    if (!changes) fail(409, "This repository and branch are already on the list.");
  }

  function change(space, { id, action, on }, excludedHost) {
    const row = open(sql.get`SELECT * FROM tet_delivery_grants WHERE id=${id} AND spaceId=${space.id}`) ?? fail(404, "This consent is gone.");
    if (!actions.includes(action) || typeof on !== "boolean") fail(400, "Invalid consent.");
    if (on && row.environmentId === excludedHost) fail(403, "Choose a remote work host.");
    if (on === !!row.actions[action]) return;
    if (on && !able(row.environmentId)?.actions.includes(action)) fail(409, "This computer can’t do that yet.");
    // Switched on again, it is a new consent. What was handed over before it stays with the person.
    if (on) row.actions[action] = at();
    else delete row.actions[action];
    const { environmentId, host, accountId, account } = row;
    sql.run`UPDATE tet_delivery_grants SET data=${JSON.stringify({ environmentId, host, accountId, account, actions: row.actions })} WHERE id=${id}`;
  }

  const consent = (op, base) => open(sql.get`SELECT * FROM tet_delivery_grants WHERE spaceId=${op.spaceId}
    AND repository=${op.id.slice(0, op.id.lastIndexOf("#"))} AND base=${base}`);

  const mergers = op => sql.all`SELECT * FROM tet_delivery_grants WHERE spaceId=${op.spaceId} AND repository=${op.id.slice(0, op.id.lastIndexOf("#"))}`
    .map(open).filter(grant => grant.actions.merge && Date.parse(op.handedAt) >= Date.parse(grant.actions.merge));

  const grants = {
    read, add, change,

    // Whether the person lets the home merge this one, as far as that can be told before a computer names its base branch.
    automatic: op => !op.external && !!op.handedAt && active(op.spaceId) && mergers(op).length > 0,
    enrolled: (spaceId, repository) => active(spaceId) && sql.all`SELECT * FROM tet_delivery_grants WHERE spaceId=${spaceId} AND repository=${repository}`
      .some(row => open(row).actions.merge),
    covers: (op, base) => mergers(op).some(grant => grant.base === base),
    // The computer and account that read the pull request. An action still needs the consent for its own branch.
    reader(op) {
      const found = mergers(op), grant = found.find(row => able(row.environmentId)?.ready) ?? found[0];
      return grant && { environmentId: grant.environmentId, accountId: grant.accountId };
    },
    // What on its tasks keeps a pull request back: one is enough. An answer of the person counts until an agent takes it up.
    async holds(op, signal) {
      const tasks = await Promise.all(op.tasks.filter(link => !link.closed).map(link => task(link, signal)));
      return tasks.length ? tasks.map(row => row.stage).find(stage => ["paused", "decide", "answered"].includes(stage)) : "closed";
    },
    // What became of a request, or null when it never left.
    async outcome(commandId, signal) {
      const asked = sql.get`SELECT environmentId, request FROM tet_pull_actions WHERE id=${commandId}`;
      return asked ? perform(asked.environmentId, { ...JSON.parse(asked.request), commandId, lookup: true }, signal) : null;
    },

    // Carries out one action on the computer and account the person chose, never on another one. After a lost answer the
    // same `commandId` says what became of it, also when the consent is gone by then. Whether the change is ready, so its
    // review and checks, is for the caller to know. `ready` looks at the handover once more, together with the consent.
    async run({ commandId, action, pull, head, base, checkUrl, ready }, signal) {
      const { repository, number } = pullLink(pull);
      const asked = sql.get`SELECT environmentId, request FROM tet_pull_actions WHERE id=${commandId}`;
      if (asked) {
        const saved = JSON.parse(asked.request);
        if (JSON.stringify({ ...saved, action, repository, number, base, head, checkUrl }) !== asked.request) fail(409, "This request was already used for another action.");
        const result = await perform(asked.environmentId, { ...saved, commandId, lookup: true }, signal);
        if (result) return { allowed: true, ...result };
      }
      const op = await handovers.receipt(pull, signal);
      const grant = op && consent(op, base);
      if (!grant) return { allowed: false, reason: "manual" };
      const { environmentId, accountId } = grant;
      let answer;
      const agreed = async () => (answer = await grants.permits({ pull, action, environmentId, accountId, base, head, ready }, signal)).allowed;
      if (!await agreed()) return answer;
      const request = { action, repository, number, accountId, base, head, checkUrl };
      sql.run`INSERT OR REPLACE INTO tet_pull_actions VALUES (${commandId},${environmentId},${JSON.stringify(request)})`;
      try {
        // Reaching the computer and reading the pull request take a while, so it asks again right before it acts.
        return { allowed: true, ...await perform(environmentId, { ...request, commandId, confirm: agreed }, signal) };
      } catch (error) {
        if (!answer.allowed) return answer;
        throw error;
      }
    },

    remove(space, id) { sql.run`DELETE FROM tet_delivery_grants WHERE id=${id} AND spaceId=${space.id}`; },

    // Asked right before each action, also a delayed one, with what the computer reads at that moment. A task that cannot
    // be read throws, and that is no permission either. It says only what the person agreed to, not that a change is ready.
    async permits({ pull, action, environmentId, accountId, base, head, ready }, signal) {
      const no = reason => ({ allowed: false, reason });
      const before = await handovers.receipt(pull, signal);
      if (!before || before.external || !before.handedAt) return no("manual");
      if (await grants.holds(before, signal)) return no("on-hold");
      signal?.throwIfAborted();
      const op = await handovers.receipt(pull, signal);
      signal?.throwIfAborted();
      // Nothing waits from here on, so a consent taken back during the reads counts.
      if (op.external || !op.handedAt) return no("manual");
      if (op.spaceId !== before.spaceId || op.pull.head !== head || (ready && !ready(op))) return no("changed");
      if (!active(op.spaceId)) return no("on-hold");
      const grant = consent(op, base);
      const since = grant?.actions[action];
      if (!since || Date.parse(op.handedAt) < Date.parse(since)) return no("manual");
      if (grant.environmentId !== environmentId) return no("other-computer");
      if (grant.accountId !== accountId) return no("other-account");
      if (!able(environmentId)?.actions.includes(action)) return no("unsupported");
      return { allowed: true, grant: grant.id };
    },
  };
  return grants;
}
