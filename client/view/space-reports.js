// SPDX-License-Identifier: MPL-2.0
// On-demand list of Space friction reports (Stage A): inspect observations and remove single entries
// without badges, notifications, or automatic caretaker work.
import { button, date, el, flash, icon, request, t, tool } from "./ui.js";

const isReadUnavailable = error => error && (error.status === 400 || error.status === 403 || error.status === 404);

export function spaceReports({ openTask, openSource, openSpace, spaceName, isProject = () => false, readOnly = () => false }) {
  // `lifetime` advances only on reset/dispose/visibility change; `readVersion` advances on every read or delete.
  let lifetime = 0;
  let readVersion = 0;
  let expanded = false;
  let loading = false;
  let unsupported = false;
  let allMode = false;
  let availableSpaces = [];
  let caretakerMode; // "off" | "care" | "act" | "none" | undefined
  let visibilityKey;
  let data = null;
  let loadError = false;
  const openGroups = new Set();
  const deleting = new Set();
  const deleteErrors = new Set();
  const removedIds = new Set();
  let openMenuId = null;

  const heading = el("h2", "grow");
  const toggleLabel = el("span", "", t("Reports", "Zgłoszenia"));
  const toggle = button(el("span", "row", icon("back"), toggleLabel), () => {
    expanded = !expanded;
    openMenuId = null;
    draw();
    if (expanded && !allMode && !data && !loading) void load(true);
  }, "report-fold");
  toggle.setAttribute("aria-expanded", "false");
  heading.append(toggle);

  const refreshBtn = tool(t("Refresh reports", "Odśwież zgłoszenia"), "refresh", () => load(true));
  refreshBtn.hidden = true;
  const header = el("div", "row report-head", heading, refreshBtn);

  const body = el("div", "report-body");
  body.hidden = true;

  const node = el("section", "space-reports", header, body);

  function closeMenuOnOutside(event) {
    if (!openMenuId) return;
    if (event.target?.closest?.(".report-menu-wrap")) return;
    openMenuId = null;
    draw();
  }
  document.addEventListener("click", closeMenuOnOutside);

  function caretakerNoteText() {
    if (caretakerMode === "off") {
      return t(
        "The caretaker is off. Ongoing conversations can still record observations. The caretaker won’t start work on them automatically.",
        "Opiekun jest wyłączony. W trwających rozmowach nadal można zapisywać obserwacje. Opiekun sam nie rozpocznie pracy nad nimi.",
      );
    }
    if (caretakerMode === "none") {
      return t(
        "Ongoing conversations can record observations. This Space has no caretaker to start work on them automatically.",
        "W trwających rozmowach można zapisywać obserwacje. W tym Space nie ma Opiekuna, który sam rozpocznie nad nimi pracę.",
      );
    }
    return "";
  }

  function renderTaskRow(task) {
    const refLabel = isProject() ? `#${task.ref}` : `${task.project}#${task.ref}`;
    const link = button(
      el("span", "report-task-title", el("span", "report-task-ref", refLabel), " ", task.title),
      () => openTask(task),
      "space-link report-task-link",
    );
    const flags = [];
    if (task.paused) flags.push(el("span", "report-flag", t("Paused", "Wstrzymane")));
    if (task.onlyWithPerson) flags.push(el("span", "report-flag", t("Only with me", "Tylko ze mną")));
    return el("div", "report-task", link, flags.length ? el("span", "report-flags", ...flags) : null);
  }

  function renderSourceControl(source) {
    if (source?.kind === "thread" && source.environmentId && source.threadId) {
      return button(t("Open thread", "Otwórz wątek"), () => openSource(source), "accent report-source-btn");
    }
    if (source?.kind === "tet") {
      return button(t("Open Tet conversation", "Otwórz rozmowę z Tetem"), () => openSource(source), "accent report-source-btn");
    }
    return el("span", "muted report-source-missing", t("Source unavailable", "Źródło niedostępne"));
  }

  function renderEntryMenu(entryId) {
    if (readOnly()) return null;
    const isOpen = openMenuId === entryId;
    const isDeleting = deleting.has(entryId);
    const menuBtn = tool(t("Observation options", "Opcje obserwacji"), "more", () => {
      openMenuId = isOpen ? null : entryId;
      draw();
    });
    menuBtn.setAttribute("aria-expanded", String(isOpen));
    menuBtn.disabled = isDeleting;

    const wrap = el("div", "report-menu-wrap", menuBtn);
    if (isOpen) {
      const del = button(
        t("Delete this observation", "Usuń tę obserwację"),
        () => removeEntry(entryId),
        "report-delete-btn",
      );
      del.disabled = isDeleting;
      const hint = el("small", "muted", t(
        "The conversation, task and other observations will be kept.",
        "Rozmowa, zadanie i pozostałe obserwacje zostaną zachowane.",
      ));
      const popover = el("div", "report-menu", del, hint);
      popover.role = "menu";
      wrap.append(popover);
    }
    return wrap;
  }

  function renderDeleteFeedback(entryId) {
    if (deleting.has(entryId)) {
      const status = el("p", "muted report-entry-status", t("Deleting…", "Usuwanie…"));
      status.role = "status";
      return status;
    }
    if (deleteErrors.has(entryId)) {
      const retry = button(t("Try again", "Spróbuj ponownie"), () => removeEntry(entryId), "accent");
      const err = el("p", "report-entry-error",
        el("span", "", t("Couldn’t delete this observation.", "Nie udało się usunąć obserwacji.")),
        " ",
        retry,
      );
      err.role = "alert";
      return err;
    }
    return null;
  }

  function renderSingleGroup(group) {
    const entry = group.entries[0];
    const projectLabel = !isProject() && group.projectId ? spaceName(group.projectId) : "";
    const metaParts = [
      `${t("Independent occurrences", "Niezależne wystąpienia")}: ${group.count}`,
      date(group.lastSeenAt),
    ].filter(Boolean);
    const actions = el("div", "row report-actions", renderSourceControl(entry.source), renderEntryMenu(entry.id));
    const taskBlock = entry.task
      ? renderTaskRow(entry.task)
      : !data?.tasksUnavailable
        ? el("p", "muted report-no-task", t("No visible task", "Bez widocznego zadania"))
        : null;

    return el("article", "report-item",
      el("p", "report-symptom", group.symptom),
      el("p", "report-impact", group.impact),
      group.location ? el("p", "muted report-location", `${t("Location", "Gdzie")}: ${group.location}`) : null,
      projectLabel ? el("p", "muted report-project", projectLabel) : null,
      el("p", "muted report-meta", metaParts.join(" · ")),
      actions,
      taskBlock,
      renderDeleteFeedback(entry.id),
    );
  }

  function renderMultiGroup(group) {
    const isOpen = openGroups.has(group.id);
    const projectLabel = !isProject() && group.projectId ? spaceName(group.projectId) : "";
    const metaLabel = [
      `${t("Independent occurrences", "Niezależne wystąpienia")}: ${group.count}`,
      date(group.lastSeenAt) ? `${t("Last seen", "Ostatnio")} ${date(group.lastSeenAt)}` : "",
    ].filter(Boolean).join(" · ");

    const groupToggle = button(el("span", "row", icon("back"), el("span", "", metaLabel)), () => {
      if (isOpen) openGroups.delete(group.id);
      else openGroups.add(group.id);
      openMenuId = null;
      draw();
    }, "report-group-toggle");
    groupToggle.setAttribute("aria-expanded", String(isOpen));

    let details;
    if (!isOpen) {
      if (group.tasks?.length) {
        details = el("div", "report-group-tasks", ...group.tasks.map(renderTaskRow));
      } else if (!data?.tasksUnavailable) {
        details = el("p", "muted report-no-task", t("No visible task", "Bez widocznego zadania"));
      }
    } else {
      details = el("div", "report-entries", ...group.entries.map(entry => {
        const diffSymptom = entry.symptom && entry.symptom !== group.symptom;
        const diffImpact = entry.impact && entry.impact !== group.impact;
        const diffLocation = entry.location && entry.location !== group.location;
        return el("div", "report-entry",
          el("div", "row report-entry-head",
            el("small", "muted grow", date(entry.updatedAt)),
            renderEntryMenu(entry.id),
          ),
          diffSymptom ? el("p", "report-symptom", entry.symptom) : null,
          diffImpact ? el("p", "report-impact", entry.impact) : null,
          diffLocation ? el("p", "muted report-location", `${t("Location", "Gdzie")}: ${entry.location}`) : null,
          el("div", "row report-actions", renderSourceControl(entry.source)),
          entry.task
            ? renderTaskRow(entry.task)
            : !data?.tasksUnavailable
              ? el("p", "muted report-no-task", t("No visible task", "Bez widocznego zadania"))
              : null,
          renderDeleteFeedback(entry.id),
        );
      }));
    }

    return el("article", "report-item",
      el("p", "report-symptom", group.symptom),
      el("p", "report-impact", group.impact),
      group.location ? el("p", "muted report-location", `${t("Location", "Gdzie")}: ${group.location}`) : null,
      projectLabel ? el("p", "muted report-project", projectLabel) : null,
      groupToggle,
      details,
    );
  }

  function draw() {
    node.hidden = unsupported;
    toggle.setAttribute("aria-expanded", String(expanded));
    refreshBtn.hidden = !expanded || allMode;
    body.hidden = !expanded;
    if (!expanded || unsupported) return;

    if (allMode) {
      const hint = el("p", "muted report-note", t("Choose a Space to see its reports.", "Wybierz Space, żeby zobaczyć zgłoszenia."));
      const list = el("div", "space-list", ...availableSpaces.map(s =>
        button(el("span", "grow", s.name), () => openSpace(s.id, { tab: "", reports: true }), "space-row report-space-row"),
      ));
      body.replaceChildren(hint, list);
      return;
    }

    const parts = [];
    const note = caretakerNoteText();
    if (note) parts.push(el("p", "muted report-note", note));

    if (data?.tasksUnavailable) {
      parts.push(el("p", "muted report-note", t("Couldn’t load linked tasks.", "Nie udało się pobrać powiązanych zadań.")));
    }

    if (loading && !data) {
      const p = el("p", "muted report-note", t("Loading…", "Wczytywanie…"));
      p.role = "status";
      parts.push(p);
    } else if (loadError && !data) {
      const retry = button(t("Try again", "Spróbuj ponownie"), () => load(true), "accent");
      parts.push(el("p", "muted report-note", t("Couldn’t load reports.", "Nie udało się pobrać zgłoszeń."), " ", retry));
    } else if (!data?.groups?.length) {
      parts.push(el("p", "muted report-note", t("No reports yet.", "Nie ma jeszcze zgłoszeń.")));
    } else {
      if (loadError) {
        const retry = button(t("Try again", "Spróbuj ponownie"), () => load(true), "accent");
        parts.push(el("p", "muted report-note", t("Couldn’t load reports.", "Nie udało się pobrać zgłoszeń."), " ", retry));
      }
      parts.push(el("div", "space-list report-list", ...data.groups.map(group =>
        group.entries.length === 1 ? renderSingleGroup(group) : renderMultiGroup(group),
      )));
    }

    body.replaceChildren(...parts);
  }

  function filterRemoved(snapshot) {
    if (!snapshot || !removedIds.size) return snapshot;
    const groups = (snapshot.groups ?? [])
      .map(group => {
        const entries = (group.entries ?? []).filter(entry => !removedIds.has(entry.id));
        if (!entries.length) return null;
        return { ...group, count: entries.length, entries };
      })
      .filter(Boolean);
    return { ...snapshot, groups, totalReports: groups.reduce((sum, g) => sum + g.count, 0) };
  }

  async function load(force = false) {
    if (allMode || unsupported) return;
    if (loading && !force) return;
    const myLife = lifetime;
    const myRead = ++readVersion;
    loading = true;
    loadError = false;
    draw();
    try {
      const next = await request("frictionReports");
      if (myLife !== lifetime || myRead !== readVersion) return;
      data = filterRemoved(next);
      loading = false;
      loadError = false;
      // Drop open group IDs that no longer exist.
      const validIds = new Set((data.groups ?? []).map(g => g.id));
      for (const id of [...openGroups]) if (!validIds.has(id)) openGroups.delete(id);
      draw();
    } catch (error) {
      if (myLife !== lifetime || myRead !== readVersion || error?.name === "AbortError") return;
      loading = false;
      if (isReadUnavailable(error)) {
        unsupported = true;
        data = null;
        openMenuId = null;
        body.replaceChildren();
      } else {
        loadError = true;
      }
      draw();
    }
  }

  async function removeEntry(entryId) {
    if (deleting.has(entryId)) return;
    const myLife = lifetime;
    deleting.add(entryId);
    deleteErrors.delete(entryId);
    openMenuId = null;
    draw();
    try {
      const next = await request("frictionReports", { remove: entryId });
      if (myLife !== lifetime) return;
      deleting.delete(entryId);
      removedIds.add(entryId);
      // Invalidate any read that started before this delete finished, and clear its loading flag.
      readVersion++;
      loading = false;
      data = filterRemoved(next);
      const validIds = new Set((data.groups ?? []).map(g => g.id));
      for (const id of [...openGroups]) if (!validIds.has(id)) openGroups.delete(id);
      flash(t("Observation deleted.", "Usunięto obserwację."));
      if (deleting.size === 0) removedIds.clear();
      draw();
    } catch (error) {
      if (myLife !== lifetime || error?.name === "AbortError") return;
      deleting.delete(entryId);
      if (deleting.size === 0) removedIds.clear();
      if (error?.status === 404) {
        // The observation may already have been deleted on another client; re-read before assuming unsupported.
        await load(true);
        return;
      }
      if (error?.status === 403) {
        // Access lost: clear immediately.
        reset();
        unsupported = true;
        draw();
        return;
      }
      deleteErrors.add(entryId);
      draw();
    }
  }

  function clearData() {
    lifetime++;
    readVersion++;
    loading = false;
    data = null;
    loadError = false;
    openMenuId = null;
    openGroups.clear();
    deleting.clear();
    deleteErrors.clear();
    removedIds.clear();
    body.replaceChildren();
  }

  function reset() {
    clearData();
    expanded = false;
    unsupported = false;
    visibilityKey = undefined;
    draw();
  }

  return {
    node,
    reset,
    expand() {
      if (unsupported) return;
      expanded = true;
      draw();
      if (!allMode && !loading) void load(true);
    },
    refresh() {
      if (expanded && !allMode && !unsupported) void load();
    },
    setContext({ all, spaces, mode, visibility }) {
      const visibilityChanged = visibilityKey !== undefined && visibility !== undefined && visibility !== visibilityKey;
      visibilityKey = visibility;
      allMode = !!all;
      availableSpaces = spaces ?? [];
      caretakerMode = mode;
      if (visibilityChanged) {
        clearData();
        draw();
        if (expanded && !allMode && !unsupported) void load(true);
        return;
      }
      draw();
    },
    dispose() {
      lifetime++;
      readVersion++;
      document.removeEventListener("click", closeMenuOnOutside);
    },
  };
}
