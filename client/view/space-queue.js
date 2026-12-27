// SPDX-License-Identifier: MPL-2.0
import { button, dialog, el, flash, icon, locale, notice, request, t, tool } from "./ui.js";
import { getReplyDraft, setReplyDraft } from "./task-drafts.js";
import { replyEditor } from "./task-reply.js";
import { taskKey } from "./task-list.js";

const kinds = { decide: t("Decisions", "Do decyzji"), accept: t("To accept", "Do odbioru") };
const stamp = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const keyOf = task => JSON.stringify([task.uid, taskKey(task), task.stage, task.asked ?? task.updatedAt]);
const nextKind = kind => kind === "decide" ? "accept" : "decide";

export function spaceQueue({ openTask, changed, refresh, automatic }) {
  const node = el("section", "space-queue");
  const heading = el("div", "queue-heading row");
  const nav = el("div", "queue-nav");
  const list = el("div", "queue-list");
  const pane = el("div", "queue-question");
  const split = el("div", "queue-split", list, pane);
  node.append(heading, nav, split);
  const picked = {}, later = new Set(), history = new Map(), pending = new Set();
  let kind = "decide", rows = [], names, folded = false, menu = false, current, previous, log;
  let revision = 0, signature;
  const items = stage => rows.filter(task => task.stage === stage);
  const label = task => (names.get(task.project) ?? "") + "#" + task.ref;
  const active = () => rows.find(task => keyOf(task) === picked[kind] && task.stage === kind);
  const other = () => nextKind(kind);

  function choose(stage, key) {
    kind = stage;
    picked[kind] = key;
    folded = menu = false;
    draw();
  }
  function move(step) {
    const group = items(kind);
    if (!group.length) return;
    const i = group.indexOf(active());
    choose(kind, keyOf(group[(i + step + group.length) % group.length]));
  }
  function advance(task) {
    if (kind !== task.stage || picked[kind] !== keyOf(task)) return;
    const group = items(kind), index = group.findIndex(row => keyOf(row) === keyOf(task));
    const next = [...group.slice(index + 1), ...group.slice(0, index)].find(row =>
      keyOf(row) !== keyOf(task) && !later.has(keyOf(row)));
    picked[kind] = next && keyOf(next);
    menu = false;
  }
  function postpone(task) {
    const key = keyOf(task);
    later.add(key);
    advance(task);
    draw();
    notice(t("Set aside in this view", "Odłożono w tym widoku") + " · " + label(task),
      button(t("Undo", "Cofnij"), () => {
        if (!rows.some(row => keyOf(row) === key)) return;
        later.delete(key);
        choose(task.stage, key);
        notice();
      }, "accent"));
  }
  function showHistory() {
    const entries = [...history.values()].reverse();
    log = dialog(t("Your replies", "Twoje odpowiedzi"), ...entries.map(({ task, text }) =>
      el("section", "queue-answer", button(task.title, () => { log.close(); return openTask(task); }, "space-link"),
        el("small", "", label(task)), el("p", "passage", text))));
  }
  async function submit(task, action, draft) {
    const key = keyOf(task);
    if (pending.has(key) || picked[kind] !== key || !active()) return;
    const mine = revision;
    pending.add(key);
    try {
      const result = await request("answerTask", { project: task.project, ref: task.ref, asked: task.asked, action,
        text: action === "answer" ? draft.trim() : undefined });
      if (mine !== revision || !node.isConnected) return;
      if (getReplyDraft(task) === draft) setReplyDraft(task, "");
      history.set(key, { task, text: action === "accept" ? t("Accepted", "Zaakceptowano") : draft });
      const writing = document.activeElement === pane.querySelector("textarea") && picked[kind] === key;
      advance(task);
      changed(result);
      if (writing) pane.querySelector("textarea")?.focus({ preventScroll: true });
      const message = (action === "accept" ? t("Accepted", "Zaakceptowano") : task.stage === "accept" ?
        t("Sent back", "Oddano do poprawy") : t("Reply saved", "Zapisano odpowiedź")) + " · " + label(task);
      if (result.stage === "answered" && (!automatic?.() || result.together !== undefined))
        notice(message, button(t("Open task", "Otwórz zadanie"), () => { notice(); return openTask(result); }, "accent"));
      else flash(message);
    } catch (error) {
      if (mine !== revision || error.name === "AbortError") return;
      if (error.status !== 409) throw error;
      await refresh();
      notice(task.children?.open && action === "accept" ? t("There are open subtasks.", "Zadanie ma otwarte podzadania.") :
        t("The task changed. Check it before replying.", "Zadanie się zmieniło. Sprawdź je przed odpowiedzią."));
    } finally { pending.delete(key); }
  }
  function marker(task, i) {
    const drafted = getReplyDraft(task).trim();
    return el("span", "queue-index", drafted ? icon("file") : later.has(keyOf(task)) ? icon("background") : String(i + 1));
  }
  function drawList() {
    const group = items(kind);
    list.replaceChildren(...group.map((task, i) => {
      const row = button(el("span", "truncate grow", task.title), () => choose(kind, keyOf(task)), "queue-select");
      row.prepend(marker(task, i));
      row.title = task.title;
      row.ariaLabel = [getReplyDraft(task).trim() ? t("Draft", "Szkic") : later.has(keyOf(task)) && t("Later", "Później"), task.title].filter(Boolean).join(" · ");
      row.ariaPressed = String(picked[kind] === keyOf(task));
      return row;
    }));
  }
  function draw() {
    if (!items(kind).length && items(other()).length) kind = other();
    const fold = button(el("h2", "", t("Your turn", "Twoja kolej")), () => { folded = !folded; draw(); }, "queue-fold");
    fold.append(icon("back"));
    fold.setAttribute("aria-expanded", String(!folded));
    const tabs = el("div", "space-tabs", ...Object.entries(kinds).map(([stage, name]) => {
      const choice = button(el("span", "", name, el("small", "", String(items(stage).length))),
        () => choose(stage, picked[stage]));
      choice.ariaPressed = String(kind === stage);
      choice.disabled = !items(stage).length;
      return choice;
    }));
    const saved = button(t("Replies", "Odpowiedzi") + (history.size ? " · " + history.size : ""), showHistory, "queue-history", "history");
    saved.disabled = !history.size;
    heading.replaceChildren(fold, tabs, saved);
    nav.hidden = split.hidden = folded;
    split.classList.toggle("show-list", menu);
    const group = items(kind);
    if (!active()) {
      const first = group.find(task => !later.has(keyOf(task)));
      picked[kind] = first && keyOf(first);
    }
    const task = active();
    const toggle = button(menu ? t("Back to task", "Wróć do zadania") : t("Task list", "Lista zadań"),
      () => { menu = !menu; draw(); }, "accent", "list");
    const forward = tool(t("Next task", "Następne zadanie"), "back", () => move(1));
    forward.classList.add("queue-forward");
    nav.replaceChildren(toggle, el("span", "grow"));
    if (!menu && task && group.length > 1) nav.append(el("small", "", (group.indexOf(task) + 1) + t(" of ", " z ") + group.length),
      tool(t("Previous task", "Poprzednie zadanie"), "back", () => move(-1)), forward);
    if (!group.length) nav.hidden = true;
    drawList();
    const key = task && keyOf(task);
    if (current && !rows.some(row => keyOf(row) === keyOf(current)) && getReplyDraft(current)) previous = current;
    current = task;
    node.hidden = !rows.length && !history.size && !previous;
    // Keep an active editor and the caret through refreshes, also when the list changed.
    const value = task && getReplyDraft(task);
    const caption = task && JSON.stringify([task.title, label(task), task.text, task.next, later.has(key), previous && keyOf(previous)]);
    if (task && pane.dataset.question === key && pane.querySelector("textarea")?.value === value &&
        pane.dataset.caption === caption) return;
    pane.dataset.question = key ?? "";
    pane.replaceChildren();
    if (previous) {
      const stale = previous;
      pane.append(el("details", "previous-reply", el("summary", "", t("Previous draft", "Poprzedni szkic") + " · " + label(stale)),
        el("p", "passage", getReplyDraft(stale)), button(t("Discard draft", "Usuń szkic"), () => {
          setReplyDraft(stale, ""); previous = undefined; pane.dataset.question = ""; draw();
        })));
    }
    if (!task) {
      pane.append(el("p", "muted", group.length ? t("The rest is set aside.", "Reszta na później.") : t("Nothing else is waiting.", "Nic więcej nie czeka.")));
      if (group.length) pane.append(button(t("Return to these tasks", "Wróć do odłożonych"), () => choose(kind, keyOf(group[0])), "secondary"));
      return;
    }
    pane.dataset.caption = caption;
    const title = button(el("span", "grow", task.title), () => openTask(task), "queue-title");
    title.append(icon("back"));
    const at = Date.parse(task.at ?? task.updatedAt);
    pane.append(title, el("small", "", label(task), Number.isFinite(at) && " · " + stamp.format(at),
      later.has(key) && t(" · Later", " · Odłożone")));
    if (task.text) pane.append(el("p", "passage queue-context", task.text));
    if (task.next) {
      if (kind === "accept") pane.append(el("h3", "", t("What to check", "Co sprawdzić")));
      pane.append(el("p", "passage queue-text", task.next));
    }
    if (!task.text && !task.next) pane.append(button(t("Read task description", "Przeczytaj opis zadania"), () => openTask(task), "accent"));
    const laterButton = button(t("Later", "Później"), () => postpone(task), "reply-later", "background");
    pane.append(replyEditor(task, (action, text) => submit(task, action, text), laterButton, drawList));
  }
  return { node,
    update(tasks, projects) {
      names = new Map(projects.map(p => [p.id, p.name]));
      if (previous && !names.has(previous.project)) previous = undefined;
      if (current && !names.has(current.project)) current = undefined;
      for (const [k, item] of history) if (!names.has(item.task.project)) { history.delete(k); log?.close(); }
      for (const task of tasks) if (task.stage === "answered" && task.text && ![...history.values()].some(entry =>
        taskKey(entry.task) === taskKey(task) && entry.text.trim().slice(0, 2000) === task.text))
        history.set(keyOf(task), { task, text: task.text });
      // New arrivals join the end of the queue, as on the phone.
      const next = tasks.filter(task => Object.hasOwn(kinds, task.stage)).sort((a, b) =>
        Date.parse(a.at ?? a.updatedAt) - Date.parse(b.at ?? b.updatedAt) || taskKey(a).localeCompare(taskKey(b)));
      const serial = JSON.stringify([next, projects, history.size, next.map(getReplyDraft)]);
      if (serial === signature && (!current || pane.querySelector("textarea")?.value === getReplyDraft(current))) return;
      signature = serial;
      rows = next;
      draw();
    },
    reset() {
      revision++;
      log?.close();
      rows = [];
      later.clear();
      history.clear();
      pending.clear();
      previous = current = signature = picked.decide = picked.accept = undefined;
      folded = menu = false;
      kind = "decide";
      pane.replaceChildren();
      list.replaceChildren();
      node.hidden = true;
    } };
}
