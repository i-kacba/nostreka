// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { spaceReport } from "../tet/space-report.mjs";

const at = (day, clock = "00:00") => `2026-12-${day}T${clock}:00.000Z`;
const usage = (inputTokens, outputTokens) => ({ usageStatus: "complete", inputTokens, cachedInputTokens: 0, outputTokens });
const turn = (from, to, more) => ({ status: "completed", startedAt: from, completedAt: to, model: "m", usage: usage(100, 10), ...more });
const pull = (number, snapshot) => ({ host: "github.com", repository: "o/r", number, snapshot });

// The ledger's events of one task, from [time, what] pairs. A text is a stage that its agent reported.
function history(uid, steps) {
  let before = null;
  return steps.map(([created_at, what, actor = "agent"]) => {
    const base = { issue_uid: uid, issue_short_id: uid, actor, created_at };
    if (what === "created") return { ...base, type: "issue.created", payload: { title: "Task " + uid, metadata: {} } };
    if (what === "done") return { ...base, type: "issue.closed", payload: { reason: "done" } };
    if (what === "reopened") return { ...base, type: "issue.reopened", payload: {} };
    if (what.verdict) return { ...base, type: "issue.metadata_updated", payload: { diff: {
      "nostreka.reviews": { from: null, to: { "https://x/pull/1": { head: "h", ...what } } }, ...(what.now && { "nostreka.now": { from: before, to: before = what.now } }) } } };
    if (Array.isArray(what)) return { ...base, type: "issue.metadata_updated", payload: { diff: { "seszat.threads": { from: null, to: what } } } };
    const to = typeof what === "string" ? { state: what } : what;
    const event = { ...base, type: "issue.metadata_updated", payload: { diff: { "nostreka.now": { from: before, to } } } };
    before = to;
    return event;
  });
}
const report = (events, threads, more) => spaceReport({ projects: [{ id: "p", kataProject: "plan" }], events: new Map([["p", events.flat()]]), threads,
  since: Date.parse(at(20)), until: Date.parse(at(22)), now: Date.parse(at(25)), ...more });

// Catches hours, tokens or pull requests counted once per task, per subagent or per overlapping turn, and turns outside the period.
test("work on several tasks and threads counts once", () => {
  const events = [history("a", [[at(19), "created"], [at(19), ["one", "both"]]]), history("b", [[at(19), "created"], [at(19), ["both"]]])];
  const merged = pull(1, { state: "merged", mergedAt: at(20, "12:00"), syncedAt: at(20, "13:00") });
  const threads = [
    { threadId: "one", pullRequests: [pull(1), merged], usage: { turns: [turn(at(19, "23:00"), at(20, "01:00")), turn(at(20, "00:30"), at(20, "02:00"))] } },
    { threadId: "child", parentId: "one", pullRequests: [pull(1, { state: "open", syncedAt: at(20, "11:00") })],
      usage: { role: "reviewer", turns: [turn(at(20, "03:00"), at(20, "04:00"))] } },
    { threadId: "both", pullRequests: [merged, pull(2), { ...merged, number: 3, source: "stack-dismissed" }], usage: { turns: [turn(at(21, "00:00"), at(21, "03:00"), { status: "failed", usage: undefined })] } },
    { threadId: "pull", reviews: true, usage: { turns: [] } },
    { threadId: "visit", visit: true, usage: { turns: [turn(at(21, "05:00"), at(21, "06:00"))] } },
    { threadId: "unread" },
  ];
  const { work, mostWork, results, returns, coverage, days } = report(events, threads);
  assert.equal(work.agentHours, 7);
  assert.deepEqual(Object.entries(work.byKind).map(([kind, row]) => [kind, row.hours, row.tokens.output]),
    [["execution", 3, 0], ["review", 1, 10], ["coordination", 1, 10], ["leading", 2, 10]]);
  assert.deepEqual(work.byTask, { oneTask: 3, severalTasks: 3, noTask: 1 });
  assert.deepEqual(mostWork.map(row => [row.task, row.hours, row.sharedHours, row.threads, row.reviewTurns, row.pullRequests, row.sharedPullRequests]),
    [["plan#a", 3, 3, 3, 1, 1, 1], ["plan#b", 0, 3, 1, 0, 0, 2]]);
  assert.deepEqual(results.pullRequests, { merged: 1, open: 0, closedUnmerged: 0 });
  assert.equal(returns.technical.failedTurns, 1);
  assert.deepEqual([coverage.threads, coverage.turns, coverage.pullRequestsWithoutState],
    [{ read: 5, unread: 1, linkedButNotHere: 0 }, { total: 4, withFullUsage: 3 }, 1]);
  assert.deepEqual(days.map(row => [row.day, row.averageAtWork]), [["2026-12-20", 0.1], ["2026-12-21", 0.2]]);
});

