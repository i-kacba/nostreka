// SPDX-License-Identifier: MPL-2.0
// Pull requests that agents hand over for a review. Two keys of a task hold them, apart from `nostreka.now`, which many
// hands overwrite: `nostreka.pulls` says what was handed over and `nostreka.reviews` what came of it, both by link.
// A tool that merges needs nothing but these two keys.
import { fail } from "../shared/seszat.mjs";

const link = /^https?:\/\/([^/\s?#]+)\/([^\s?#]+?)\/(?:pull|pulls|~pulls|-\/merge_requests|pull-requests|pullrequest)\/(\d+)\/?(?:[?#]\S*)?$/;
const commit = /^[0-9a-f]{40,64}$/;
const verdicts = new Set(["started", "ok", "faults", "skipped", "unavailable"]);
const LONGEST = 8000;
export const isPullLink = value => typeof value === "string" && link.test(value);

// The address without its tail, and the repository the way Tasks names it.
export function pullLink(value) {
  const [, host, path, number] = typeof value === "string" && value.length <= 1000 && link.exec(value.trim()) || [];
  if (!host) fail(400, "Give the full link of the pull request.");
  return { url: value.trim().replace(/[?#].*$/, "").replace(/\/$/, ""), repository: `${host.toLowerCase()}/${path}`, number: Number(number) };
}
export function headOf(value) {
  if (typeof value !== "string" || !commit.test(value)) fail(400, "Give the full hash of the newest commit.");
  return value;
}

const record = value => value && typeof value === "object" && !Array.isArray(value) ? value : {};
const words = value => typeof value === "string" && value.trim() ? value.trim().slice(0, LONGEST) : undefined;
const instant = value => Number.isNaN(Date.parse(value)) ? undefined : new Date(value).toISOString();

// What was handed over for a task. `review` is about this version, `before` about an earlier one.
export function pullsOf(metadata) {
  const reviews = record(metadata?.["nostreka.reviews"]);
  return Object.entries(record(metadata?.["nostreka.pulls"])).flatMap(([url, entry]) => {
    if (!link.test(url) || !commit.test(entry?.head)) return [];
    const { head, thread, merges } = entry, at = instant(entry.at);
    const said = record(reviews[url]);
    const found = commit.test(said.head) && verdicts.has(said.verdict) &&
      { head: said.head, verdict: said.verdict, text: words(said.text), at: instant(said.at) };
    // A reviewer who met a newer commit has read that one.
    const current = found && (found.head === head || (found.verdict !== "started" && Date.parse(found.at) >= Date.parse(at)));
    return [{ url, head, at, thread: typeof thread === "string" ? thread : undefined, merges: words(merges),
      ...(found && { [current ? "review" : "before"]: found }) }];
  });
}
export const settled = pull => !!pull.review && pull.review.verdict !== "started";
