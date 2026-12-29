// SPDX-License-Identifier: MPL-2.0
import { button, dialog, el, field, hostError, notice, report, request, run, t } from "./ui.js";

const CATEGORIES = [
  ["current", () => t("How it works", "Jak to działa")],
  ["ideas", () => t("Ideas & research", "Pomysły i badania")],
  ["plans", () => t("Plans", "Plany")],
  ["history", () => t("History", "Historia")],
];

const fold = text => String(text ?? "").normalize("NFD").toLowerCase().replace(/\p{M}/gu, "").replaceAll("ł", "l");

function matchesQuery(text, query) {
  if (!query) return true;
  return fold(text).includes(query);
}

export function spaceTopics({ space, readOnly = false, initialPlace = {}, openDocument, openFiles }) {
  let data = null;
  let loadError = null;
  let loading = false;
  let generation = 0;

  let decisionsData = null;
  let decisionsError = null;
  let decisionsLoading = false;
  let decisionsGeneration = 0;

  let view = initialPlace.view === "decisions" ? "decisions" : "topics";
  let category = CATEGORIES.some(([key]) => key === initialPlace.category) ? initialPlace.category : "current";
  let projectFilter = typeof initialPlace.projectFilter === "string" ? initialPlace.projectFilter : "";
  let query = typeof initialPlace.query === "string" ? initialPlace.query : "";
  let lastTopicId = initialPlace.topicId ?? null;
  let organizing = false;
  let savedFilter = null;

  const root = el("div", "space-topics stack");

  // Category switcher ("Decisions" is a view, kept out of CATEGORIES so area/topic forms never see it).
  const decisionsBtn = el("button", "", t("Decisions", "Decyzje"));
  decisionsBtn.type = "button";
  decisionsBtn.hidden = true;
  decisionsBtn.onclick = () => {
    if (organizing) toggleOrganize(false);
    view = "decisions";
    render();
    if (!decisionsData && !decisionsLoading) void loadDecisions();
  };
  const catButtons = CATEGORIES.map(([key, label]) => {
    const btn = el("button", "", label());
    btn.type = "button";
    btn.onclick = () => {
      view = "topics";
      category = key;
      render();
    };
    return [key, btn];
  });
  const catBar = el("div", "space-tabs topic-categories", catButtons[0][1], decisionsBtn, ...catButtons.slice(1).map(([, b]) => b));
  catBar.role = "group";
  catBar.ariaLabel = t("Topic categories", "Kategorie tematów");

  // Toolbar: search, project filter, Organize / Done
  const search = field(t("Search topics…", "Szukaj tematów…"));
  search.type = "search";
  search.className = "grow topic-search";
  search.value = query;
  search.oninput = () => {
    query = search.value;
    render();
  };

  const projectSelect = el("select", "topic-project-filter");
  projectSelect.ariaLabel = t("Filter by project", "Filtruj według projektu");
  projectSelect.onchange = () => {
    projectFilter = projectSelect.value;
    render();
  };

  const organizeBtn = button(t("Organize", "Uporządkuj"), () => toggleOrganize(), "secondary topic-organize");
  const toolbar = el("div", "row wrap topic-toolbar", search, projectSelect, organizeBtn);

  const statusLine = el("p", "muted topic-status");
  statusLine.role = "status";
  statusLine.ariaLive = "polite";

  const content = el("div", "stack topic-content");
  root.append(catBar, toolbar, statusLine, content);

  function announce(text) {
    statusLine.textContent = text;
    statusLine.hidden = !text;
  }

  function toggleOrganize(force) {
    const next = force !== undefined ? !!force : !organizing;
    if (next === organizing) return;
    organizing = next;
    if (organizing) {
      savedFilter = { query, projectFilter };
      query = "";
      projectFilter = "";
      search.value = "";
    } else if (savedFilter) {
      query = savedFilter.query;
      projectFilter = savedFilter.projectFilter;
      search.value = query;
      savedFilter = null;
    }
    render();
  }

  function currentPlace(topicId = lastTopicId) {
    const activeFilter = organizing && savedFilter ? savedFilter : { query, projectFilter };
    return {
      view,
      category,
      projectFilter: activeFilter.projectFilter,
      query: activeFilter.query,
      topicId: topicId ?? undefined,
    };
  }

  function drawProjectOptions() {
    const projects = data?.projects ?? [];
    projectSelect.hidden = organizing || !projects.length;
    if (data && projectFilter && projectFilter !== "__space__" && !projects.some(p => p.id === projectFilter)) {
      projectFilter = "";
    }
    const options = [
      ["", t("All projects", "Wszystkie projekty")],
      ["__space__", t("Space only", "Tylko Space")],
      ...projects.map(p => [p.id, p.name]),
    ];
    const encoded = JSON.stringify(options);
    if (projectSelect.dataset.options !== encoded) {
      projectSelect.dataset.options = encoded;
      projectSelect.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
    }
    projectSelect.value = projectFilter;
  }

  function matchesProject(topic, filterValue = projectFilter) {
    if (!filterValue) return true;
    if (filterValue === "__space__") return topic.targetSpaceId === space.id;
    return topic.targetSpaceId === filterValue;
  }

  function filterTopicsFor(cat, filterValue, rawQuery) {
    const folded = fold(rawQuery.trim());
    const areas = (data?.areas ?? []).filter(a => a.category === cat);
    const topicsByArea = new Map();
    for (const topic of data?.topics ?? []) {
      if (topic.category !== cat) continue;
      if (!matchesProject(topic, filterValue)) continue;
      const list = topicsByArea.get(topic.areaId) ?? [];
      list.push(topic);
      topicsByArea.set(topic.areaId, list);
    }
    const visible = [];
    for (const area of areas) {
      const allInArea = topicsByArea.get(area.id) ?? [];
      if (!folded) {
        if (!filterValue || allInArea.length > 0) visible.push({ area, topics: allInArea });
        continue;
      }
      const areaHit = matchesQuery(area.title, folded) || matchesQuery(area.description, folded);
      const matched = areaHit
        ? allInArea
        : allInArea.filter(item =>
            matchesQuery(item.title, folded) ||
            matchesQuery(item.description, folded) ||
            matchesQuery(item.targetProjectName ?? "", folded));
      if (matched.length > 0 || (areaHit && !filterValue)) {
        visible.push({ area, topics: matched });
      }
    }
    return visible;
  }

  async function mutate(params) {
    const result = await request("editSpaceTopics", params);
    data = { ...data, ...result };
    loadError = null;
    render();
    return result;
  }

  async function loadDecisions() {
    const current = ++decisionsGeneration;
    decisionsLoading = true;
    decisionsError = null;
    if (!decisionsData && view === "decisions") render();
    try {
      const result = await request("spaceDecisions", {});
      if (current !== decisionsGeneration || !root.isConnected) return null;
      decisionsData = result;
      decisionsLoading = false;
      render();
      return result;
    } catch (error) {
      if (current !== decisionsGeneration || error.name === "AbortError") return null;
      decisionsLoading = false;
      decisionsError = error;
      render();
      return null;
    }
  }

  async function load(includeDocuments = false) {
    const current = ++generation;
    loading = true;
    loadError = null;
    if (!data) render();
    try {
      const result = await request("spaceTopics", { includeDocuments });
      if (current !== generation || !root.isConnected) return null;
      data = result;
      if (!data?.decisions && view === "decisions") view = "topics";
      loading = false;
      render();
      if (data?.decisions && view === "decisions") void loadDecisions();
      return result;
    } catch (error) {
      if (current !== generation || error.name === "AbortError") return null;
      loading = false;
      loadError = error;
      render();
      return null;
    }
  }

  async function moveArea(area, delta, trigger) {
    const siblings = (data?.areas ?? []).filter(a => a.category === area.category);
    const idx = siblings.findIndex(a => a.id === area.id);
    const nextIdx = idx + delta;
    if (idx < 0 || nextIdx < 0 || nextIdx >= siblings.length) return;
    const ordered = siblings.map(a => a.id);
    ordered.splice(idx, 1);
    ordered.splice(nextIdx, 0, area.id);
    try {
      await mutate({ action: "reorderAreas", category: area.category, areaIds: ordered });
      announce(t(
        `Moved “${area.title}” to position ${nextIdx + 1} of ${ordered.length}.`,
        `Przesunięto „${area.title}” na pozycję ${nextIdx + 1} z ${ordered.length}.`,
      ));
      const selector = `[data-area-move="${area.id}:${delta > 0 ? "down" : "up"}"]`;
      (content.querySelector(selector) ?? content.querySelector(`[data-area-id="${area.id}"] button`))?.focus({ preventScroll: true });
    } catch (error) {
      report(error);
      trigger?.focus({ preventScroll: true });
    }
  }

  async function moveTopic(topic, delta, trigger) {
    const siblings = (data?.topics ?? []).filter(item => item.areaId === topic.areaId);
    const idx = siblings.findIndex(item => item.id === topic.id);
    const nextIdx = idx + delta;
    if (idx < 0 || nextIdx < 0 || nextIdx >= siblings.length) return;
    const ordered = siblings.map(item => item.id);
    ordered.splice(idx, 1);
    ordered.splice(nextIdx, 0, topic.id);
    try {
      await mutate({ action: "reorderTopics", areaId: topic.areaId, topicIds: ordered });
      announce(t(
        `Moved “${topic.title}” to position ${nextIdx + 1} of ${ordered.length}.`,
        `Przesunięto „${topic.title}” na pozycję ${nextIdx + 1} z ${ordered.length}.`,
      ));
      const selector = `[data-topic-move="${topic.id}:${delta > 0 ? "down" : "up"}"]`;
      (content.querySelector(selector) ?? content.querySelector(`[data-topic-id="${topic.id}"] button`))?.focus({ preventScroll: true });
    } catch (error) {
      report(error);
      trigger?.focus({ preventScroll: true });
    }
  }

  async function removeTopic(topic) {
    const siblings = (data?.topics ?? []).filter(item => item.areaId === topic.areaId);
    const idx = siblings.findIndex(item => item.id === topic.id);
    const nextSibling = siblings[idx + 1] ?? siblings[idx - 1];
    const result = await mutate({ action: "deleteTopic", id: topic.id });
    const removed = result?.removed;
    if (nextSibling) {
      content.querySelector(`[data-topic-id="${nextSibling.id}"] button`)?.focus({ preventScroll: true });
    }
    const undo = removed && button(t("Undo", "Cofnij"), async () => {
      await mutate({ action: "restoreTopic", topic: removed });
      notice();
    }, "accent");
    notice(t("Removed from the index. The document is still in Files.", "Usunięto ze spisu. Dokument pozostał w Plikach."), undo);
  }

  function openAreaDialog(existing, trigger) {
    const titleInput = field(t("Area name", "Nazwa obszaru"), false, existing?.title ?? "");
    const descInput = field(t("Description (optional)", "Opis (opcjonalnie)"), false, existing?.description ?? "");
    const catSelect = el("select", "", ...CATEGORIES.map(([key, label]) => new Option(label(), key)));
    catSelect.value = existing?.category ?? category;
    const err = el("p", "warning");
    err.hidden = true;
    const cancel = button(t("Cancel", "Anuluj"), () => box.close(), "secondary");
    const save = button(t("Save", "Zapisz"), () => {}, "primary");
    save.type = "submit";
    const removeAreaBtn = existing && button(t("Remove from index", "Usuń ze spisu"), () => run(removeAreaBtn, async () => {
      await mutate({ action: "deleteArea", id: existing.id });
      box.close();
      render();
    }), "danger");
    const form = el("form", "stack topic-form",
      el("label", "stack", el("span", "", t("Area name", "Nazwa obszaru")), titleInput),
      el("label", "stack", el("span", "", t("Description (optional)", "Opis (opcjonalnie)")), descInput),
      el("label", "stack", el("span", "", t("Category", "Kategoria")), catSelect),
      err,
      el("div", "row end", removeAreaBtn, cancel, save),
    );
    const box = dialog(existing ? t("Edit area", "Edytuj obszar") : t("Add area", "Dodaj obszar"), form);
    form.onsubmit = event => {
      event.preventDefault();
      err.hidden = true;
      void run(save, async () => {
        try {
          await mutate({
            action: "upsertArea",
            id: existing?.id,
            category: catSelect.value,
            title: titleInput.value,
            description: descInput.value,
          });
          category = catSelect.value;
          box.close();
          render();
          trigger?.focus({ preventScroll: true });
        } catch (error) {
          err.textContent = error.message || t("Couldn’t save changes.", "Nie udało się zapisać zmian.");
          err.hidden = false;
        }
      });
    };
    titleInput.focus();
  }

  function openTopicEditDialog(topic, trigger, mode = "edit") {
    const titleInput = field(t("Topic name", "Nazwa tematu"), false, topic.title);
    const descInput = field(t("Description (optional)", "Opis (opcjonalnie)"), false, topic.description ?? "");
    const catSelect = el("select", "", ...CATEGORIES.map(([key, label]) => new Option(label(), key)));
    catSelect.value = topic.category;
    const areaSelect = el("select");
    function syncAreas() {
      const areas = (data?.areas ?? []).filter(a => a.category === catSelect.value);
      areaSelect.replaceChildren(...areas.map(a => new Option(a.title, a.id)));
      if (areas.some(a => a.id === topic.areaId)) areaSelect.value = topic.areaId;
    }
    catSelect.onchange = syncAreas;
    syncAreas();
    const err = el("p", "warning");
    err.hidden = true;
    const cancel = button(t("Cancel", "Anuluj"), () => box.close(), "secondary");
    const save = button(t("Save", "Zapisz"), () => {}, "primary");
    save.type = "submit";
    const fields = mode === "move"
      ? [
          el("label", "stack", el("span", "", t("Category", "Kategoria")), catSelect),
          el("label", "stack", el("span", "", t("Area", "Obszar")), areaSelect),
        ]
      : [
          el("label", "stack", el("span", "", t("Topic name", "Nazwa tematu")), titleInput),
          el("label", "stack", el("span", "", t("Description (optional)", "Opis (opcjonalnie)")), descInput),
          el("label", "stack", el("span", "", t("Category", "Kategoria")), catSelect),
          el("label", "stack", el("span", "", t("Area", "Obszar")), areaSelect),
        ];
    const form = el("form", "stack topic-form", ...fields, err, el("div", "row end", cancel, save));
    const box = dialog(mode === "move" ? t("Move", "Przenieś") : t("Edit", "Edytuj"), form);
    form.onsubmit = event => {
      event.preventDefault();
      err.hidden = true;
      if (!areaSelect.value) {
        err.textContent = t("Add an area in this category first.", "Najpierw dodaj obszar w tej kategorii.");
        err.hidden = false;
        return;
      }
      void run(save, async () => {
        try {
          await mutate({
            action: "upsertTopic",
            id: topic.id,
            areaId: areaSelect.value,
            title: mode === "move" ? topic.title : titleInput.value,
            description: mode === "move" ? topic.description : descInput.value,
            targetSpaceId: topic.targetSpaceId,
            targetPath: topic.targetPath,
            targetItemId: topic.targetItemId,
          });
          category = catSelect.value;
          box.close();
          render();
          trigger?.focus({ preventScroll: true });
        } catch (error) {
          err.textContent = error.message || t("Couldn’t save changes.", "Nie udało się zapisać zmian.");
          err.hidden = false;
        }
      });
    };
    (mode === "move" ? areaSelect : titleInput).focus();
  }

  async function openAssignDialog({ presetAreaId, trigger } = {}) {
    let docs = data?.documents;
    if (!docs) {
      try {
        const res = await request("spaceTopics", { includeDocuments: true });
        if (res) {
          data = res;
          docs = res.documents ?? [];
        }
      } catch (error) {
        report(error);
        return;
      }
    }
    docs = docs ?? [];
    const nameCounts = new Map();
    for (const d of docs) nameCounts.set(d.name, (nameCounts.get(d.name) ?? 0) + 1);

    let chosen = docs[0] ?? null;
    const docSearch = field(t("Search documents…", "Szukaj dokumentów…"));
    docSearch.type = "search";
    const docList = el("div", "topic-doc-picker stack");
    const titleInput = field(t("Topic name", "Nazwa tematu"), false, chosen ? chosen.name.replace(/\.[^.]+$/, "") : "");
    let titleTouched = false;
    titleInput.oninput = () => { titleTouched = true; };
    const descInput = field(t("Description (optional)", "Opis (opcjonalnie)"), false, "");
    const catSelect = el("select", "", ...CATEGORIES.map(([key, label]) => new Option(label(), key)));
    const presetArea = presetAreaId ? (data?.areas ?? []).find(a => a.id === presetAreaId) : null;
    catSelect.value = presetArea?.category ?? category;

    const areaSelect = el("select");
    const newAreaInput = field(t("New area name", "Nazwa nowego obszaru"), false, "");
    const newAreaWrap = el("label", "stack", el("span", "", t("Area name", "Nazwa obszaru")), newAreaInput);

    function syncAreas() {
      const areas = (data?.areas ?? []).filter(a => a.category === catSelect.value);
      areaSelect.replaceChildren(
        ...areas.map(a => new Option(a.title, a.id)),
        new Option("+ " + t("Add area", "Dodaj obszar"), "__new__"),
      );
      if (presetAreaId && areas.some(a => a.id === presetAreaId)) areaSelect.value = presetAreaId;
      else if (areas.length) areaSelect.value = areas[0].id;
      else areaSelect.value = "__new__";
      newAreaWrap.hidden = areaSelect.value !== "__new__";
    }
    catSelect.onchange = syncAreas;
    areaSelect.onchange = () => { newAreaWrap.hidden = areaSelect.value !== "__new__"; };
    syncAreas();

    function drawDocs() {
      const q = fold(docSearch.value.trim());
      const filtered = q
        ? docs.filter(d => matchesQuery(d.name, q) || matchesQuery(d.path, q) || matchesQuery(d.projectName ?? space.name, q))
        : docs;
      if (!filtered.length) {
        docList.replaceChildren(el("p", "muted", t("No documents found.", "Nie znaleziono dokumentów.")));
        return;
      }
      const groups = new Map();
      for (const d of filtered) {
        const groupLabel = d.projectName || space.name;
        const arr = groups.get(groupLabel) ?? [];
        arr.push(d);
        groups.set(groupLabel, arr);
      }
      const nodes = [];
      for (const [groupLabel, items] of groups) {
        nodes.push(el("small", "topic-doc-group", groupLabel));
        for (const d of items) {
          const dup = (nameCounts.get(d.name) ?? 0) > 1;
          const selected = chosen && chosen.spaceId === d.spaceId && chosen.path === d.path;
          const row = button(
            el("span", "grow truncate", dup ? d.path : d.name),
            () => {
              chosen = d;
              if (!titleTouched) titleInput.value = d.name.replace(/\.[^.]+$/, "");
              drawDocs();
            },
            "space-row topic-doc-option",
          );
          row.ariaPressed = String(!!selected);
          nodes.push(row);
        }
      }
      docList.replaceChildren(...nodes);
    }
    docSearch.oninput = drawDocs;
    drawDocs();

    const err = el("p", "warning");
    err.hidden = true;
    const cancel = button(t("Cancel", "Anuluj"), () => box.close(), "secondary");
    const save = button(t("Save", "Zapisz"), () => {}, "primary");
    save.type = "submit";
    const form = el("form", "stack topic-form",
      el("div", "stack", el("span", "", t("Choose document", "Wybierz dokument")), docSearch, docList),
      el("label", "stack", el("span", "", t("Topic name", "Nazwa tematu")), titleInput),
      el("label", "stack", el("span", "", t("Description (optional)", "Opis (opcjonalnie)")), descInput),
      el("label", "stack", el("span", "", t("Category", "Kategoria")), catSelect),
      el("label", "stack", el("span", "", t("Area", "Obszar")), areaSelect),
      newAreaWrap,
      err,
      el("div", "row end", cancel, save),
    );
    const box = dialog(t("Assign document", "Przypisz dokument"), form);
    form.onsubmit = event => {
      event.preventDefault();
      err.hidden = true;
      if (!chosen) {
        err.textContent = t("Choose a document first.", "Najpierw wybierz dokument.");
        err.hidden = false;
        return;
      }
      void run(save, async () => {
        try {
          let targetAreaId = areaSelect.value;
          if (targetAreaId === "__new__") {
            const created = await mutate({
              action: "upsertArea",
              category: catSelect.value,
              title: newAreaInput.value,
            });
            targetAreaId = created.areaId;
          }
          await mutate({
            action: "upsertTopic",
            areaId: targetAreaId,
            title: titleInput.value,
            description: descInput.value,
            targetSpaceId: chosen.spaceId,
            targetPath: chosen.path,
            targetItemId: chosen.itemId,
          });
          category = catSelect.value;
          box.close();
          render();
          trigger?.focus({ preventScroll: true });
        } catch (error) {
          err.textContent = error.message || t("Couldn’t save changes.", "Nie udało się zapisać zmian.");
          err.hidden = false;
        }
      });
    };
    docSearch.focus();
  }

  function renderDecisions() {
    if (decisionsLoading && !decisionsData) {
      content.replaceChildren(el("p", "muted", t("Loading…", "Wczytywanie…")));
      return;
    }
    if (decisionsError && !decisionsData) {
      content.replaceChildren(
        el("div", "stack topic-empty",
          el("p", "warning", t("Couldn’t read some decisions. Try again.", "Nie udało się wczytać części decyzji. Spróbuj ponownie.")),
          el("div", "row wrap", button(t("Try again", "Spróbuj ponownie"), () => loadDecisions(), "secondary")),
        ),
      );
      return;
    }

    const folded = fold(query.trim());
    const scopes = decisionsData?.scopes ?? [];
    const allDecisions = decisionsData?.decisions ?? [];
    const scopeMatchesFilter = s => {
      if (!projectFilter) return true;
      if (projectFilter === "__space__") return s.kind === "space";
      return s.spaceId === projectFilter;
    };
    const visibleScopes = [
      ...scopes.filter(s => s.kind === "space" && scopeMatchesFilter(s)),
      ...scopes.filter(s => s.kind === "project" && scopeMatchesFilter(s)),
    ];
    const filtered = allDecisions.filter(d => {
      if (projectFilter === "__space__" && d.spaceId !== space.id) return false;
      if (projectFilter && projectFilter !== "__space__" && d.spaceId !== projectFilter) return false;
      if (!folded) return true;
      return matchesQuery(d.title, folded) || matchesQuery(d.text, folded) || matchesQuery(d.excerpt, folded);
    });

    const nodes = [];
    if (decisionsData?.partial) {
      nodes.push(el("div", "row wrap",
        el("small", "muted", t("Couldn’t read some decisions. Try again.", "Nie udało się wczytać części decyzji. Spróbuj ponownie.")),
        button(t("Try again", "Spróbuj ponownie"), () => loadDecisions(), "accent"),
      ));
    }

    const byScope = new Map();
    for (const d of filtered) {
      const list = byScope.get(d.spaceId) ?? [];
      list.push(d);
      byScope.set(d.spaceId, list);
    }

    for (const scope of visibleScopes) {
      const items = byScope.get(scope.spaceId) ?? [];
      if (!items.length && !scope.unparsed) continue;
      const heading = el("h3", "topic-area-title", scope.kind === "space" ? t("Whole Space", "Cały Space") : scope.name);
      const list = el("div", "space-list topic-list");
      for (const d of items) {
        const key = `decision:${d.spaceId}:${d.slug}`;
        const openRow = button(
          el("span", "grow stack topic-row-body",
            el("span", "topic-row-title", d.title),
            d.excerpt && el("small", "muted topic-row-desc decision-row-excerpt", d.excerpt),
          ),
          () => {
            lastTopicId = key;
            return openDocument({ targetSpaceId: d.spaceId, targetPath: "decisions.md", anchor: d.slug, id: key }, currentPlace(key));
          },
          "space-row topic-row-btn",
        );
        openRow.append(el("span", "topic-chevron", "›"));
        const row = el("div", "row topic-item", openRow);
        row.dataset.topicId = key;
        list.append(row);
      }
      if (scope.unparsed && !items.length) {
        list.append(el("div", "stack topic-empty",
          el("p", "muted", t("This file isn’t split into separate decisions.", "Ten plik nie jest podzielony na osobne decyzje.")),
          el("div", "row wrap", button(t("Open decisions.md", "Otwórz decisions.md"), () => openDocument(
            { targetSpaceId: scope.spaceId, targetPath: "decisions.md", id: `decision-file:${scope.spaceId}` },
            currentPlace(),
          ), "secondary")),
        ));
      }
      nodes.push(el("section", "topic-area", el("div", "row topic-area-head", heading), list));
    }

    if (!nodes.length || (nodes.length === 1 && decisionsData?.partial)) {
      const hasFilters = !!query.trim() || !!projectFilter;
      const actions = hasFilters ? [button(t("Clear filters", "Wyczyść filtry"), () => {
        query = "";
        projectFilter = "";
        search.value = "";
        render();
        search.focus();
      }, "primary")] : [];
      nodes.push(el("div", "stack topic-empty",
        el("p", "muted", hasFilters
          ? t("No matching decisions.", "Brak pasujących decyzji.")
          : t("No decisions yet.", "Nie ma jeszcze decyzji.")),
        actions.length > 0 && el("div", "row wrap", ...actions),
      ));
    }

    content.replaceChildren(...nodes);
  }

  function render() {
    const isDecisions = view === "decisions" && !!data?.decisions;
    decisionsBtn.hidden = !data?.decisions;
    decisionsBtn.ariaPressed = String(isDecisions);
    for (const [key, btn] of catButtons) btn.ariaPressed = String(!isDecisions && key === category);
    organizeBtn.hidden = isDecisions || readOnly || !data;
    organizeBtn.textContent = organizing ? t("Done", "Gotowe") : t("Organize", "Uporządkuj");
    organizeBtn.classList.toggle("primary", organizing);
    organizeBtn.classList.toggle("secondary", !organizing);
    search.hidden = organizing;
    search.placeholder = search.ariaLabel = isDecisions
      ? t("Search decisions…", "Szukaj decyzji…")
      : t("Search topics…", "Szukaj tematów…");
    drawProjectOptions();

    if (isDecisions) {
      renderDecisions();
      return;
    }

    if (loading && !data) {
      content.replaceChildren(el("p", "muted", t("Loading…", "Wczytywanie…")));
      return;
    }
    if (loadError && !data) {
      const msg = loadError.status === 403
        ? t("Update Nostreka AI on the computer with Tet to see the topic index here.",
            "Zaktualizuj Nostreka AI na komputerze z Tetem, żeby zobaczyć tu spis tematów.")
        : t("Couldn’t load topics.", "Nie udało się wczytać tematów.");
      content.replaceChildren(
        el("div", "stack topic-empty",
          el("p", "warning", msg),
          loadError.status !== 403 && hostError(loadError.message) && el("small", "muted", hostError(loadError.message)),
          el("div", "row wrap",
            button(t("Try again", "Spróbuj ponownie"), () => load(), "secondary"),
            button(t("Open files", "Otwórz pliki"), () => openFiles(), "accent"),
          ),
        ),
      );
      return;
    }

    const activeQuery = organizing ? "" : query;
    const activeProject = organizing ? "" : projectFilter;
    const totalTopics = data?.topics?.length ?? 0;
    const totalAreas = data?.areas?.length ?? 0;
    const sections = filterTopicsFor(category, activeProject, activeQuery);
    const hasFilters = !organizing && (!!activeQuery.trim() || !!activeProject);

    if (!organizing && !totalTopics && !totalAreas) {
      content.replaceChildren(
        el("div", "stack topic-empty",
          el("p", "", el("strong", "", t("No topics yet.", "Nie ma jeszcze tematów."))),
          el("p", "muted", t("Add an existing document to start the topic index.", "Przypisz istniejący dokument, żeby utworzyć spis tematów.")),
          el("div", "row wrap",
            !readOnly && button(t("Assign document", "Przypisz dokument"), function () { return openAssignDialog({ trigger: this }); }, "primary"),
            button(t("Open files", "Otwórz pliki"), () => openFiles(), "secondary"),
          ),
        ),
      );
      return;
    }

    if (!sections.length) {
      const actions = [];
      if (hasFilters) {
        actions.push(button(t("Clear filters", "Wyczyść filtry"), () => {
          query = "";
          projectFilter = "";
          search.value = "";
          render();
          search.focus();
        }, "primary"));
        if (activeQuery.trim() && category !== "history" && filterTopicsFor("history", activeProject, activeQuery).length > 0) {
          actions.push(button(t("Search history", "Szukaj w historii"), () => {
            category = "history";
            render();
          }, "secondary"));
        }
        if (activeProject && filterTopicsFor(category, "", activeQuery).length > 0) {
          actions.push(button(t("Show all projects", "Pokaż wszystkie projekty"), () => {
            projectFilter = "";
            render();
          }, "secondary"));
        }
      }
      if (!readOnly) {
        actions.push(button(t("Assign document", "Przypisz dokument"), function () { return openAssignDialog({ trigger: this }); }, hasFilters ? "secondary" : "primary"));
      }
      actions.push(button(t("Open files", "Otwórz pliki"), () => openFiles(), "accent"));
      content.replaceChildren(
        el("div", "stack topic-empty",
          el("p", "muted", hasFilters
            ? t("No matching topics.", "Nie znaleziono pasujących tematów.")
            : t("No topics in this category yet.", "W tej kategorii nie ma jeszcze tematów.")),
          el("div", "row wrap", ...actions),
        ),
      );
      if (organizing && !readOnly) {
        content.append(button(t("Add area", "Dodaj obszar"), function () { return openAreaDialog(null, this); }, "secondary topic-add-area"));
      }
      return;
    }

    const nodes = [];
    const categoryAreas = (data?.areas ?? []).filter(a => a.category === category);
    sections.forEach(({ area, topics: areaTopics }) => {
      const areaIdx = categoryAreas.findIndex(a => a.id === area.id);
      const heading = el("h3", "topic-area-title", area.title);
      const areaHead = el("div", "row topic-area-head", heading);
      if (organizing && !readOnly) {
        const up = button("↑", function () { return moveArea(area, -1, this); }, "secondary topic-step");
        up.ariaLabel = t(`Move ${area.title} up`, `Przesuń ${area.title} w górę`);
        up.dataset.areaMove = area.id + ":up";
        up.disabled = areaIdx <= 0;
        const down = button("↓", function () { return moveArea(area, 1, this); }, "secondary topic-step");
        down.ariaLabel = t(`Move ${area.title} down`, `Przesuń ${area.title} w dół`);
        down.dataset.areaMove = area.id + ":down";
        down.disabled = areaIdx < 0 || areaIdx >= categoryAreas.length - 1;
        const editBtn = button(t("Edit", "Edytuj"), function () { return openAreaDialog(area, this); }, "secondary topic-action");
        const assignBtn = button(t("Assign document", "Przypisz dokument"), function () { return openAssignDialog({ presetAreaId: area.id, trigger: this }); }, "secondary topic-action");
        areaHead.append(el("div", "row topic-controls", up, down, editBtn, assignBtn));
      }
      const list = el("div", "space-list topic-list");
      areaTopics.forEach((topic, tIdx) => {
        const sourceLabel = !activeProject && (data?.projects?.length ?? 0) > 0
          ? (topic.targetProjectName || "Space")
          : "";
        const openRow = button(
          el("span", "grow stack topic-row-body",
            el("span", "topic-row-title", topic.title),
            topic.description && el("small", "muted topic-row-desc", topic.description),
            !topic.available && el("small", "warning", t("Document unavailable.", "Dokument niedostępny.")),
          ),
          () => {
            lastTopicId = topic.id;
            return openDocument(topic, currentPlace(topic.id));
          },
          "space-row topic-row-btn",
        );
        if (sourceLabel) openRow.append(el("small", "truncate topic-source", sourceLabel));
        openRow.append(el("span", "topic-chevron", "›"));

        const row = el("div", "row topic-item", openRow);
        row.dataset.topicId = topic.id;
        if (organizing && !readOnly) {
          const up = button("↑", function () { return moveTopic(topic, -1, this); }, "secondary topic-step");
          up.ariaLabel = t(`Move ${topic.title} up`, `Przesuń ${topic.title} w górę`);
          up.dataset.topicMove = topic.id + ":up";
          up.disabled = tIdx <= 0;
          const down = button("↓", function () { return moveTopic(topic, 1, this); }, "secondary topic-step");
          down.ariaLabel = t(`Move ${topic.title} down`, `Przesuń ${topic.title} w dół`);
          down.dataset.topicMove = topic.id + ":down";
          down.disabled = tIdx >= areaTopics.length - 1;
          const editBtn = button(t("Edit", "Edytuj"), function () { return openTopicEditDialog(topic, this, "edit"); }, "secondary topic-action");
          const moveBtn = button(t("Move", "Przenieś"), function () { return openTopicEditDialog(topic, this, "move"); }, "secondary topic-action");
          const delBtn = button(t("Remove from index", "Usuń ze spisu"), () => removeTopic(topic), "danger topic-action");
          row.append(el("div", "row topic-controls", up, down, editBtn, moveBtn, delBtn));
        }
        list.append(row);
      });
      const sec = el("section", "topic-area", areaHead, area.description && el("p", "muted topic-area-desc", area.description), list);
      sec.dataset.areaId = area.id;
      nodes.push(sec);
    });

    if (organizing && !readOnly) {
      nodes.push(el("div", "row wrap topic-footer-actions",
        button(t("Add area", "Dodaj obszar"), function () { return openAreaDialog(null, this); }, "secondary"),
        button(t("Assign document", "Przypisz dokument"), function () { return openAssignDialog({ trigger: this }); }, "secondary"),
      ));
    }
    content.replaceChildren(...nodes);
  }

  return {
    node: root,
    load,
    apply(next = {}) {
      if (next.view === "decisions") view = "decisions";
      else if (next.view === "topics") view = "topics";
      if (next.category && CATEGORIES.some(([key]) => key === next.category)) category = next.category;
      if (typeof next.projectFilter === "string") projectFilter = next.projectFilter;
      if (typeof next.query === "string") {
        query = next.query;
        search.value = query;
      }
      if (next.topicId !== undefined) lastTopicId = next.topicId;
      render();
      if (view === "decisions" && data?.decisions && !decisionsData && !decisionsLoading) void loadDecisions();
    },
    place: () => currentPlace(),
    focusTopic(topicId) {
      if (!topicId) return false;
      const target = content.querySelector(`[data-topic-id="${CSS.escape(topicId)}"] button`);
      if (target) {
        target.focus({ preventScroll: true });
        target.scrollIntoView?.({ block: "nearest" });
        return true;
      }
      const fallback = content.querySelector(".topic-row-btn, .topic-area-title");
      if (fallback) {
        fallback.focus?.({ preventScroll: true });
        return true;
      }
      return false;
    },
    isOrganizing: () => organizing,
    exitOrganize: () => toggleOrganize(false),
  };
}
