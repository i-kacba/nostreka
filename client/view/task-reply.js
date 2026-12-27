// SPDX-License-Identifier: MPL-2.0
import { getReplyDraft, setReplyDraft } from "./task-drafts.js";
import { button, el, t } from "./ui.js";

export function replyEditor(question, answer, later, onDraft) {
  const take = question.stage === "accept";
  const placeholder = take ? t("What still needs to change?", "Co trzeba poprawić?") : t("Write a reply…", "Napisz odpowiedź…");
  const input = Object.assign(el("textarea"), { rows: 3, maxLength: 10000, placeholder, ariaLabel: placeholder, value: getReplyDraft(question) });
  input.setAttribute("aria-keyshortcuts", "Control+Enter Meta+Enter");
  const submit = async action => {
    if (input.readOnly) return;
    input.readOnly = true;
    update();
    try { await answer(action, input.value); }
    finally { input.readOnly = false; update(); }
  };
  const accept = take && button(t("Accept", "Akceptuję"), () => submit("accept"));
  const send = button(take ? t("Send back", "Oddaj do poprawy") : t("Save decision", "Wyślij odpowiedź"), () => submit("answer"), "", !take && "send");
  const hint = el("small", "grow");
  const shortcut = el("small", "task-shortcut", /Mac/.test(globalThis.navigator?.platform) ? "⌘ + Enter" : "Ctrl + Enter");
  function update() {
    const typed = !!input.value.trim();
    hint.textContent = typed ? t("Draft", "Szkic") : "";
    send.disabled = input.readOnly || !typed;
    send.className = typed || !take ? "primary" : "secondary";
    if (later) later.disabled = input.readOnly;
    if (take) {
      accept.disabled = input.readOnly || typed;
      accept.className = typed ? "secondary" : "primary";
      accept.title = typed ? t("Clear feedback to accept.", "Usuń uwagi, aby zaakceptować bez poprawek.") : "";
    }
  }
  input.oninput = () => { setReplyDraft(question, input.value); update(); onDraft?.(); };
  input.onkeydown = event => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing && !event.repeat) {
      event.preventDefault();
      send.click();
    }
  };
  update();
  return el("div", "stack task-reply", el("div", "reply-field", input, el("div", "row", hint, shortcut)),
    el("div", "row wrap reply-actions", later, el("span", "grow"), accept, send));
}
