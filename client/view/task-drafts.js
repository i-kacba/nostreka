// SPDX-License-Identifier: MPL-2.0
// Every place that answers a question edits the same reply. A newer question never inherits it.
const drafts = new Map(), picks = new Map();
const key = task => JSON.stringify([task.project, task.ref, task.uid, task.asked ?? [task.stage, task.text, task.next, task.updatedAt]]);

// On the desktop each page of a Space is a document of its own. They tell each other, so nothing has to be stored.
let pages, heard;
function join() {
  if (pages) return;
  pages = new BroadcastChannel("nostreka-task-drafts");
  pages.unref?.();
  pages.onmessage = ({ data }) => {
    if (data.ask) return drafts.size && pages.postMessage({ rows: [...drafts] });
    for (const [id, text] of data.rows) if (text) drafts.set(id, text); else drafts.delete(id);
    heard?.();
  };
  pages.postMessage({ ask: true });
}

export function getReplyDraft(task) {
  join();
  return drafts.get(key(task)) ?? "";
}
export function setReplyDraft(task, text) {
  join();
  const id = key(task);
  if (text) drafts.set(id, text);
  else if (!drafts.delete(id)) return;
  pages.postMessage({ rows: [[id, text]] });
}
export const onReplyDrafts = run => { heard = run; };

// What is chosen but not sent yet, by question.
export function getPicks(task) {
  const id = key(task);
  if (!picks.has(id)) picks.set(id, {});
  return picks.get(id);
}
export const forgetPicks = task => picks.delete(key(task));

export function clearReplyDrafts() {
  drafts.clear();
  picks.clear();
  pages?.close();
  pages = undefined;
}
