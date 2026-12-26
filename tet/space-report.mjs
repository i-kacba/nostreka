// SPDX-License-Identifier: MPL-2.0
// What the work of agents in a Space brought in a period and what it took. No model and no reading of messages.
// It counts what the ledger and the computers recorded, and names what they did not.
const hour = 3600_000, day = 24 * hour;
const LONGEST = 15;
// Why delivered or reviewed work had to be done again, as an agent says it in `nostreka.now`.
export const causes = ["technical", "review", "assumption", "regression"];
const built = new Set(["review", "release"]);
const delivered = new Set(["check", "live"]);
const groups = { working: "working", assigned: "working", review: "review", check: "check", live: "check", release: "release", waiting: "waiting",
  decide: "person", accept: "person", answered: "person" };

const time = value => Date.parse(value?.toJSON?.() ?? value);
const hours = ms => Math.round(ms / hour * 10) / 10;
function spread(values) {
  if (!values.length) return undefined;
  const sorted = values.toSorted((a, b) => a - b);
  const at = part => hours(sorted[Math.ceil(sorted.length * part) - 1]);
  return { median: at(0.5), slowestTenthFrom: at(0.9) };
}

// The history of each task from the events of its project, oldest first.
export function taskHistories(events) {
  const tasks = new Map();
  for (const { type, issue_uid: uid, issue_short_id: ref, actor, payload = {}, created_at } of events) {
    if (!uid) continue;
    const at = time(created_at);
    if (!tasks.has(uid)) tasks.set(uid, { uid, ref, threadIds: new Set(), steps: [], returns: [], unclear: [] });
    const task = tasks.get(uid);
    const step = (stage, more) => task.steps.push({ at, stage, ...more });
    const say = (to, from, faults) => {
      if (!to || typeof to !== "object") to = {};
      const cause = faults ? "review" : causes.includes(to.back) && to.back !== from?.back ? to.back : undefined;
      const last = task.steps.at(-1)?.stage;
      // A note on a closed task does not open it again.
      if (last === "done" ? cause : typeof to.state === "string" || cause) step(last === "done" ? last : to.state ?? last, { cause });
    };
    const link = ids => { if (Array.isArray(ids)) for (const id of ids) task.threadIds.add(id); };
    if (payload.title) task.title = payload.title;
    if (type === "issue.created") {
      say(payload.metadata?.["nostreka.now"]);
      link(payload.metadata?.["seszat.threads"]);
    } else if (type === "issue.metadata_updated") {
      // The verdict of a review that the caretaker arranged is a stated cause too.
      const verdicts = payload.diff?.["nostreka.reviews"], before = verdicts?.from ?? {};
      say(payload.diff?.["nostreka.now"]?.to, payload.diff?.["nostreka.now"]?.from,
        Object.entries(verdicts?.to ?? {}).some(([url, review]) => review?.verdict === "faults" && (before[url]?.verdict !== "faults" || before[url].head !== review.head)));
      link(payload.diff?.["seszat.threads"]?.to);
    } else if (type === "issue.assigned") {
      if (!task.steps.length || task.steps.at(-1).stage === "open") step("assigned");
    } else if (type === "issue.closed") step("done", { closed: true, reason: payload.reason, byPerson: actor === "owner" });
    else if (type === "issue.reopened") step("open", { reopened: true });
    else if (type === "issue.soft_deleted") task.deleted = true;
    else if (type === "issue.restored") task.deleted = false;
  }
  for (const task of tasks.values()) findReturns(task);
  return [...tasks.values()].filter(task => !task.deleted);
}

