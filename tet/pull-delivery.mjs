// SPDX-License-Identifier: MPL-2.0
// Merges what was reviewed, where the person agreed to it (tet/delivery-grants.mjs). No model runs here. Every step reads
// the pull request afresh on the chosen computer, and whatever cannot be read or confirmed is a no.
import { randomUUID } from "node:crypto";
import { polish, pullLink } from "./pull-reviews.mjs";

const minute = 60_000, hour = 60 * minute;
const failing = checks => checks.some(check => ["failure", "cancelled"].includes(check.status));
const running = checks => checks.some(check => check.status === "pending" || check.placeholder);
const ciOf = checks => running(checks) ? "pending" : failing(checks) ? "failed" : checks.length ? "passed" : undefined;

// What the person reads on the task. `accept` hands the merge to them, `working` says that the author is back at it.
const words = {
  release_checks: ["Waiting for checks and any holds on the release commit.", "Czekam na wynik CI i wyjaśnienie blokad na gałęzi wydania."],
  dispatch_refused: ["The workflow did not start. Check its inputs and GitHub permissions.", "Workflow nie wystartował. Sprawdź jego pola i uprawnienia na GitHubie."],
  publication_waiting: ["Merged. Waiting for the selected GitHub release file.", "Scalone. Czekam na wybrany plik wydania na GitHubie."],
  publication_failed: ["Publication failed. Check the publishing step in GitHub Actions.", "Publikacja nie powiodła się. Sprawdź krok publikacji w GitHub Actions."],
  release_unavailable: ["Can’t read releases. Check the computer and GitHub account.", "Nie mogę odczytać wydań. Sprawdź komputer i konto GitHub."],
  release_unknown: ["GitHub did not confirm the source and file. Check the tag and publishing step.", "GitHub nie potwierdził źródła i pliku. Sprawdź tag i krok publikacji."],
  dispatch_unknown: ["Check GitHub Actions for the requested run. Nostreka won’t start it again.", "Sprawdź w GitHub Actions, czy proces ruszył. Nostreka nie uruchomi go ponownie."],
  release_revoked: ["Merged. Release tracking was turned off.", "Scalone. Śledzenie wydania zostało wyłączone."],
  deployment_waiting: ["Published on GitHub. Waiting for deployment confirmation.", "Opublikowano na GitHubie. Czekam na potwierdzenie wdrożenia."],
  published: ["Published on GitHub. No deployment was checked.", "Opublikowano na GitHubie. Wdrożenia nie sprawdzano."],
  deployed: ["Published on GitHub. GitHub confirmed deployment.", "Opublikowano na GitHubie. GitHub potwierdził wdrożenie."],
  superseded: ["The change was reverted before release.", "Zmianę wycofano przed wydaniem."],
  ci_failed: ["Checks failed. The author repairs them.", "CI nie przeszło. Autor to poprawia."],
  ci_not_started: ["Checks have not started. The author looks into it.", "CI nie wystartowało. Autor to sprawdza."],
  merge_conflict: ["The change conflicts with the target branch. The author resolves it.", "Zmiana koliduje z gałęzią docelową. Autor to rozwiązuje."],
  fork_needs_rebase: ["The target branch changed the same files. The author updates the pull request.", "Gałąź docelowa zmieniła te same pliki. Autor aktualizuje PR."],
  head_changed: ["The pull request has a commit that nobody handed over. The author looks into it.", "PR ma nowszy commit, którego nikt nie oddał. Autor to sprawdza."],
  main_ci_failed: ["Merged, but checks failed on the target branch. The author repairs it.", "Scalone, ale CI na gałęzi docelowej nie przeszło. Autor to naprawia."],
  late_overlap: ["Merged, but another change to the same files got in at the same moment. The author checks both together.",
    "Scalone, ale w tej samej chwili weszła inna zmiana w tych samych plikach. Autor sprawdza obie razem."],
  manual: ["Reviewed. Nostreka may not merge this one.", "Przejrzane. Nostreka nie ma zgody na scalenie tego PR-a."],
  wrong_base: ["Reviewed. Your consent does not cover the branch it goes into.", "Przejrzane. Twoja zgoda nie obejmuje gałęzi docelowej tego PR-a."],
  merge_queue: ["Reviewed. This repository merges through GitHub's queue, which Nostreka leaves to you.", "Przejrzane. To repozytorium scala przez kolejkę GitHuba, a tę Nostreka zostawia Tobie."],
  merge_blocked: ["Reviewed. GitHub asks for something more before the merge, such as an approval.", "Przejrzane. GitHub wymaga przed scaleniem czegoś jeszcze, na przykład zatwierdzenia."],
  forge_error: ["Reviewed. GitHub did not confirm the merge, and Nostreka does not try again blindly.", "Przejrzane. GitHub nie potwierdził scalenia, a Nostreka nie ponawia go w ciemno."],
};

