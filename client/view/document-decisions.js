// SPDX-License-Identifier: MPL-2.0
// Applicable decisions panel shown above Links in the document reader.
import { button, el, t } from "./ui.js";

export function scopeLabel(scope) {
  return scope.kind === "space"
    ? t("Whole Space", "Cały Space")
    : t(`Project: ${scope.name}`, `Projekt: ${scope.name}`);
}

function scopeCountLabel(scope) {
  const name = scope.kind === "space"
    ? t("Whole Space", "Cały Space")
    : t(`Project ${scope.name}`, `Projekt ${scope.name}`);
  return t(`${name}: all ${scope.count}`, `${name}: wszystkie (${scope.count})`);
}

// Nothing when no decisions are in force.
export function decisionsPanel({ scopes = [], linked = [], partial = false }, { openDecision, openScope }) {
  const total = scopes.reduce((sum, s) => sum + (s.count ?? 0), 0);
  const anyUnparsed = scopes.some(s => s.unparsed);
  if (!linked.length && !total && !anyUnparsed && !partial) return null;

  const scopeById = new Map(scopes.map(s => [s.spaceId, s]));
  const summary = linked.length
    ? t(`Decisions: ${linked.length} about this document`, `Decyzje: ${linked.length} o tym dokumencie`)
    : total
      ? t(`Decisions in force: ${total}`, `Obowiązujące decyzje: ${total}`)
      : t("Decisions", "Decyzje");

  const rows = [];
  if (linked.length) {
    rows.push(el("ul", "own-tasks", ...linked.map(item => {
      const scope = scopeById.get(item.spaceId);
      const open = button(el("span", "truncate", item.title), () => openDecision(item), "task-thread grow");
      open.title = item.title;
      return el("li", "row", open, scope && el("small", "", scopeLabel(scope)));
    })));
  }

  for (const scope of scopes) {
    if (!scope.count && !scope.unparsed) continue;
    const label = scope.unparsed && !scope.count
      ? `${scopeLabel(scope)} · ${t("Open decisions.md", "Otwórz decisions.md")}`
      : scopeCountLabel(scope);
    rows.push(el("div", "row wrap", button(el("span", "truncate", label), () => openScope(scope), "task-thread")));
  }

  if (partial) {
    rows.push(el("small", "", t("Couldn’t read some decisions. Try again.", "Nie udało się wczytać części decyzji. Spróbuj ponownie.")));
  }

  return el("details", "document-links document-decisions",
    el("summary", "", summary),
    el("div", "stack", ...rows));
}