// A visit that only checks a delivered change sets `working` too. It counts as a return only when the change went
// through building again, or when somebody said so.
function findReturns(task) {
  let checking, last, latest;
  for (const { at, stage, cause, reopened } of task.steps) {
    const add = (from, why) => {
      task.returns.push(latest = { at, from, cause: why });
      checking = undefined;
    };
    // Work that was taken back a moment ago gets its cause with the next update, and stays one return.
    if (cause && latest && ["unrecorded", cause].includes(latest.cause)) latest.cause = cause;
    else if (cause) add(last ?? "open", cause);
    else if (reopened) add("done", "unrecorded");
    else if (last === "accept" && ["answered", "working"].includes(stage)) add("accept", "unrecorded");
    else if (delivered.has(last) && stage === "working") checking = last;
    else if (checking && built.has(stage)) add(checking, "unrecorded");
    else if (checking && stage !== "working") {
      if (stage !== "done") task.unclear.push(at);
      checking = undefined;
    }
    if (!["open", "answered", "working"].includes(stage) && !cause) latest = undefined;
    last = stage;
  }
}

// Time within the period with overlaps counted once.
function lasted(turns, since, until) {
  let total = 0, end = since;
  for (const [from, to] of turns.map(turn => [Math.max(time(turn.startedAt), since), Math.min(turn.completedAt ? time(turn.completedAt) : until, until)])
    .sort((a, b) => a[0] - b[0])) {
    total += Math.max(0, to - Math.max(from, end));
    end = Math.max(end, to);
  }
  return total;
}

const noTokens = () => ({ input: 0, cachedInput: 0, output: 0 });
function addTokens(sum, { inputTokens = 0, cachedInputTokens = 0, outputTokens = 0, otherUsage }) {
  sum.input += inputTokens + (otherUsage?.inputTokens ?? 0);
  sum.cachedInput += cachedInputTokens;
  sum.output += outputTokens + (otherUsage?.outputTokens ?? 0);
}

