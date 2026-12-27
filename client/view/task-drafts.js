// SPDX-License-Identifier: MPL-2.0
// The queue and the task dialog edit the same reply. A newer question never inherits it.
const drafts = new Map();
const key = task => JSON.stringify([task.project, task.ref, task.uid, task.asked ?? [task.stage, task.text, task.next, task.updatedAt]]);

export const getReplyDraft = task => drafts.get(key(task)) ?? "";
export function setReplyDraft(task, text) {
  if (text) drafts.set(key(task), text);
  else drafts.delete(key(task));
}
export const clearReplyDrafts = () => drafts.clear();
