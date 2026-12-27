// SPDX-License-Identifier: MPL-2.0
// One line for each Space on the page of all of them: who looks after it, what goes on there and what stands still.
import { caretaker } from "./caretaker.js";
import { button, el, locale, request, t } from "./ui.js";

const columns = [["working", t("In progress", "W toku")], ["waiting", t("Pending", "Czeka na wynik")], ["check", t("To verify", "Do sprawdzenia")]];
const plural = new Intl.PluralRules(locale);
const atWork = n => t(n + (n === 1 ? " thread at work" : " threads at work"),
  n + " " + ({ one: "wątek", few: "wątki" }[plural.select(n)] ?? "wątków") + " w pracy");

// `open` gets the ID of a Space and where to start on its page.
export function spaceLines(open) {
  const body = el("div", "");
  const node = el("section", "space-lines", el("h2", "", "Spaces"),
    el("div", "space-line-row space-line-head", el("span", ""), ...columns.map(([, label]) => el("span", "", label))), body);
  const rows = new Map();
  function rowFor(id) {
    const care = caretaker(change => request("caretaker", { ...change, spaceId: id }), true, change => request("delivery", { ...change, spaceId: id }));
    const name = button("", () => open(id), "space-link");
    const threads = el("small", "");
    const cells = columns.map(([stage]) => button("", () => open(id, { tab: "tasks", stage }), "space-line-number"));
    const mark = el("span", "space-tag short");
    const line = el("div", "space-line", el("div", "space-line-row", el("div", "space-line-name", mark, el("div", "", name, el("div", "row wrap", care.head, threads))), ...cells), care.settings);
    return { line, care, update({ name: label, hue, running, counts }) {
      name.textContent = label;
      mark.style.setProperty("--hue", hue ?? 215);
      threads.textContent = running ? atWork(running) : "";
      cells.forEach((cell, i) => {
        const n = counts[i];
        cell.textContent = n ? String(n) : "–";
        cell.disabled = !n;
        cell.ariaLabel = label + " · " + columns[i][1] + ": " + n;
      });
    } };
  }
  return { node,
    on: id => !!rows.get(id)?.care.on,
    update(spaces, tasks, threads) {
      const holder = new Map(spaces.map(s => [s.id, s.parentId]));
      const shown = spaces.filter(s => !s.parentId && !s.archived);
      for (const [id, { line }] of rows) if (!shown.some(s => s.id === id)) { line.remove(); rows.delete(id); }
      for (const [i, space] of shown.entries()) {
        const { id } = space;
        const own = tasks.filter(task => holder.get(task.project) === id);
        if (!rows.has(id)) {
          rows.set(id, rowFor(id));
          rows.get(id).care.show(spaces.some(s => s.parentId === id));
          void rows.get(id).care.load();
        }
        const row = rows.get(id);
        row.update({ ...space, running: threads.filter(thread => thread.spaceId === id && ["running", "background"].includes(thread.status)).length,
          counts: columns.map(([stage]) => own.filter(task => task.stage === stage).length) });
        // Moving a line takes the focus from its settings and closes an open list.
        if (body.children[i] !== row.line) body.insertBefore(row.line, body.children[i] ?? null);
      }
    },
    load: () => Promise.all([...rows.values()].map(({ care }) => care.load())),
    reset() {
      for (const { line } of rows.values()) line.remove();
      rows.clear();
    } };
}