// `events` are lists by project ID. A thread has its `parentId`, `visit` when the caretaker only checked or released with it, `reviews` when it reviewed for it, its `pullRequests`
// and `usage` with the turns in the period, or no `usage` when they could not be read. `limits` tells the caretaker's settings, oldest first,
// and `resumed` the task of each piece of work it started again. `only` is the ID of the one project to report on.
export function spaceReport({ projects, events, threads, limits = [], resumed = [], caretakerSince, only, since, until, now }) {
  until = Math.min(until, now);
  const within = at => at >= since && at < until;
  let tasks = projects.flatMap(project => taskHistories(events.get(project.id) ?? []).map(task => ({ ...task, project: project.id, name: `${project.kataProject}#${task.ref}` })));
  const byThread = new Map();
  for (const task of tasks) for (const id of task.threadIds) byThread.set(id, [...byThread.get(id) ?? [], task]);
  const known = new Map(threads.map(thread => [thread.threadId, thread]));
  const leads = new Set(threads.map(thread => thread.parentId).filter(Boolean));
  // A subagent works for the task of its parent, unless it is on a task itself.
  const above = thread => {
    const line = [];
    for (let row = thread; row && !line.includes(row); row = known.get(row.parentId)) line.push(row);
    return line;
  };
  const tasksOf = thread => above(thread).map(row => byThread.get(row.threadId)).find(Boolean) ?? [];
  const remoteReviews = new Set(threads.flatMap(thread => thread.usage?.remoteReviewThreadIds ?? []));
  // Who works on what is settled above with every project in sight.
  if (only) {
    threads = threads.filter(thread => tasksOf(thread).some(task => task.project === only));
    tasks = tasks.filter(task => task.project === only);
  }
  const kindOf = thread => {
    const line = above(thread);
    if (line.some(row => row.reviews || row.usage?.role === "reviewer" || remoteReviews.has(row.threadId))) return "review";
    if (line.at(-1).visit) return "coordination";
    return leads.has(thread.threadId) ? "leading" : "execution";
  };

  const kinds = Object.fromEntries(["execution", "review", "coordination", "leading"].map(kind => [kind, { hours: 0, turns: 0, tokens: noTokens() }]));
  const models = new Map(), turnsBy = { completed: 0, failed: 0, interrupted: 0, cancelled: 0 };
  const attributed = { oneTask: 0, severalTasks: 0, noTask: 0 };
  const cost = new Map(tasks.map(task => [task, { own: 0, shared: 0, threads: 0, reviews: 0, pullRequests: new Set(), sharedPullRequests: new Set() }]));
  const pulls = new Map(), reads = [];
  let turns = 0, measured = 0, total = 0;
  for (const thread of threads) {
    const linked = tasksOf(thread);
    for (const { host, repository, number, source, snapshot } of thread.pullRequests ?? []) {
      if (source === "stack-dismissed") continue;
      const key = `${host}/${repository}#${number}`;
      // The same pull request can be on several threads, and each remembers the state it saw last.
      if (!pulls.get(key) || (time(snapshot?.syncedAt) || 0) > (time(pulls.get(key).syncedAt) || 0)) pulls.set(key, snapshot ?? {});
      for (const task of linked) cost.get(task)?.[linked.length > 1 ? "sharedPullRequests" : "pullRequests"].add(key);
    }
    if (!thread.usage) continue;
    reads.push(...thread.usage.turns);
    const kind = kindOf(thread), spent = lasted(thread.usage.turns, since, until);
    const started = thread.usage.turns.filter(turn => within(time(turn.startedAt)));
    total += spent;
    kinds[kind].hours += spent;
    kinds[kind].turns += started.length;
    attributed[linked.length > 1 ? "severalTasks" : linked.length ? "oneTask" : "noTask"] += spent;
    for (const task of linked) {
      const row = cost.get(task);
      if (!row) continue;
      row[linked.length > 1 ? "shared" : "own"] += spent;
      row.threads++;
      if (kind === "review") row.reviews += started.length;
    }
    // A turn that crosses midnight belongs to the period it began in, so two periods side by side count it once.
    for (const { status, usage, model } of started) {
      turns++;
      if (status in turnsBy) turnsBy[status]++;
      if (!Number.isFinite(usage?.inputTokens) || !Number.isFinite(usage?.outputTokens)) continue;
      if (usage.usageStatus === "complete") measured++;
      addTokens(kinds[kind].tokens, usage);
      const name = model ?? usage.models?.[0] ?? "unknown";
      if (!models.has(name)) models.set(name, noTokens());
      addTokens(models.get(name), usage);
    }
  }
  for (const row of Object.values(kinds)) row.hours = hours(row.hours);
  for (const key of Object.keys(attributed)) attributed[key] = hours(attributed[key]);

  const brief = task => ({ task: task.name, title: task.title });
  const closes = tasks.flatMap(task => {
    const index = task.steps.findLastIndex(step => step.closed && within(step.at));
    // Only the last close in the period counts, and not one that was taken back within it.
    if (index < 0 || task.steps.slice(index + 1).some(step => step.reopened && within(step.at))) return [];
    const { at, reason, byPerson } = task.steps[index], before = task.steps.slice(0, index);
    const first = before.find(step => groups[step.stage]);
    return [{ task, at, reason, byPerson, before, took: first && at - first.at }];
  });
  const done = closes.filter(row => row.reason === "done");
  const where = {};
  for (const { before, at } of done) {
    before.forEach((step, i) => {
      const group = groups[step.stage];
      if (group) where[group] = (where[group] ?? 0) + (before[i + 1]?.at ?? at) - step.at;
    });
  }
  // A check of an earlier version says nothing about the one that was built after it.
  const checked = done.filter(row => !row.byPerson && row.before.findLastIndex(step => delivered.has(step.stage)) >
    row.before.findLastIndex(step => step.reopened || step.cause || built.has(step.stage)) &&
    !row.task.returns.some(back => back.at < row.at && back.at >= row.before.findLast(step => delivered.has(step.stage)).at));
  const byPerson = done.filter(row => row.byPerson);
  const came = done.filter(row => row.task.returns.some(back => back.at > row.at));

  const returns = tasks.flatMap(task => task.returns.filter(back => within(back.at)).map(back => ({ ...back, task })));
  const byCause = Object.fromEntries([...causes, "unrecorded"].map(cause => [cause, returns.filter(row => row.cause === cause).length]));
  const returned = Map.groupBy(returns, row => row.task);
  const states = [...pulls.values()];

  const limitAt = at => limits.findLast(row => row.at < at);
  const days = [];
  for (let from = Math.floor(since / day) * day; from < until; from += day) {
    const start = Math.max(from, since), end = Math.min(from + day, until);
    const finished = done.filter(row => row.at >= start && row.at < end), limit = limitAt(end);
    const spent = threads.reduce((sum, thread) => sum + (thread.usage ? lasted(thread.usage.turns, start, end) : 0), 0);
    days.push({ day: new Date(from).toISOString().slice(0, 10), averageAtWork: Math.round(spent / (end - start) * 10) / 10, done: finished.length,
      hoursToDone: spread(finished.filter(row => row.took !== undefined).map(row => row.took))?.median,
      caretaker: limit ? limit.mode === "off" ? "off" : limit.threads : "unknown" });
  }

  const linked = new Set(tasks.flatMap(task => [...task.threadIds]));
  const unread = threads.filter(thread => !thread.usage).length;
  return {
    since: new Date(since).toISOString(), until: new Date(until).toISOString(),
    results: {
      done: done.length, closedOtherwise: closes.length - done.length,
      confirmed: { byPerson: byPerson.length, afterDelivery: checked.length, notRecorded: done.length - byPerson.length - checked.length },
      cameBackLater: came.map(row => brief(row.task)).slice(0, LONGEST),
      pullRequests: { merged: states.filter(row => within(time(row.mergedAt))).length, open: states.filter(row => row.state === "open").length,
        closedUnmerged: states.filter(row => row.state === "closed" && !row.mergedAt && within(time(row.closedAt))).length },
      hoursToDone: spread(done.filter(row => row.took !== undefined).map(row => row.took)),
      whereTimeWent: Object.fromEntries(Object.entries(where).map(([key, ms]) => [key, hours(ms)])),
    },
    returns: {
      total: returns.length, byCause, tasks: returned.size,
      repeated: [...returned].filter(([, rows]) => rows.length > 1).sort((a, b) => b[1].length - a[1].length).slice(0, LONGEST)
        .map(([task, rows]) => ({ ...brief(task), times: rows.length, causes: rows.map(row => row.cause) })),
      regressions: returns.filter(row => row.cause === "regression").map(row => ({ ...brief(row.task), at: new Date(row.at).toISOString() })),
      checksWithUnclearEnd: tasks.reduce((sum, task) => sum + task.unclear.filter(within).length, 0),
      technical: { failedTurns: turnsBy.failed, interruptedTurns: turnsBy.interrupted, stoppedTurns: turnsBy.cancelled, startedAgain: resumed.filter(uid => tasks.some(task => task.uid === uid)).length },
    },
    work: { agentHours: hours(total), byKind: kinds, byTask: attributed,
      byModel: [...models].map(([model, tokens]) => ({ model, ...tokens })).sort((a, b) => b.output - a.output) },
    mostWork: [...cost].filter(([, row]) => row.own + row.shared > 0).sort(([, a], [, b]) => b.own - a.own || b.shared - a.shared).slice(0, LONGEST)
      .map(([task, row]) => ({ ...brief(task), hours: hours(row.own), sharedHours: hours(row.shared), threads: row.threads, reviewTurns: row.reviews,
        pullRequests: row.pullRequests.size, sharedPullRequests: row.sharedPullRequests.difference(row.pullRequests).size,
        returns: returned.get(task)?.length ?? 0, stage: task.steps.at(-1)?.stage ?? "open" })),
    days,
    coverage: {
      threads: { read: threads.length - unread, unread, linkedButNotHere: [...linked].filter(id => !known.has(id)).length },
      turns: { total: turns, withFullUsage: measured },
      done: { withStart: done.filter(row => row.took !== undefined).length, withThread: done.filter(row => row.task.threadIds.size).length },
      returnsWithCause: returns.length - byCause.unrecorded,
      pullRequestsWithoutState: states.filter(row => !row.state).length,
      ...(caretakerSince > since && { caretakerWorkSince: new Date(caretakerSince).toISOString() }),
      caretakerSettingsSince: limits.length ? new Date(limits[0].at).toISOString() : null,
    },
  };
}