// What the author's thread reads.
const again = "Repair it, push it and hand the pull request over again with `hand_over_pull_request`.";
const calls = {
  ci_failed: names => `These checks failed: ${names}. ${again}`,
  ci_not_started: () => "No check has started within an hour, although the target branch has checks. Find out why, then hand the pull request over again with `hand_over_pull_request`.",
  merge_conflict: branch => `It conflicts with ${branch}. Merge ${branch} into your branch, resolve it and test both changes together. ${again}`,
  fork_needs_rebase: files => `The target branch has changed what this change touches: ${files}. Merge it into your branch and test both together. ${again}`,
  head_changed: head => `It has the newer commit ${head}, which nobody handed over, so nothing is merged. Hand it over with \`hand_over_pull_request\` when it is ready.`,
  main_ci_failed: names => `It is merged, and then these checks failed on the target branch, which was fine before: ${names}. Repair it with a new pull request and hand that over for the same task.`,
  late_overlap: files => `It is merged, but another change got in at the same moment and touches the same: ${files}. Check that both work together. Repair what doesn't with a new pull request for the same task, otherwise say on the task that they do.`,
};
const list = names => names.length ? names.slice(0, 20).join(", ") + (names.length > 20 ? ` and ${names.length - 20} more` : "") : "more files than GitHub lists";

