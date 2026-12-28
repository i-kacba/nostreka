// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { changedParts } from "../shared/parts.mjs";
import { joinParts } from "../shared/transport.mjs";

const wire = value => JSON.parse(JSON.stringify(value));
const threads = Array.from({ length: 600 }, (_, i) => ({ threadId: "thread-" + i, title: "Title " + i, date: 1000 - i }));

// A client that rebuilds a list wrongly would show, move or notify about the wrong thread.
test("a client rebuilds every list from the rows that changed", () => {
  let seed = 7;
  const random = n => (seed = seed * 48271 % 2147483647) % n;
  let value = { available: true, threads, spaces: [{ id: "personal" }],
    hidden: Object.fromEntries(threads.slice(0, 80).map(row => [row.threadId, false])) };
  let known = joinParts(undefined, wire(changedParts(value)));
  assert.deepEqual((({ marks, ...rest }) => rest)(known), value);
  for (let round = 0; round < 200; round++) {
    const next = { ...value, threads: [...value.threads], hidden: { ...value.hidden }, available: !random(2) };
    for (let edits = random(4); edits >= 0; edits--) {
      const i = random(next.threads.length);
      switch (random(5)) {
        case 0: next.threads.splice(i, 1); break;
        case 1: next.threads.unshift({ threadId: "new-" + round + "-" + edits, title: "\n\"" }); break;
        case 2: next.threads[i] = { ...next.threads[i], running: !next.threads[i].running }; break;
        case 3: next.threads.unshift(...next.threads.splice(i, 1)); break;
        case 4: next.hidden["thread-" + random(120)] = !random(2);
      }
    }
    const answer = wire(changedParts(next, known.marks));
    assert.ok(JSON.stringify(answer).length < 4000);
    // A lost answer leaves the client with its older list.
    if (random(4)) known = joinParts(known, answer);
    assert.deepEqual((({ marks, ...rest }) => rest)(joinParts(known, wire(changedParts(next, known.marks)))), next);
    value = next;
  }
});

test("an older client, an unknown list and small fields arrive whole", () => {
  const first = changedParts({ threads, spaces: [] });
  assert.equal(first.threads, threads);
  assert.deepEqual(first.changes, {});
  const other = changedParts({ threads, spaces: [] }, { threads: "somebody-else", spaces: 1 });
  assert.deepEqual([other.threads, other.spaces, other.changes], [threads, [], {}]);
  // A list that became short no longer has a digest.
  const short = joinParts(first, wire(changedParts({ threads: threads.slice(0, 2), spaces: [] }, first.marks)));
  assert.deepEqual([short.threads, short.marks], [threads.slice(0, 2), {}]);
  assert.throws(() => joinParts(undefined, changedParts({ threads }, first.marks)));
});
