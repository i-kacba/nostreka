// SPDX-License-Identifier: MPL-2.0
// Where a document or a task comes from, and what came from a document.
import { stageMark } from "./task-board.js";
import { button, el, request, t } from "./ui.js";

const fileName = path => path.split("/").at(-1);

// `leave` closes what is in the way of the page that opens.
export function sourceRow(source, leave) {
  const label = el("small", "", t("Comes from", "Powstało z"));
  if (source.unavailable) return el("div", "source-row row wrap", label, el("span", "muted", t("a source that isn’t available here", "źródła, które nie jest tu dostępne")));
  const { spaceId, space, name, revisionId, isCurrent } = source;
  const open = revisionId => async () => { await request("openSpace", { spaceId, document: { name, revisionId } }); leave?.(); };
  const current = button(el("span", "truncate", fileName(name)), open(), "task-thread", "file");
  current.title = `${space}/${name}`;
  return el("div", "source-row row wrap", label, current, el("small", "", space),
    isCurrent === false && button(t("Version used then", "Wersja z tamtej chwili"), open(revisionId), "task-thread", "history"));
}

const taskRow = task => {
  const open = button(el("span", "truncate", task.title), () => request("openTask", { uid: task.uid }), "task-thread grow");
  open.title = task.title;
  return el("li", "row", open, stageMark(task), el("small", "", `${task.projectName}#${task.ref}`));
};

// Nothing for a document without links.
export function linksPanel({ source, documents = [], tasks = [], hidden, partial }) {
  const count = documents.reduce((sum, row) => sum + row.tasks.length, tasks.length);
  if (!source && !documents.length && !count && !hidden && !partial) return null;
  const summary = [source && t("Comes from ", "Powstało z: ") + (source.unavailable ? t("an unavailable source", "niedostępne źródło") : fileName(source.name)),
    documents.length && t("Documents: ", "Dokumenty: ") + documents.length, count && t("Tasks: ", "Zadania: ") + count].filter(Boolean).join(" · ");
  return el("details", "document-links", el("summary", "", summary || t("Links", "Powiązania")),
    el("div", "stack",
      source && sourceRow(source),
      documents.length + tasks.length > 0 && el("small", "", t("What came from it", "Co z tego powstało")),
      // Its own tasks come first, so that they don't pass for part of the last plan.
      tasks.length > 0 && el("ul", "own-tasks", ...tasks.map(taskRow)),
      ...documents.map(row => el("div", "", documentRow(row), row.tasks.length > 0 && el("ul", "", ...row.tasks.map(taskRow)))),
      hidden && el("small", "", t("Some linked work isn’t available from this Space.", "Część powiązanych prac nie jest dostępna z tego Space.")),
      partial && el("small", "", t("Couldn’t read all tasks. Reload the file to try again.", "Nie udało się odczytać wszystkich zadań. Odśwież plik, żeby spróbować ponownie."))));
}

function documentRow({ spaceId, space, name }) {
  const open = button(el("span", "truncate", fileName(name)), () => request("openSpace", { spaceId, document: { name } }), "task-thread", "file");
  open.title = `${space}/${name}`;
  return el("div", "row wrap", open, el("small", "", space));
}
