// SPDX-License-Identifier: MPL-2.0
// What a computer can tell about the GitHub repositories where Nostreka may act for the person. It only reads.
import { fail } from "./seszat.mjs";

// What this version can carry out on a pull request: "merge", "update", "retry" or "release". A consent for anything else
// would do nothing, so the settings offer only these. The executor adds an action here once it performs it.
export const deliveryActions = Object.freeze([]);

const same = (a, b) => a.toLowerCase() === b.toLowerCase();

async function checkouts(client) {
  const { projects } = await client.shell.getSnapshot();
  const found = new Map();
  for (const { workspaceRoot, archivedAt, repositoryIdentity } of projects) {
    const key = repositoryIdentity?.canonicalKey;
    if (archivedAt || !/^github\.com\/[^/\s]+\/[^/\s]+$/i.test(key ?? "") || found.has(key.toLowerCase())) continue;
    found.set(key.toLowerCase(), { repository: key.toLowerCase(), cwd: workspaceRoot });
  }
  return [...found.values()].sort((a, b) => a.repository.localeCompare(b.repository));
}

// Without a repository it lists those checked out here, otherwise the signed-in account and the branches of one.
export async function deliveryTargets(client, { repository } = {}, signal) {
  const rows = await checkouts(client);
  signal?.throwIfAborted();
  if (repository === undefined) return { repositories: rows.map(row => row.repository) };
  const row = typeof repository === "string" && rows.find(row => same(row.repository, repository));
  if (!row) fail(404, "This repository is not on that computer.");
  const [host, ...path] = row.repository.split("/");
  const [{ accountId, viewer }, { refs }] = await Promise.all([
    client.rpc("pullRequests.routingIdentity", { host, repository: path.join("/") }, signal),
    client.rpc("vcs.listRefs", { cwd: row.cwd, refKind: "remote", limit: 200 }, signal),
  ]);
  if (!accountId || !viewer) fail(403, "No GitHub account is signed in on that computer.");
  const branches = new Map();
  for (const { name, remoteName, isDefault } of refs) {
    const branch = remoteName && name.startsWith(remoteName + "/") ? name.slice(remoteName.length + 1) : name;
    if (branch !== "HEAD") branches.set(branch, branches.get(branch) || isDefault);
  }
  return { repository: row.repository, accountId, account: viewer,
    base: [...branches].find(([, isDefault]) => isDefault)?.[0], branches: [...branches.keys()] };
}