// `look` has a computer read one pull request and `woke` tells that an author has to be called.
export function createPullDelivery(db, { handovers, grants, look, task, woke = () => {}, now = Date.now, every = minute }) {
  db.exec("CREATE TABLE IF NOT EXISTS tet_pull_delivery (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
  const sql = db.createTagStore();
  const controller = new AbortController(), { signal } = controller;
  const read = id => JSON.parse(sql.get`SELECT data FROM tet_pull_delivery WHERE id=${id}`?.data ?? "null");
  const save = row => sql.run`INSERT INTO tet_pull_delivery VALUES (${row.id},${JSON.stringify(row)}) ON CONFLICT(id) DO UPDATE SET data=excluded.data`;
  const rows = () => sql.all`SELECT data FROM tet_pull_delivery`.map(row => JSON.parse(row.data));
  const iso = at => new Date(at).toISOString();
  const approved = op => op.pull.review?.verdict === "ok" && op.pull.review.head === op.pull.head;
  const stuckId = row => `stuck:${row.id}@${row.head}:${row.problem.kind}:${row.handedAt}`;

  // Writes where this stands to the tasks, and nothing when they say so already.
  async function show(op, row, { state = "queued", ci = row.ci, reason, waiting }) {
    row.ci = ci;
    // Only the result itself speaks for the author or the person. A hold or a closed pull request has a reason of its own.
    const own = ["dispatch_unknown", "dispatch_refused", "publication_failed"].includes(reason) ? "decide" : !reason ? undefined :
      row.problem?.kind === reason ? "working" : row.manual === reason && approved(op) ? "accept" : undefined;
    const proof = row.release?.proof;
    const shown = JSON.stringify([state, ci, reason, waiting, own, op.pull.review?.verdict, proof?.runId, proof?.assetId, row.release?.failedRun]);
    if (row.shown === shown) return save(row);
    const { url, head, review } = op.pull, { at: mergedAt, sha } = row.merged ?? {};
    const entry = { url, state, at: iso(now()), head, ci, ...(review && { review: review.verdict, reviewedAt: review.at }), ...(mergedAt && { mergedAt }), ...(sha && { merge: sha }), reason };
    if (proof) {
      entry.publication = proof;
      entry.places = ["GitHub Releases", ...(proof.liveAt ? [proof.environment] : [])];
      if (state === "done" && reason !== "release_revoked") entry.releasedAt = proof.liveAt ?? proof.observedAt;
    }
    const say = ([en, pl], more) => (...texts) => ({ text: polish(...texts) ? pl : en, ...more?.(polish(...texts)) });
    const spoken = row.release && words[reason] ? say(words[reason], pl => ({
      next: reason === "dispatch_unknown" ? (pl ? "Czy na GitHubie widać uruchomienie dla tego commita? Sprawdź przed ręczną próbą." :
        "Is there a run for this commit on GitHub? Check before starting it manually.") + "\n" + row.release.expectedSha + "\n" + url.split("/pull/")[0] + "/actions" :
        reason === "publication_failed" && row.release.failedRun ? url.split("/pull/")[0] + "/actions/runs/" + row.release.failedRun :
        proof?.environment ? (pl ? "Środowisko GitHuba" : "GitHub environment") + " · " + proof.environment :
        op.pull.url.split("/pull/")[0] + "/actions",
    })) : own === "working" ? say(words[reason]) :
      own === "accept" ? say(words[reason], pl => ({ next: pl ? `Scal ręcznie, a potem odbierz zadanie:\n${url}` : `Merge it yourself, then accept the task:\n${url}` })) :
      state === "done" ? say(["Merged. No release is tracked here.", "Scalone. Wydania Nostreka tu nie śledzi."],
        pl => ({ next: pl ? "Sprawdzić zmianę tam, gdzie ludzie jej używają." : "Check the change where people use it." })) :
      state === "cancelled" ? say(["The pull request was closed without a merge.", "PR został zamknięty bez scalenia."],
        pl => ({ next: pl ? "Sprawdzić, czy zadanie ma jeszcze sens." : "Find out whether the task still makes sense." })) :
      state === "merged" ? say(reason ? ["Merged. Checks on the target branch were failing before it.", "Scalone. CI na gałęzi docelowej nie przechodziło już wcześniej."] :
        ["Merged. Checks on the target branch are running.", "Scalone. Trwa CI na gałęzi docelowej."]) : undefined;
    const questions = row.release && (row.release.questions ??= {});
    await handovers.deliver(op, entry, spoken && {
      state: own ?? (["done", "cancelled", "stopped"].includes(state) ? "check" : "waiting"), say: spoken, questions,
    }, signal);
    row.shown = shown;
    save(row);
  }
  const later = (row, wait) => { row.next = now() + wait; save(row); };
  async function stop(op, row, kind, detail, state = "stopped") {
    row.problem = { kind, text: `${op.pull.url} at commit ${op.pull.head} ${state === "merged" ? "needs you" : "is not merged"}.\n\n${calls[kind](detail)}` };
    await show(op, row, { state, reason: kind, ci: ["ci_failed", "main_ci_failed"].includes(kind) ? "failed" : row.ci });
    later(row, 15 * minute);
    woke();
  }
  async function leave(op, row, kind) {
    row.manual = kind;
    await show(op, row, { reason: kind });
    later(row, 15 * minute);
  }

  // Every request is written down before it leaves. After a lost answer only its outcome is asked for, and one that never
  // left is thought through again from the start, because the reasons for it may be gone.
  async function act(op, row, action, base, check) {
    row.pending = { commandId: randomUUID(), action, at: now(), ...(check && { check: { name: check.name, url: check.url } }) };
    save(row);
    const result = await grants.run({ commandId: row.pending.commandId, action, pull: op.pull.url, head: op.pull.head, base, checkUrl: check?.url,
      ready: current => action !== "merge" || approved(current) }, signal);
    return settle(op, row, result);
  }
  async function settle(op, row, result) {
    const { action, at, check } = row.pending;
    if (!result || result.allowed === false) {
      delete row.pending;
      later(row, minute);
      return false;
    }
    if (action === "merge") {
      if (result.state === "done") {
        row.merged = { at: iso(now()), ours: true };
        delete row.pending;
        save(row);
        await follow(op, row);
      } else if (now() - at > 5 * minute) {
        delete row.pending;
        await leave(op, row, "forge_error");
      } else later(row, minute);
      return true;
    }
    delete row.pending;
    if (action === "update") row.updated = at;
    else row.retried[check.name] = { url: check.url, at };
    later(row, minute);
    return true;
  }

  // GitHub's own merge of the target branch into the head is the one new commit that counts as handed over. It is
  // reviewed and checked like any other.
  async function refresh(op, row, seen, files) {
    if (row.updated) return stop(op, row, "fork_needs_rebase", files);
    if (seen.fork || !(await grants.permits({ pull: op.pull.url, action: "update", ...grants.reader(op), base: seen.branch, head: op.pull.head }, signal)).allowed)
      return stop(op, row, "fork_needs_rebase", files);
    await act(op, row, "update", seen.branch);
  }

  // A publication can cover several merges. Reserve one dispatch per approved workflow configuration and source,
  // even when a different pull request is the first one checked after a restart.
  db.exec("CREATE TABLE IF NOT EXISTS tet_dispatches (consent TEXT, sha TEXT, commandId TEXT, PRIMARY KEY(consent,sha))");

  function forgetDispatch(release) {
    sql.run`DELETE FROM tet_dispatches WHERE commandId=${release.commandId}`;
    delete release.commandId;
    delete release.expectedSha;
  }

  // The head of the branch may have moved while this merge was being checked. Only a merge we can
  // identify and check can authorize a dispatch. We can still observe any release GitHub makes itself.
  const onBranch = grant => rows().filter(row => row.id.startsWith(grant.repository + "#") && row.merged?.sha &&
    (row.merged.branch ?? row.release?.base) === grant.base);
  const checked = row => row.merged.over && !row.merged.hold && !row.problem && row.ci !== "failed" && row.ci !== "pending";
  const releaseTip = (branch, sha) => branch.find(row => row.merged.sha === sha && checked(row));

  // CI belongs to the commit being released. An overlap, however, needs a follow-up for each affected task.
  // A closed handover link only says the PR left the review queue. Read the actual task before lifting the hold.
  async function unresolvedOverlap(branch) {
    const holds = branch.filter(row => row.merged.hold);
    if (!holds.length) return false;
    const owners = new Map(handovers.current().map(op => [op.id, op]));
    for (const held of holds) {
      const links = owners.get(held.id)?.tasks;
      if (!links?.length) return true;
      for (const link of links) {
        const repaired = branch.some(row => checked(row) && row.ci === "passed" &&
          Date.parse(row.handedAt) > Date.parse(held.merged.at) && Date.parse(row.merged.at) > Date.parse(held.merged.at) &&
          owners.get(row.id)?.tasks.some(other => other.uid === link.uid));
        if (repaired) continue;
        const current = await task(link, signal);
        if (current.uid !== link.uid || current.stage !== "done") return true;
      }
    }
    return false;
  }

  async function publish(op, row) {
    const { merged, release } = row;
    const grant = grants.publication(op, release.base);
    if (grant?.publication.key !== release.key) {
      release.over = true;
      return show(op, row, { state: "done", reason: "release_revoked" });
    }
    const { key, workflowId, inputs, environment, asset } = grant.publication;
    const held = await grants.holds(op, signal, true);
    if (held === "closed") {
      release.over = true;
      return save(row);
    }
    const report = async (reason, state = "merged") => {
      release.over = state !== "merged";
      await show(op, row, { state, reason });
      if (!release.over) later(row, 5 * minute);
    };
    if (!merged.sha) return report("release_unknown");
    let seen;
    try {
      if (release.commandId && !release.runId && !release.refused) {
        const result = await grants.outcome(release.commandId, signal);
        if (result === null || result?.reason === "branch_moved") forgetDispatch(release);
        else if (result?.state === "refused") release.refused = true;
        else if (result?.runId) release.runId = result.runId;
      }
      const requested = release.runId ?? release.observedRun;
      seen = await grants.observe(grant, merged.sha, requested, signal);
      // A replacement run may publish this merge even if the requested run failed or was cancelled.
      if (requested && (seen.state !== "published" || seen.runId !== requested ||
          (release.expectedSha && seen.sha !== release.expectedSha))) {
        const latest = await grants.observe(grant, merged.sha, undefined, signal);
        if (["published", "superseded"].includes(latest.state) || seen.state === "published") seen = latest;
      }
    } catch (error) {
      if (signal.aborted) throw error;
      return report("release_unavailable");
    }
    const current = await handovers.receipt(op.pull.url, signal);
    if (!current || current.handedAt !== row.handedAt || current.pull.head !== row.head ||
        grants.publication(current, release.base)?.publication.key !== key) return later(row, minute);

    const { state, sha, runId, releaseId, assetId, baseSha } = seen;
    delete release.proof;
    delete release.failedRun;
    if (state === "superseded") return report("superseded", "stopped");
    if (state === "published" && /^[0-9a-f]{40}$/.test(sha) && runId && releaseId && assetId) {
      const observedAt = iso(now());
      release.observedRun = runId;
      release.proof = { workflowId, runId, sha, releaseId, assetId, asset, observedAt, environment,
        ...(environment && seen.live === true && seen.deploymentSha && { liveAt: observedAt, deploymentSha: seen.deploymentSha }) };
      if (environment && !release.proof.liveAt) return report("deployment_waiting");
      return report(environment ? "deployed" : "published", "done");
    }
    if (state === "failed") {
      release.failedRun = runId ?? release.runId;
      return report("publication_failed");
    }
    if (release.refused) return report("dispatch_refused");
    if (state === "waiting") return report("publication_waiting");
    if (release.commandId && !release.runId) return report("dispatch_unknown");
    if (release.runId || release.observedRun) return report("release_unknown");
    if (state !== "missing") return report("release_unknown");
    if (!inputs || held) return report("publication_waiting");
    if (!baseSha || !approved(op)) return report("release_unknown");

    const branch = onBranch(grant);
    const tip = releaseTip(branch, baseSha);
    if (!tip || await unresolvedOverlap(branch)) return report("release_checks");
    if (baseSha !== merged.sha) {
      const { base } = await look(tip, grant, { base: true }, signal);
      if (base?.baseBranch !== grant.base || base.mergeCommitSha !== baseSha || ciOf(base.mergeChecks ?? []) !== "passed" ||
          base.mergeChecks.some(check => check.status === "action-required"))
        return report("release_checks");
    }

    const commandId = randomUUID();
    const first = sql.run`INSERT INTO tet_dispatches VALUES (${key},${baseSha},${commandId}) ON CONFLICT DO NOTHING`.changes;
    release.commandId = sql.get`SELECT commandId FROM tet_dispatches WHERE consent=${key} AND sha=${baseSha}`.commandId;
    release.expectedSha = baseSha;
    save(row);
    if (first) {
      const result = await grants.run({ commandId, action: "release", pull: op.pull.url, head: row.head, base: release.base,
        release: { key, workflowId, inputs, expectedSha: baseSha },
        ready: owner => owner.handedAt === row.handedAt && approved(owner) && !!releaseTip(onBranch(grant), baseSha) }, signal);
      if (result.runId) release.runId = result.runId;
      if (result.state === "refused" && result.reason !== "branch_moved") {
        release.refused = true;
        return report("dispatch_refused");
      }
      if (!result.allowed || result.reason === "branch_moved") {
        forgetDispatch(release);
        return later(row, minute);
      }
    }
    return report("publication_waiting");
  }

  // After the merge: what got in at the last second, and how the checks of the target branch end.
  async function follow(op, row) {
    const { merged } = row, reader = grants.reader(op) ?? row.reader;
    // Nothing is written about it before a computer has seen the merge.
    const { base, mergedAt, head } = await look(op, reader, { base: true, since: merged.ours ? row.baseSha : undefined }, signal);
    if (base?.state !== "merged") return later(row, minute);
    merged.branch = base.baseBranch;
    if (!merged.sha) {
      Object.assign(merged, { at: mergedAt ?? merged.at, sha: base.mergeCommitSha, red: failing(base.baseChecks) });
      // A release has to wait until somebody has looked at both changes together.
      if (merged.ours && (base.overlap.length || !base.overlapComplete)) merged.hold = base.overlap;
      save(row);
    }
    if (merged.hold && !row.problem) return stop(op, row, "late_overlap", list(merged.hold), "merged");
    const checks = base.mergeChecks ?? [], age = now() - Date.parse(merged.at);
    const ci = checks.some(check => check.status === "action-required") ? "pending" : ciOf(checks);
    if ((ci === "pending" && age < 3 * hour) || (!ci && age < 10 * minute)) {
      if (!row.problem) await show(op, row, { state: "merged", ci: "pending" });
      return later(row, 2 * minute);
    }
    merged.over = true;
    if (ci === "failed" && !row.problem && !merged.red) return stop(op, row, "main_ci_failed", list(checks.filter(check => failing([check])).map(check => check.name)), "merged");
    if (row.problem) return save(row);
    row.ci = ci;
    const known = ci !== "failed" && ci !== "pending";
    const grant = known && head === row.head && base.headSha === row.head && grants.publication(op, base.baseBranch);
    if (grant) {
      row.release = { key: grant.publication.key, base: grant.base };
      await show(op, row, { state: "merged", reason: "publication_waiting" });
      return publish(op, row);
    }
    await show(op, row, { state: known ? "done" : "merged", ci, reason: known ? undefined : ci === "failed" ? "main_ci_failed" : "ci_timed_out" });
  }

  async function step(op) {
    let row = read(op.id);
    if (row?.release && !row.release.over && !op.external && op.handedAt === row.handedAt && row.head === op.pull.head)
      return row.next > now() ? undefined : publish(op, row);
    if (row?.merged?.over && (row.handedAt === op.handedAt || !op.handedAt)) return;
    if (row?.merged && !row.merged.over) return row.next > now() ? undefined : follow(op, row);
    if (row?.pending) {
      const outcome = await grants.outcome(row.pending.commandId, signal);
      if (await settle(op, row, outcome)) return;
    }
    const mine = !op.external && grants.automatic(op);
    const observer = !mine && grants.observer(op);
    if (observer) {
      // Watching a manual merge never gives the home permission to merge it.
      const { environmentId, accountId } = observer;
      const reader = { environmentId, accountId };
      const seen = await look(op, reader, {}, signal);
      if (seen.state === "merged" && seen.head === op.pull.head && grants.publication(op, seen.branch))
        return follow(op, { id: op.id, head: seen.head, reader, handedAt: op.handedAt, merged: { at: seen.mergedAt ?? iso(now()) } });
    }
    if (!mine) {
      if (!row) return;
      // The consent is gone or another tool has it. What was reviewed waits for the person again.
      if (!op.external && approved(op) && !row.problem) await leave(op, row, "manual");
      sql.run`DELETE FROM tet_pull_delivery WHERE id=${op.id}`;
      return;
    }
    if (!row || row.head !== op.pull.head || row.handedAt !== op.handedAt)
      row = { id: op.id, head: op.pull.head, handedAt: op.handedAt, since: now(), retried: row?.head === op.pull.head ? row.retried : {} };
    const verdict = op.pull.review?.at ?? null;
    if (row.next > now() && row.verdict === verdict) return;
    row.verdict = verdict;
    row.reader = grants.reader(op);

    const held = await grants.holds(op, signal);
    if (held === "closed") return void sql.run`DELETE FROM tet_pull_delivery WHERE id=${op.id}`;
    if (held && !row.problem) {
      await show(op, row, { reason: { paused: "task_paused", decide: "needs_decision", answered: "awaiting_answer" }[held] });
      return later(row, minute);
    }
    const seen = await look(op, row.reader, {}, signal);
    if (seen.state === "merged") {
      row.merged = { at: seen.mergedAt ?? iso(now()) };
      delete row.problem;
      delete row.manual;
      return follow(op, row);
    }
    if (seen.state === "closed") {
      row.merged = { over: true };
      delete row.problem;
      delete row.manual;
      return show(op, row, { state: "cancelled", reason: "closed" });
    }
    if (seen.head !== op.pull.head) {
      if (row.updated) {
        const { base } = await look(op, row.reader, { base: true }, signal);
        if (base.headSha === seen.head && base.headParents.length === 2 && base.headParents[0] === op.pull.head)
          return void await handovers.advance(op.pull, seen.head, signal);
      }
      row.stray ??= now();
      if (!row.problem && now() - row.stray > 30 * minute) return stop(op, row, "head_changed", seen.head);
      return later(row, 5 * minute);
    }
    delete row.stray;
    // Handed back to the author or to the person. Only a new handover starts it again.
    if (row.problem) return later(row, 15 * minute);
    if (row.manual) {
      await show(op, row, { reason: row.manual });
      return later(row, 15 * minute);
    }
    if (!grants.covers(op, seen.branch)) return leave(op, row, "wrong_base");
    if (row.updated && now() - row.updated < 10 * minute) return later(row, minute);
    if (seen.draft) return later(row, 10 * minute);
    if (seen.mergeability === "conflicting") return stop(op, row, "merge_conflict", seen.branch);

    // Looked at once for each version, so that a reviewer reads both changes together, and again right before the merge.
    let around;
    const compare = async () => {
      around = (await look(op, row.reader, { base: true }, signal)).base;
      if (around.headSha !== op.pull.head || around.baseBranch !== seen.branch || around.state !== "open") return later(row, minute) ?? true;
      row.compared = true;
      row.baseChecked = around.baseChecks.length > 0;
      if (!around.overlap.length && around.overlapComplete) return false;
      await refresh(op, row, seen, list(around.overlap));
      return true;
    };
    if (!row.compared && await compare()) return;

    if (seen.approvals || seen.checks.some(check => check.status === "action-required")) return leave(op, row, "merge_blocked");
    let ci = ciOf(seen.checks);
    const age = now() - row.since;
    if (ci === "pending") {
      await show(op, row, { ci, reason: age > 3 * hour ? "ci_overdue" : undefined });
      return later(row, 2 * minute);
    }
    if (ci === "failed") {
      const failed = seen.checks.filter(check => failing([check]));
      // GitHub can still name the old run for a moment after a retry.
      if (failed.some(check => row.retried[check.name]?.url === check.url && now() - row.retried[check.name].at < 10 * minute)) return later(row, minute);
      const next = failed.find(check => !row.retried[check.name]);
      if (failed.every(check => check.status === "failure" && check.url) && failed.every(check => !row.retried[check.name] || row.retried[check.name].url === check.url) && next &&
          (await grants.permits({ pull: op.pull.url, action: "retry", ...row.reader, base: seen.branch, head: op.pull.head }, signal)).allowed) {
        if (await act(op, row, "retry", seen.branch, next)) await show(op, row, { ci: "pending", reason: "ci_retrying" });
        return;
      }
      return stop(op, row, "ci_failed", list(failed.map(check => check.name)));
    }
    // An empty list is no success where the target branch has checks. Elsewhere there may be none at all.
    if (!ci && row.baseChecked && age > hour) return stop(op, row, "ci_not_started");
    if (!ci && (row.baseChecked || age < 5 * minute)) {
      await show(op, row, { ci: "pending" });
      return later(row, minute);
    }
    if (!approved(op)) {
      await show(op, row, { ci });
      return later(row, 15 * minute);
    }
    if (!around && await compare()) return;
    if (around.mergeQueue) return leave(op, row, "merge_queue");
    if (around.mergeState === "behind") return refresh(op, row, seen, "it has to contain the newest commit of the target branch");
    if (around.mergeState === "dirty") return stop(op, row, "merge_conflict", seen.branch);
    if (around.mergeState === "blocked") return leave(op, row, "merge_blocked");
    if (!["clean", "unstable", "has_hooks"].includes(around.mergeState)) return later(row, minute);
    row.baseSha = around.baseSha;
    await show(op, row, { ci });
    await act(op, row, "merge", seen.branch);
  }

  let timer, round, queued = false;
  function check() {
    clearTimeout(timer);
    if (signal.aborted) return Promise.resolve();
    if (round) {
      queued = true;
      return round;
    }
    round = (async () => {
      do {
        queued = false;
        try {
          const known = new Set(rows().filter(row => !row.merged?.over || (row.release && !row.release.over)).map(row => row.id));
          await handovers.handed(signal);
          const ops = handovers.current().filter(op => known.has(op.id) || (!op.external && op.tasks.some(link => !link.closed) && (grants.automatic(op) || grants.observer(op))));
          // Two changes of one repository go in one after the other, so that each is compared with the one before.
          await Promise.all(Map.groupBy(ops, op => pullLink(op.pull.url).repository).values().map(async group => {
            for (const op of group) {
              if (signal.aborted) return;
              // The computer, GitHub or the ledger is away. The next round reads everything again.
              await step(op).catch(error => { if (!signal.aborted) console.warn("A pull request has to wait:", error.status ?? error.name); });
            }
          }));
        } catch (error) { if (!signal.aborted) console.warn("The delivery round failed:", error.status ?? error.name); }
      } while (queued && !signal.aborted);
    })().finally(() => {
      round = null;
      if (!signal.aborted) timer = setTimeout(check, every).unref();
    });
    return round;
  }

  return {
    check,
    // The pull requests whose author has to act, each with the task and the message.
    async problems(signal) {
      const found = [];
      for (const op of handovers.current()) {
        const row = read(op.id), link = row?.problem && row.head === op.pull.head && row.handedAt === op.handedAt && (op.tasks.find(link => !link.closed) ?? op.tasks[0]);
        if (!link) continue;
        try { found.push({ id: stuckId(row), spaceId: op.spaceId, pull: op.pull, text: row.problem.text, task: await task(link, signal) }); }
        catch (error) { if (error.status !== 404) throw error; }
      }
      return found;
    },
    close() {
      controller.abort();
      clearTimeout(timer);
    },
  };
}
