// SPDX-License-Identifier: MPL-2.0
import { taskKey } from "./task-list.js";

export const merged = pull => !!pull.mergedAt || pull.state === "merged" || pull.state === "done";

const latest = pull => Math.max(...[pull.at, pull.reviewedAt, pull.mergedAt, pull.releasedAt].filter(Boolean).map(Date.parse));

function newer(a, b) {
  const change = Date.parse(a.at) - Date.parse(b.at) || latest(a) - latest(b);
  if (change) return change > 0;
  if (!!a.releasedAt !== !!b.releasedAt) return !!a.releasedAt;
  return merged(a) && !merged(b);
}

// The same PR can belong to several tasks. Use one snapshot, never a verdict from another head.
export function deliveryData(tasks) {
  const links = new Map();
  const schedules = [];
  for (const task of tasks) {
    if (task.delivery?.schedule) schedules.push({ ...task.delivery.schedule, at: Math.max(...task.delivery.pulls.map(latest)) });
    for (const pull of task.delivery?.pulls ?? []) {
      const url = pull.url.replace(/[?#].*$/, "").replace(/\/$/, "");
      const entry = links.get(url) ?? { pull, tasks: new Map() };
      if (newer(pull, entry.pull)) entry.pull = pull;
      entry.tasks.set(taskKey(task), task);
      links.set(url, entry);
    }
  }
  const pulls = [...links].map(([url, { pull, tasks }]) => ({ ...pull, url, tasks: [...tasks.values()] }))
    .sort((a, b) => latest(b) - latest(a));
  // A phone build and the desktop train may be on separate tasks.
  schedules.sort((a, b) => b.at - a.at);
  let schedule;
  for (const { at, ...plan } of schedules) {
    if (!schedule) schedule = plan;
    else if (schedule.zone === plan.zone) schedule = { ...plan, ...schedule };
  }
  const groups = new Map();
  for (const pull of pulls) {
    if (!merged(pull) || !pull.releasedAt) continue;
    const places = [...new Set(pull.places)].sort();
    const { version, releasedAt } = pull;
    // Each PR is confirmed separately, even in one version of the same product.
    const key = JSON.stringify(version ? [pull.url.split("/").slice(0, -2).join("/"), version] : [releasedAt, places]);
    const release = groups.get(key) ?? { key, releasedAt, version, places, pulls: [], tasks: new Map() };
    if (Date.parse(releasedAt) > Date.parse(release.releasedAt)) release.releasedAt = releasedAt;
    release.places = [...new Set([...release.places, ...places])].sort();
    release.pulls.push(pull);
    for (const task of pull.tasks) release.tasks.set(taskKey(task), task);
    groups.set(key, release);
  }
  const releases = [...groups.values()].sort((a, b) => Date.parse(b.releasedAt) - Date.parse(a.releasedAt));
  return { pulls, releases, schedule };
}

// Step through real instants, checking the scheduler's wall clock. Local hours can repeat or disappear.
export function plannedStarts(schedule, now) {
  if (!schedule?.everyHours) return [];
  const { zone, everyHours, nightlyHour } = schedule;
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const starts = [];
  const minute = 60_000;
  for (let at = (Math.floor(now / minute) + 1) * minute; at <= now + 24 * 60 * minute;) {
    const [hour, minutes] = clock.format(at).split(":").map(Number);
    if (!minutes) {
      if (hour % everyHours === 0) starts.push({ at, kind: "train" });
      if (hour === nightlyHour) starts.push({ at, kind: "nightly" });
    }
    at += (60 - minutes) * minute;
  }
  return starts;
}
