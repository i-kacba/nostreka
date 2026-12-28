// SPDX-License-Identifier: MPL-2.0
// What a computer can tell about the GitHub repositories where Nostreka may act for the person. It only reads.
import { fail } from "./seszat.mjs";

// What this computer can carry out on a pull request (connect/pull-actions.mjs). An engine without the guards for account,
// commit and base branch, or without a look at the base branch, can do nothing.
export const deliveryActions = config =>
  config?.environment.capabilities?.pullRequestGitHubDelivery === true && config.environment.capabilities.pullRequestBaseState === true ?
    ["merge", "update", "retry", ...(config.environment.capabilities.pullRequestReleases === true ? ["release"] : [])] : [];

export async function releaseState(client, { repository, accountId, base, selection, mergeSha, runId }, signal) {
  const projectId = await projectOf(client, repository, signal);
  const [host, owner, name] = repository.toLowerCase().split("/");
  return client.rpc("pullRequests.releaseState", { projectId, host, repository: owner + "/" + name, expectedAccountId: accountId, base,
    ...(selection && { selection, mergeSha, ...(runId && { runId }) }) }, signal);
}

const same = (a, b) => a.toLowerCase() === b.toLowerCase();

async function checkouts(client) {
  const { projects } = await client.shell.getSnapshot();
  const found = new Map();
  for (const { id, workspaceRoot, archivedAt, repositoryIdentity } of projects) {
    const key = repositoryIdentity?.canonicalKey;
    if (archivedAt || !/^github\.com\/[^/\s]+\/[^/\s]+$/i.test(key ?? "") || found.has(key.toLowerCase())) continue;
    found.set(key.toLowerCase(), { repository: key.toLowerCase(), cwd: workspaceRoot, projectId: id });
  }
  return [...found.values()].sort((a, b) => a.repository.localeCompare(b.repository));
}

async function checkout(client, repository, signal) {
  const rows = await checkouts(client);
  signal?.throwIfAborted();
  return typeof repository === "string" && rows.find(row => same(row.repository, repository)) || fail(404, "This repository is not on that computer.");
}

export const projectOf = async (...args) => (await checkout(...args)).projectId;

// Without a repository it lists those checked out here, otherwise the signed-in account and the branches of one.
export async function deliveryTargets(client, { repository } = {}, signal) {
  if (repository === undefined) {
    const rows = await checkouts(client);
    signal?.throwIfAborted();
    return { repositories: rows.map(row => row.repository) };
  }
  const row = await checkout(client, repository, signal);
  const [host, ...path] = row.repository.split("/");
  const [{ accountId, viewer }, { refs }] = await Promise.all([
    client.rpc("pullRequests.routingIdentity", { host, repository: path.join("/") }, signal),
    client.rpc("vcs.listRefs", { cwd: row.cwd, refKind: "remote", includeMatchingRemoteRefs: true, limit: 200 }, signal),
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

// One pull request as GitHub has it now, and with `base` also how its base branch stands. `since` is the base commit looked
// at last.
export async function pullState(client, { repository, number, accountId, base, since }, signal) {
  const projectId = await projectOf(client, repository, signal);
  const [host, ...path] = repository.toLowerCase().split("/");
  const pull = { projectId, host, repository: path.join("/"), number, expectedAccountId: accountId };
  const [row, around] = await Promise.all([client.rpc("pullRequests.detail", { ...pull, allowStale: false }, signal),
    base && client.rpc("pullRequests.baseState", { ...pull, ...(since && { sinceBaseSha: since }) }, signal)]);
  return { state: row.state, draft: row.isDraft, head: row.headSha, branch: row.baseBranch, mergeability: row.mergeability, mergedAt: row.mergedAt,
    fork: !same(row.headRepositoryNameWithOwner ?? "", pull.repository), approvals: row.workflowApprovalsRequired ?? 0,
    checks: row.checks.map(({ name, status, url, placeholder }) => ({ name, status, url, placeholder })), ...(around && { base: around }) };
}
