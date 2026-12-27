// SPDX-License-Identifier: MPL-2.0
import { button, dialog, el, request, t } from "./ui.js";

export function createTask(project, projects, onCreated) {
  const title = Object.assign(el("input"), { maxLength: 240 });
  const body = Object.assign(el("textarea"), { rows: 5, maxLength: 50000 });
  const where = el("select");
  for (const { id, name } of projects) {
    const option = new Option(name, id);
    option.dataset.project = id;
    where.append(option);
  }
  if (project) where.value = project;
  const priority = el("select");
  priority.append(new Option(t("No priority", "Bez priorytetu"), ""), new Option(t("First", "Pierwszeństwo"), "0"),
    ...[1, 2, 3, 4].map(n => new Option("P" + n, String(n))));
  // Retrying a lost response must not create another ticket.
  let previous, once;
  const add = button(t("Create task", "Dodaj zadanie"), async () => {
    const values = { project: where.value, title: title.value.trim(), body: body.value,
      priority: priority.value ? Number(priority.value) : undefined };
    const signature = JSON.stringify(values);
    if (signature !== previous) once = crypto.randomUUID();
    previous = signature;
    const fields = [title, body, where, priority, add];
    fields.forEach(field => { field.disabled = true; });
    try {
      const task = await request("createTask", { ...values, once });
      if (!box.open) return;
      box.close();
      await onCreated(task);
    } finally { fields.forEach(field => { field.disabled = false; }); }
  }, "primary");
  add.disabled = true;
  title.oninput = () => { add.disabled = !title.value.trim(); };
  const box = dialog(t("New task", "Nowe zadanie"),
    el("div", "stack new-space-task", el("label", "", t("Title", "Tytuł"), title),
      el("div", "row wrap", el("label", "grow", t("Project", "Projekt"), where), el("label", "grow", t("Priority", "Priorytet"), priority)),
      el("label", "", t("Description", "Opis"), body),
      el("div", "row end", button(t("Cancel", "Anuluj"), () => box.close()), add)));
  title.focus();
  return box;
}