// Catches a check of a delivered change counted as rework, a stated cause lost or counted twice, and a note on a closed task that opens it.
test("only work that went back counts as a return, with its cause when somebody said it", () => {
  const events = [
    history("checked", [[at(20, "01:00"), "working"], [at(20, "02:00"), "check"], [at(20, "03:00"), "working"], [at(20, "04:00"), "done"], [at(20, "05:00"), "working"]]),
    history("rebuilt", [[at(20, "01:00"), "working"], [at(20, "02:00"), "check"], [at(20, "03:00"), "working"], [at(20, "04:00"), "review"],
      [at(20, "05:00"), { state: "working", back: "review" }], [at(20, "06:00"), { state: "working", back: "review", text: "More." }]]),
    history("unclear", [[at(20, "01:00"), "check"], [at(20, "02:00"), "working"], [at(20, "03:00"), "waiting"]]),
    history("broken", [[at(20, "01:00"), "working"], [at(20, "03:00"), "done", "owner"], [at(23), "reopened"], [at(23), { state: "working", back: "regression" }]]),
    history("rechecked", [[at(20, "01:00"), "check"], [at(20, "02:00"), "done"], [at(20, "03:00"), "reopened"], [at(20, "04:00"), "working"], [at(20, "05:00"), "done"]]),
    history("sent back", [[at(20, "01:00"), "check"], [at(20, "02:00"), "accept"], [at(20, "03:00"), "answered", "owner"], [at(20, "04:00"), "working"], [at(20, "05:00"), "done"]]),
    history("refused", [[at(20, "01:00"), "accept"], [at(20, "02:00"), "answered", "owner"], [at(20, "03:00"), "working"]]),
  ];
  const { results, returns, coverage } = report(events, []);
  assert.deepEqual([returns.total, returns.byCause.review, returns.byCause.unrecorded, returns.checksWithUnclearEnd], [5, 1, 4, 1]);
  assert.deepEqual(returns.repeated, [{ task: "plan#rebuilt", title: undefined, times: 2, causes: ["unrecorded", "review"] }]);
  assert.deepEqual([results.done, results.confirmed], [4, { byPerson: 1, afterDelivery: 1, notRecorded: 2 }]);
  assert.deepEqual(results.cameBackLater.map(row => row.task), ["plan#broken"]);
  assert.deepEqual(results.hoursToDone, { median: 3, slowestTenthFrom: 4 });
  assert.equal(coverage.returnsWithCause, 1);
  const later = report(events, [], { since: Date.parse(at(22)), until: Date.parse(at(24)) });
  assert.deepEqual([later.returns.total, later.returns.regressions.map(row => row.task), later.returns.checksWithUnclearEnd], [1, ["plan#broken"], 0]);
});

// Catches faults of an arranged review that count twice when the author says it too, or a passed review that counts.
test("a verdict of faults is a return with its cause", () => {
  const task = (uid, steps) => history(uid, [[at(20, "01:00"), "working"], [at(20, "02:00"), "review"], ...steps]);
  const { returns } = report([
    task("tool", [[at(20, "03:00"), { verdict: "faults" }], [at(20, "04:00"), { state: "working", back: "review" }], [at(20, "05:00"), "review"], [at(20, "06:00"), { verdict: "ok" }]]),
    task("home", [[at(20, "03:00"), { verdict: "faults", now: { state: "working" } }], [at(20, "05:00"), "review"], [at(20, "06:00"), { verdict: "faults", now: { state: "working", again: 1 } }]]),
  ], []);
  assert.deepEqual([returns.total, returns.byCause.review, returns.repeated.map(row => [row.task, row.times])], [3, 3, [["plan#home", 2]]]);
});

// Catches a project charged with the work of its neighbours, and a review on another computer taken for building.
test("a project gets only the threads on its tasks", () => {
  const threads = [{ threadId: "one", usage: { remoteReviewThreadIds: ["far"], turns: [turn(at(20), at(20, "01:00"))] } },
    { threadId: "far", parentId: "one", usage: { turns: [turn(at(20), at(20, "02:00"))] } },
    { threadId: "loose", usage: { turns: [turn(at(20), at(20, "05:00"))] } }];
  const events = new Map([["p", history("a", [[at(19), "created"], [at(19), ["one"]]])], ["q", history("b", [[at(19), "created"], [at(19), ["far"]]])]]);
  const projects = [{ id: "p", kataProject: "plan" }, { id: "q", kataProject: "other" }];
  const on = only => {
    const { work, returns, mostWork } = report([], threads, { projects, events, only, resumed: ["a"] });
    return [work.agentHours, work.byKind.review.hours, returns.technical.startedAgain, mostWork.map(row => row.task)];
  };
  assert.deepEqual([on("p"), on("q"), on()], [[1, 0, 1, ["plan#a"]], [2, 2, 0, ["other#b"]], [8, 2, 1, ["other#b", "plan#a"]]]);
});

// Catches a day that shows today's limit for the past.
test("each day shows the caretaker's setting of that day", () => {
  const { days } = report([], [], { limits: [{ at: Date.parse(at(21, "10:00")), mode: "act", threads: 5 }, { at: Date.parse(at(22)), mode: "off", threads: 5 }] });
  assert.deepEqual(days.map(row => row.caretaker), ["unknown", 5]);
});
