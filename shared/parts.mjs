// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";

// Clients read whole lists again after every change: thousands of threads, although one of them is new. They name
// what they have by its digest and get only the rows that differ. `joinParts` in transport.mjs puts them together.
const smallest = 1024, largest = 16 * 1024 * 1024;
const kept = new Map();
let size = 0;

function keep(mark, rows, length) {
  size -= kept.get(mark)?.length ?? 0;
  kept.delete(mark);
  kept.set(mark, { rows, length });
  size += length;
  for (const [oldest, { length }] of kept) {
    if (size <= largest) break;
    kept.delete(oldest);
    size -= length;
  }
}

// Each step is either `[start, count]` in the earlier list or a new row.
function difference(before, after, list) {
  const places = new Map(), result = [];
  for (const [i, row] of before.entries()) if (!places.has(row)) places.set(row, i);
  for (const [i, row] of after.entries()) {
    const last = result.at(-1);
    if (Array.isArray(last) && before[last[0] + last[1]] === row) last[1]++;
    else result.push(places.has(row) ? [places.get(row), 1] : { row: list[i] });
  }
  return result;
}

export function changedParts(value, have) {
  const rest = { ...value }, marks = {}, changes = {};
  for (const [name, part] of Object.entries(value)) {
    if (!part || typeof part !== "object") continue;
    const list = Array.isArray(part) ? part : Object.entries(part).filter(([, entry]) => entry !== undefined);
    const rows = list.map(row => JSON.stringify(row) ?? "null");
    const text = rows.join("\n");
    if (text.length < smallest) continue;
    const mark = marks[name] = createHash("sha256").update(text).digest("base64url").slice(0, 22);
    const before = have?.[name] === mark ? null : kept.get(have?.[name]);
    if (have?.[name] === mark) changes[name] = 0;
    else if (before) {
      const steps = difference(before.rows, rows, list);
      if (JSON.stringify(steps).length < text.length / 2) changes[name] = { steps, object: list !== part || undefined };
    }
    if (name in changes) delete rest[name];
    keep(mark, rows, text.length);
  }
  return { ...rest, marks, changes };
}
