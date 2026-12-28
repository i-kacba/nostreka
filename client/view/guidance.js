// SPDX-License-Identifier: MPL-2.0
import { button, date, dialog, el, field, icon, report, request, t, tool } from "./ui.js";
import { activeEntries, previewEntries, repositoryAddress, sameEntry, shareableWith } from "./guidance-data.js";
import { gitSources, repository } from "./guidance-git.js";
import { cachedLabel, changedLabel, guidanceTitle, pendingLabel } from "./guidance-session.js";

const skill = t("Skill", "Umiejętność");
const instruction = t("Rule", "Zasada");
const remove = t("Remove", "Usuń");
const cancel = t("Cancel", "Anuluj");
const edit = t("Edit", "Edytuj");
const applies = () => el("small", "", t("Changes apply from your next message. Work already in progress won’t change.",
  "Zmiany obowiązują od następnej wiadomości. Trwająca praca się nie zmieni."));

const builtIn = t("Built-in", "wbudowane");
const managedLabel = t("Managed", "Zarządzane");
const managedSourceTitle = t("Managed source", "Źródło zarządzane");
const readOnly = t("Read only", "Tylko do odczytu");

const MANAGED_ERRORS = {
  missing_root: t("The source folder is missing.", "Brakuje folderu źródła."),
  invalid_root: t("The delivered package is incomplete.", "Dostarczona paczka jest niekompletna."),
  incomplete_tree: t("The delivered package is incomplete.", "Dostarczona paczka jest niekompletna."),
  unsafe_owner: t("The source files have unsafe ownership or permissions.", "Pliki źródła mają niebezpiecznego właściciela lub uprawnienia."),
  unsafe_permissions: t("The source files have unsafe ownership or permissions.", "Pliki źródła mają niebezpiecznego właściciela lub uprawnienia."),
  invalid_entry: t("The package contains an invalid entry.", "Paczka zawiera nieprawidłowy wpis."),
  duplicate_key: t("The package contains the same entry twice.", "Paczka zawiera dwa razy ten sam wpis."),
  unsafe_file_type: t("The package contains a file type that isn’t allowed.", "Paczka zawiera niedozwolony typ pliku."),
  limit_exceeded: t("The package is too large.", "Paczka jest za duża."),
  budget_exceeded: t("Together with your other entries, this version is too long. Shorten or disable some of them.",
    "Razem z pozostałymi wpisami ta wersja jest za długa. Skróć lub wyłącz niektóre z nich."),
  concurrent_swap: t("The source changed during the check.", "Źródło zmieniło się w trakcie sprawdzania."),
  io_error: t("Couldn’t read the source.", "Nie udało się odczytać źródła."),
};

function managedStateText(m) {
  if (m.state === "accepted") return t("Up to date", "Aktualne");
  if (m.state === "withdrawn") return t("The supplier withdrew all entries.", "Dostawca wycofał wszystkie wpisy.");
  if (m.state === "rejected") {
    if (!m.entryCount) return t("Couldn’t load the source. No managed entries apply.", "Nie udało się wczytać źródła. Żadne zarządzane wpisy nie obowiązują.");
    return m.enabled
      ? t("Couldn’t update. The last good version still applies.", "Nie udało się zaktualizować. Nadal obowiązuje ostatnia poprawna wersja.")
      : t("Couldn’t update. The source is off.", "Nie udało się zaktualizować. Źródło jest wyłączone.");
  }
  return t("The source is disconnected. Its last version is kept.", "Źródło jest odłączone. Zachowano jego ostatnią wersję.");
}

function shortDigest(digest) {
  if (typeof digest !== "string") return "";
  return digest.replace(/^sha256:/, "").slice(0, 8);
}

const recipients = t("Recipients", "Odbiorcy");
const audiences = {
  tet: t("Tet", "Tet"),
  work: t("Work agents", "Agenci roboczy"),
  all: t("Tet and work agents", "Tet i agenci roboczy"),
};
const modes = { always: t("Standing rule", "Stała zasada"), skill: t("On-demand skill", "Umiejętność na żądanie") };

function audience(roles) {
  if (typeof roles === "string") return roles;
  return roles.tet && roles.work ? "all" : roles.tet ? "tet" : "work";
}

function roleLabel(roles, compact = false) {
  if (!roles) return;
  if (compact || typeof roles === "string") return audiences[audience(roles)];
  return ["tet", "work"].filter(role => roles[role]).map(role =>
    audiences[role] + " — " + modes[roles[role]]).join(" · ");
}

function rolePicker(fields, kind, initial) {
  function select(options, value) {
    return el("select", "", ...Object.entries(options).map(([key, label]) =>
      Object.assign(el("option", "", label), { value: key, selected: key === value })));
  }
  const scope = select(audiences, audience(initial));
  const defaultMode = kind === "skill" ? "skill" : "always";
  const advanced = details(t("Delivery by recipient", "Sposób użycia dla każdego odbiorcy"));
  const controls = ["tet", "work"].map(role => {
    const mode = select(modes, initial[role] || defaultMode);
    const label = el("label", "stack", audiences[role], mode);
    advanced.append(label);
    return { role, mode, label };
  });
  function update() {
    for (const { role, label } of controls) label.hidden = scope.value !== "all" && scope.value !== role;
  }
  scope.onchange = update;
  update();
  advanced.open = typeof initial === "object";
  fields.append(el("label", "stack", recipients, scope), advanced);
  return () => {
    const enabled = controls.filter(({ label }) => !label.hidden);
    if (scope.value === audience(initial) && enabled.every(({ role, mode }) =>
      mode.value === (initial[role] || defaultMode))) return initial;
    if (enabled.every(({ mode }) => mode.value === defaultMode)) return scope.value;
    return Object.fromEntries(enabled.map(({ role, mode }) => [role, mode.value]));
  };
}

function sourceLabel(row, settings, detail = false) {
  if (row.sourceKind === "bundled") {
    return row.managedDisabled
      ? t("Built-in · managed version disabled", "Wbudowane · wersja zarządzana wyłączona")
      : builtIn;
  }
  if (row.sourceKind === "managed") {
    return detail ? t("Managed · read-only", "Zarządzane · tylko do odczytu") : managedLabel;
  }
  if (row.sourceKind === "repo") return settings ? t("repo · read-only", "repo · tylko do odczytu") : readOnly;
  if (row.managedDetached) return t("Personal version · detached", "Własna wersja · odłączona od źródła");
  if (row.hidesNewerManaged) return t("Personal version · newer managed version", "Własna wersja · jest nowsza zarządzana");
  if (row.overridesBundled || row.overridesManaged || row.overridesRepo) return t("Personal version", "Własna wersja");
}

function removal(row, settings) {
  const layer = row.underneathSourceKind ?? (row.overridesRepo ? "repo" : row.overridesManaged ? "managed" : row.overridesBundled && "bundled");
  if (layer === "repo") return settings ? {
    action: t("Restore repository version", "Przywróć wersję z repo"),
    question: t("Remove your version and restore the repository version?",
      "Usunąć własną wersję i przywrócić wersję z repozytorium?"),
    status: t("Repository version restored.", "Przywrócono wersję z repozytorium."),
  } : {
    action: t("Restore read-only version", "Przywróć wersję tylko do odczytu"),
    question: t("Remove your version and restore the read-only version?",
      "Usunąć własną wersję i przywrócić wersję tylko do odczytu?"),
    status: t("Read-only version restored.", "Przywrócono wersję tylko do odczytu."),
  };
  if (layer === "managed") return {
    action: t("Restore managed version", "Przywróć wersję zarządzaną"),
    question: t("Remove your version and restore the managed version? It will apply from your next message.",
      "Usunąć własną wersję i przywrócić zarządzaną? Zacznie obowiązywać od następnej wiadomości."),
    status: t("Managed version restored.", "Przywrócono wersję zarządzaną."),
  };
  if (layer === "bundled") return {
    action: t("Restore default", "Przywróć domyślne"),
    question: t("Remove your version and restore the default?", "Usunąć własną wersję i przywrócić domyślną?"),
    status: t("Default restored.", "Przywrócono domyślną wersję."),
  };
  return { action: remove, question: t("Remove this entry?", "Usunąć ten wpis?") };
}

function choice(name, detail, symbol, action, label) {
  const row = button("", action, "choice guidance-entry", symbol);
  row.append(el("span", "grow", el("strong", "", name), label && el("span", "guidance-label", label),
    el("small", "", detail)), icon("down"));
  return row;
}

function details(label, ...children) {
  return el("details", "guidance-preview", el("summary", "", label), ...children);
}

function entryText(row, label, showRoles = false) {
  const block = el("section", "guidance-text", label && el("small", "", label),
    showRoles && row.forRoles && el("small", "", roleLabel(row.forRoles)),
    row.purpose && el("p", "passage", row.purpose), el("p", "passage", row.instructions));
  for (const [path, text] of Object.entries(row.files ?? {}))
    block.append(details(path, el("p", "passage", text)));
  return block;
}

export function changeText({ before, after, action, status }, proposed = false) {
  const parts = [];
  if (status === "disabled" || status === "enabled" || action === "disable" || action === "enable") {
    const disable = action === "disable" || status === "disabled";
    if (proposed) return entryText(before ?? {}, disable ? t("Disable", "Wyłącz") : t("Enable", "Włącz"));
    return el("small", "", disable ? t("Enabled → Disabled", "Włączono → Wyłączono") :
      t("Disabled → Enabled", "Wyłączono → Włączono"));
  }
  const previous = roleLabel(before?.forRoles);
  const next = roleLabel(after?.forRoles ?? (proposed && after && (before ? before.forRoles : "all")));
  const scope = previous && next && previous !== next ? previous + " → " + next : next ?? (!after && previous);
  if (before) parts.push(entryText(before, t("Before", "Przed zmianą")));
  if (after) parts.push(entryText(after, proposed ? t("Proposed", "Propozycja") : t("Saved", "Zapisano")));
  if (action === "remove") parts.push(el("p", "", proposed ? remove : t("Removed", "Usunięto")));
  const body = !proposed && parts.some(p => p.textContent.length > 240 || p.querySelector("details")) ?
    details(t("Show changes", "Pokaż zmiany"), ...parts) : parts;
  return scope ? [el("p", "", el("strong", "", recipients), " · ", scope), ...[body].flat()] : body;
}

function explanation(why, settings) {
  const repo = why.sourceKind === "repo";
  const isManaged = why.sourceKind === "managed";
  const source = repo ? settings ? t("Git repo", "Repozytorium Git") : readOnly :
    isManaged ? managedSourceTitle :
    why.sourceKind === "bundled" ? builtIn : t("Personal", "Własne");
  const role = why.role === "tet" ? "Tet" : t("Work agent", "Agent roboczy");
  const mode = modes[why.deliveryMode];
  const body = el("div", "guidance-why",
    el("p", "", [source, role, mode, why.invocation === "explicit" && t("Manual only", "Tylko ręcznie")].filter(Boolean).join(" · ")));
  if (repo && settings) body.append(repository(why));
  else if (repo && why.sourceHostName) body.append(el("p", "", why.sourceHostName));
  if (why.matchedHost) {
    const hostDisplay = isManaged || why.matchedHostName ? why.matchedHostName : why.matchedHost;
    if (hostDisplay) body.append(el("p", "", t("Computer · ", "Komputer · "), hostDisplay));
  }
  if (why.matchedHarness) body.append(el("p", "", t("Agent · ", "Agent · "), why.matchedHarness));
  const lower = why.shadowed ?? [];
  if (why.overridesBundled || lower.some(row => row.sourceKind === "bundled"))
    body.append(el("p", "", t("Overrides built-in", "Nadpisuje wbudowane")));
  if (why.overridesManaged || lower.some(row => row.sourceKind === "managed")) {
    body.append(el("p", "", repo
      ? t("Takes precedence over the managed version", "Ma pierwszeństwo przed wersją zarządzaną")
      : t("Overrides the managed version", "Nadpisuje wersję zarządzaną")));
  }
  for (const row of lower.filter(row => row.sourceKind === "repo")) {
    const label = why.repoCollision ? t("Takes precedence over ", "Ma pierwszeństwo przed ") :
      t("Overrides the version from ", "Nadpisuje wersję z ");
    const name = settings ? repositoryAddress(row.repoUrl).text || row.sourceId : row.sourceHostName;
    body.append(el("p", "", name ? label + name : t("Overrides another version.", "Nadpisuje inną wersję.")));
  }
  return details(t("Why here?", "Dlaczego tutaj?"), body);
}

function preview(data, tet, active, settings) {
  const panel = details(t("What applies here?", "Co tu obowiązuje?"), applies());
  for (const row of previewEntries(data, tet, active)) {
    const block = entryText(row, row.name);
    if (row.why) block.append(explanation(row.why, settings));
    panel.append(block);
  }
  if (panel.childElementCount === 2) panel.append(el("p", "muted", t("No active entries.", "Brak aktywnych wpisów.")));
  return panel;
}

export function guidanceAction(state, settings = false, intent) {
  if (state?.guidance && state.platform !== "web") {
    return { label: guidanceTitle, open: () => request("openGuidanceSettings") };
  }
  if (state?.guidance) return { label: guidanceTitle, open: () => guidance(state, settings, intent) };
}

export async function guidance(state, settings, intent, page) {
  const { guidance: session, guidanceAccess: access } = state;
  const spaceId = access?.spaceId ?? (state.mode === "thread" ? "personal" : state.spaceId);
  const tet = state.mode === "tet";
  const web = state.platform === "web";
  const content = el("div", "stack", t("Loading…", "Wczytywanie…"));
  const box = page ?? dialog(guidanceTitle, content);
  if (page) page.replaceChildren(content, Object.assign(el("p", "warning"), { role: "alert" }));
  const visible = () => page ? page.isConnected : box.open;
  const close = () => page ? page.remove() : box.close();
  box.className = "guidance";
  const warning = box.querySelector("[role=alert]");
  let listing = false;
  let showAll, opened, returnFocus, listScroll, focusManagedSwitch = false;
  function show(...children) {
    if (!visible()) return;
    listing = false;
    warning.textContent = "";
    content.replaceChildren(...children.filter(Boolean));
    if (page && opened) page.scrollIntoView({ block: "nearest" });
    box.scrollTop = 0;
    if (!page || opened) content.querySelector("input:not([readonly]), textarea, select, button:enabled, summary")?.focus({ preventScroll: true });
  }
  async function unlock(intent) {
    state.unlockGuidance(settings, intent);
    try {
      if (await request("allowGuidance", { spaceId }) === false) state.unlockGuidance();
    } catch (error) {
      state.unlockGuidance();
      throw error;
    }
  }
  const back = () => button(t("Back", "Wróć"), () => list(), "guidance-back", "down");
  const writable = row => session.limited ? row.editable && row.sourceKind !== "repo" :
    row.sourceKind === "bundled" || row.sourceKind === "managed" || row.sourceKind === "native";
  const editable = !session.limited || !!access || !web && session.remote;

  function managedSourceCard(data, offline) {
    const m = data.managed;
    if (!m) return;
    const hostName = data.hostName;
    const supplier = hostName
      ? t("Supplied by the installation on ", "Dostarcza instalacja na komputerze ") + hostName
      : t("Supplied by the installation of Tet’s home", "Dostarcza instalacja domu Teta");
    const card = el("section", "guidance-source stack",
      el("strong", "", managedSourceTitle),
      el("small", "", supplier));
    if (!data.limited && editable) {
      const toggle = Object.assign(el("input"), { type: "checkbox", checked: m.enabled !== false, disabled: offline });
      const hint = el("small", "", m.enabled !== false
        ? t("If you turn this off, built-in versions apply where they exist. Other managed entries stop applying. Your personal versions stay.",
            "Po wyłączeniu zaczną obowiązywać wersje wbudowane, jeśli istnieją. Pozostałe zarządzane wpisy przestaną obowiązywać. Twoje własne wersje zostaną.")
        : t("Managed entries don’t apply. Updates still arrive, so the source will be current when you turn it on.",
            "Zarządzane wpisy nie obowiązują. Aktualizacje nadal przychodzą, więc po włączeniu źródło będzie aktualne."));
      toggle.onchange = async () => {
        const nextEnabled = toggle.checked;
        toggle.disabled = true;
        focusManagedSwitch = true;
        try {
          await session.edit({
            action: nextEnabled ? "enable" : "disable",
            targetLayer: "managedSource",
            baseRevision: data.revision,
          });
          list(nextEnabled
            ? t("Managed source turned on.", "Włączono źródło zarządzane.")
            : t("Managed source turned off.", "Wyłączono źródło zarządzane."));
        } catch (error) {
          toggle.checked = !nextEnabled;
          toggle.disabled = false;
          if (error.status === 409) {
            await session.refresh().catch(() => {});
            list(changedLabel);
            return;
          }
          report(error);
        }
      };
      card.append(el("label", "row guidance-check", toggle,
        t("Use managed rules & skills", "Używaj zarządzanych zasad i umiejętności")), hint);
    }
    const stateParts = [managedStateText(m)];
    if (m.state === "accepted" || m.entryCount > 0) {
      stateParts.push(t("Entries: ", "Wpisy: ") + m.entryCount);
    }
    card.append(el("small", "", stateParts.join(" · ")));
    card.append(el("small", "", m.lastSuccessAt
      ? t("Last successful check: ", "Ostatnie udane sprawdzenie: ") + date(m.lastSuccessAt)
      : t("No successful check yet", "Jeszcze nie udało się sprawdzić")));
    const ver = shortDigest(m.acceptedDigest);
    if (ver) {
      card.append(el("small", "", t("Version ", "Wersja ") + ver + t(" · revision ", " · rewizja ") + m.revision));
    }
    if (m.errorCode) {
      const msg = MANAGED_ERRORS[m.errorCode] ?? MANAGED_ERRORS.io_error;
      card.append(
        el("p", "warning", msg + " " + t("Tet tries again every minute.", "Tet ponawia próbę co minutę.")),
        el("small", "muted", m.errorCode),
      );
    }
    return card;
  }
  function section(rows, kind, add) {
    const isSkill = kind === "skill";
    const title = isSkill ? t("Skills", "Umiejętności") : t("Rules", "Zasady");
    const label = isSkill ? t("Add skill", "Dodaj umiejętność") : t("Add rule", "Dodaj zasadę");
    const entries = rows.filter(row => row.kind === kind);
    if (!entries.length && !add) return;
    return el("section", "guidance-section",
      el("div", "row", el("h3", "grow", title), add && editable &&
        (page ? button(label, () => editor(kind), "accent", "add") :
          tool(label, "add", session.limited ? () => unlock({ kind }) : () => editor(kind)))),
      ...entries.map(row => {
        const description = isSkill ? row.purpose : row.instructions;
        const status = row.managedDetached && !row.managedVersion
          ? t("Not applied", "Nie obowiązuje")
          : row.enabled === false ? t("Disabled", "Wyłączono") :
            row.active === false && t("Not used here", "Nie obowiązuje tutaj");
        const entry = choice(row.name, [status, description].filter(Boolean).join(" · "),
          isSkill ? "spaces" : "file", () => {
            opened = row;
            listScroll = box.scrollTop;
            inspect(row);
          }, [roleLabel(row.forRoles, true), sourceLabel(row, settings)].filter(Boolean).join(" · "));
        if (opened && sameEntry(row, opened)) returnFocus = entry;
        return entry;
      }));
  }
  function inspect(row) {
    const controls = el("div", "row wrap end");
    const baseRevision = session.snapshot().data.revision;
    const bundled = row.sourceKind === "bundled";
    const isManaged = row.sourceKind === "managed";
    const label = sourceLabel(row, settings, true);
    const { action, question, status } = removal(row, settings);
    const noteText = isManaged
      ? (row.underneathSourceKind === "bundled"
          ? t("If you disable this, the built-in version will apply.", "Po wyłączeniu zacznie obowiązywać wersja wbudowana.")
          : t("If you disable this, it will stop applying.", "Po wyłączeniu ten wpis przestanie obowiązywać."))
      : row.managedDetached
        ? (row.managedVersion
            ? t("The source now covers fewer recipients or computers. Your copy applies only there until you keep it independently.",
                "Źródło obejmuje teraz mniej odbiorców lub komputerów. Twoja kopia obowiązuje tylko tam, dopóki nie zachowasz jej niezależnie.")
            : t("The source no longer includes this entry. Your copy is kept but doesn’t apply until you keep it independently.",
                "Źródło nie zawiera już tego wpisu. Twoja kopia została, ale nie obowiązuje, dopóki nie zachowasz jej niezależnie."))
        : row.hidesNewerManaged
          ? t("The managed version changed after you saved yours. Yours still applies.",
              "Wersja zarządzana zmieniła się po zapisaniu Twojej. Nadal obowiązuje Twoja.")
          : row.overridesManaged
            ? t("If you disable this, no version of this entry will apply.",
                "Po wyłączeniu nie będzie obowiązywać żadna wersja tego wpisu.")
            : null;
    function actions() {
      const toggle = row.enabled === false ? "enable" : "disable";
      controls.replaceChildren();
      if (row.managedDetached) {
        controls.append(button(action, () => {
          controls.replaceChildren(el("strong", "guidance-question", question),
            button(cancel, actions, "secondary"), button(action, () => change("remove"), "danger"));
          controls.querySelector("button").focus();
        }, status ? "accent" : "danger"), el("span", "grow"));
        controls.append(button(t("Keep independently", "Zachowaj niezależnie"), () =>
          save({ action: "save", kind: row.kind, name: row.name, keep: true, baseRevision }, undefined,
            t("Kept as your own entry.", "Zachowano jako własny wpis.")), "primary"));
        return;
      }
      if (!bundled && !isManaged) {
        controls.append(button(action, () => {
          controls.replaceChildren(el("strong", "guidance-question", question),
            button(cancel, actions, "secondary"), button(action, () => change("remove"), "danger"));
          controls.querySelector("button").focus();
        }, status ? "accent" : "danger"), el("span", "grow"));
      }
      const right = el("div", "row wrap end");
      if (bundled && row.managedDisabled) {
        right.append(button(t("Use managed version", "Użyj wersji zarządzanej"), () =>
          save({ action: "enable", kind: row.kind, name: row.name, targetLayer: "managed", baseRevision }, undefined,
            t("Managed version restored.", "Przywrócono wersję zarządzaną.")), "secondary"));
      }
      right.append(
        button(toggle === "disable" ? t("Disable", "Wyłącz") : t("Enable", "Włącz"), () => change(toggle), "secondary"),
        button(bundled || isManaged ? t("Override with your own", "Nadpisz własną wersją") : edit,
          () => editor(row.kind, row, baseRevision), "primary"),
      );
      controls.append(right);
    }
    const change = action => save({ action, kind: row.kind, name: row.name, baseRevision }, undefined,
      action === "remove" && status);
    if (editable && writable(row)) {
      if (session.limited) controls.append(button(edit, () => unlock({ kind: row.kind, name: row.name }), "primary"));
      else actions();
    } else if (row.sourceKind !== "repo") controls.append(el("small", "", readOnly));
    const body = session.limited && !row.active ?
      el("small", "", row.enabled ? t("Not used here", "Nie obowiązuje tutaj") : t("Disabled", "Wyłączono")) :
      entryText(row);
    const repo = row.sourceKind === "repo";
    const upstream = row.managedVersion && details(t("Managed version", "Wersja zarządzana"),
      entryText(row.managedVersion, null, true));
    show(back(), el("div", "", el("h3", "", row.name), label && el("small", "", label)),
      row.forRoles && el("small", "", recipients, " · ", roleLabel(row.forRoles)),
      repo && (settings ? repository(row) : row.sourceHostName && el("small", "", row.sourceHostName)),
      noteText && el("div", "guidance-why", el("p", "", noteText)),
      body, upstream, !repo && applies(), controls.childElementCount && controls);
  }
  async function save(change, draft, status) {
    const group = content.querySelector("fieldset");
    if (group) group.disabled = true;
    try {
      const saved = await session.edit(change, draft);
      list(saved && (status || { save: t("Saved", "Zapisano"), remove: t("Removed", "Usunięto"),
        enable: t("Enabled", "Włączono"), disable: t("Disabled", "Wyłączono") }[change.action]));
      if (draft && saved) session.reconcile().catch(report);
    } catch (error) {
      if (error.status !== 409) throw error;
      const latest = await session.refresh();
      if (latest.revision <= change.baseRevision) throw error;
      compare(change, draft);
    } finally { if (group) group.disabled = false; }
  }
  function compare(change, draft) {
    const { data } = session.snapshot();
    const row = data.entries.find(row => sameEntry(row, change));
    const repo = row?.sourceKind === "repo";
    const action = { save: t("Replace with draft", "Zastąp szkicem"), remove,
      enable: t("Enable", "Włącz"), disable: t("Disable", "Wyłącz") }[change.action];
    const retry = { ...change, baseRevision: data.revision };
    delete retry.id;
    show(el("h3", "", change.name), el("small", "", repo ?
      t("The current version is read-only. You can’t apply this draft here.",
        "Obecna wersja jest tylko do odczytu. Nie możesz tu zastosować szkicu.") : changedLabel),
      el("div", "guidance-compare",
        row ? entryText(row, t("Current version", "Obecna wersja"), true) : el("p", "", t("Removed", "Usunięto")),
        change.action === "save" ? entryText(change, t("Your draft", "Twój szkic"), true) : el("p", "", action)),
      el("div", "row wrap end", button(t("Discard draft", "Porzuć szkic"), () => {
        if (draft) session.discard(draft);
        list();
      }, "secondary"), !repo && (row || change.action === "save") &&
        button(row ? action : t("Create again", "Utwórz ponownie"), () => save(retry, draft), "primary")));
  }
  function editor(kind, original, baseRevision = session.snapshot().data.revision) {
    const isSkill = kind === "skill";
    const fields = el("fieldset", "stack");
    function input(caption, value, limit) {
      const node = field(caption, !limit, value);
      node.required = true;
      node.placeholder = "";
      if (limit) node.maxLength = limit;
      else node.rows = 6;
      fields.append(el("label", "stack", caption, node));
      return node;
    }
    const name = input(t("Name", "Nazwa"), original?.name, 160);
    name.readOnly = !!original;
    const forRoles = rolePicker(fields, kind, original?.forRoles ?? (isSkill ? "work" : "all"));
    const purpose = isSkill && input(t("When to use", "Kiedy używać"), original?.purpose, 1024);
    const instructions = input(isSkill ? t("Steps", "Kroki") : t("Content", "Treść"), original?.instructions);
    const files = Object.entries(original?.files ?? {}).map(([path, text]) => {
      const node = field(path, true, text);
      fields.append(details(path, node));
      return [path, node];
    });
    const submit = button(t("Save", "Zapisz"), () => {
      const change = { action: "save", kind, name: name.value.trim(), instructions: instructions.value,
        forRoles: forRoles(), baseRevision };
      if (!original && session.snapshot().data.entries.some(row => sameEntry(row, change)))
        throw new Error(t("Edit the existing entry with this name.", "Edytuj istniejący wpis o tej nazwie."));
      if (isSkill) {
        change.purpose = purpose.value.trim();
        change.files = Object.fromEntries(files.map(([path, node]) => [path, node.value]));
      }
      return save(change);
    }, "primary");
    fields.oninput = () => {
      submit.disabled = !name.value.trim() || !instructions.value.trim() || (isSkill && !purpose.value.trim());
    };
    fields.oninput();
    if (original?.sourceKind === "managed") {
      fields.append(el("small", "", t("Source updates won’t change your version.", "Aktualizacje źródła nie zmienią Twojej wersji.")));
    }
    fields.append(applies(), el("div", "row end", button(cancel, () => list()), submit));
    show(el("h3", "", isSkill ? skill : instruction), fields);
    if (page && !original) name.focus();
  }
  const sharingTitle = t("Share with an agent", "Udostępnij agentowi");
  async function sharing() {
    const { revision, entries } = session.snapshot().data;
    const back = button(t("Back", "Wróć"), () => list(), "guidance-back", "down");
    const loading = el("p", "muted", t("Loading…", "Wczytywanie…"));
    show(back, el("h3", "", sharingTitle), loading);
    const { grants, recipients } = await request("guidanceOptions", { spaceId, revision }).finally(() => loading.remove());
    if (!back.isConnected || !visible()) return;
    const settings = el("div", "stack");
    if (grants.length) settings.append(el("h3", "", t("Shared", "Udostępnione")));
    for (const grant of grants) {
      const names = grant.entryIds.map(id => entries.find(r => r.id === id)?.name ?? t("Removed entry", "Usunięty wpis"));
      settings.append(el("section", "row wrap guidance-grant",
        el("div", "", el("strong", "", grant.label), el("small", "", names.join(" · "))),
        button(t("Stop sharing…", "Przestań udostępniać…"), async () => {
          if (await request("unshareGuidance", { spaceId, revision, id: grant.id }) && back.isConnected)
            list(t("Revocation requested. The computer will apply it on reconnect.",
              "Wysłano cofnięcie dostępu. Komputer zastosuje je po połączeniu."));
        }, "accent")));
    }
    if (grants.length) settings.append(el("p", "muted", t("To change a selection, stop sharing with that agent first.",
      "Aby zmienić wybór, najpierw zakończ udostępnianie temu agentowi.")));
    const available = recipients.filter(r => !grants.some(g => g.device === r.device && g.environmentId === r.environmentId &&
      g.driver === r.driver && g.instanceId === r.instanceId));
    if (available.length && entries.length) {
      const select = el("select");
      select.append(el("option", "", t("Choose an agent", "Wybierz agenta")), ...available.map(r => el("option", "", r.label)));
      const checks = entries.map(row => {
        const check = Object.assign(el("input"), { type: "checkbox" });
        return { check, row, label: el("label", "row guidance-check", check,
          el("span", "", el("strong", "", row.name), el("small", "", row.kind === "skill" ? skill : instruction))) };
      });
      const share = button(t("Review and share…", "Sprawdź i udostępnij…"), async () => {
        const target = available[select.selectedIndex - 1];
        if (!target) return;
        const entryIds = checks.filter(c => c.check.checked && shareableWith(c.row, target)).map(c => c.row.id);
        if (!entryIds.length) return;
        if (await request("shareGuidance", { spaceId, revision, target, entryIds }) && back.isConnected)
          list(t("Shared for future tasks from Tet.", "Udostępniono do kolejnych zadań od Teta."));
      }, "primary");
      share.disabled = true;
      const fields = el("fieldset", "stack", el("label", "stack", t("Recipient", "Odbiorca"), select),
        ...checks.map(c => c.label), share);
      select.onchange = () => {
        const target = available[select.selectedIndex - 1];
        for (const { check, row, label } of checks) {
          label.hidden = !!target && !shareableWith(row, target);
          if (label.hidden) check.checked = false;
        }
      };
      fields.onchange = () => { share.disabled = !select.selectedIndex || !checks.some(c => c.check.checked); };
      settings.append(fields);
    } else if (!entries.length) {
      settings.append(el("p", "muted", t("Add a rule or skill first.",
        "Najpierw dodaj zasadę lub umiejętność.")));
    } else if (!grants.length) settings.append(el("p", "muted", t("Connect a computer with Codex or Claude Code to Tet.",
      "Połącz z Tetem komputer z Codexem lub Claude Code.")));
    content.append(el("p", "muted", t("Tet includes the latest version of the selected entries in each new task sent to this agent from this Space.",
      "Gdy Tet z tego Space zleci agentowi zadanie, dołączy aktualną wersję wybranych wpisów.")), settings);
  }

  async function syncOptions(panel, revision) {
    const { syncGrants = [], syncHosts = [] } = await request("guidanceOptions", { spaceId, revision });
    if (!panel.isConnected) return;
    const available = syncHosts.filter(host => !syncGrants.some(row =>
      row.device === host.device && row.environmentId === host.environmentId));
    if (!available.length && !syncGrants.length) return;
    const controls = details(t("Sync Rules, Skills and Tasks with Tet home",
      "Synchronizuj Zasady, Umiejętności i Zadania z domem Teta"));
    for (const { id, label } of syncGrants) {
      controls.append(el("section", "row wrap guidance-grant", el("strong", "", label),
        button(t("Stop syncing", "Zatrzymaj synchronizację"), async () => {
          if (await request("unsyncGuidance", { spaceId, revision, id }))
            list(t("Sync will stop on reconnect.", "Synchronizacja zakończy się po połączeniu."));
        }, "accent")));
    }
    for (const { device, environmentId, label } of available) {
      const cache = Object.assign(el("input"), { type: "checkbox" });
      controls.append(el("section", "stack", el("strong", "", label),
        el("label", "row guidance-check", cache, t("Keep a dated offline copy of Rules and Skills only",
        "Zachowaj datowaną kopię offline tylko Zasad i Umiejętności")),
        button(t("Start syncing", "Włącz synchronizację"), async () => {
          if (await request("syncGuidance", { spaceId, revision, target: { device, environmentId }, cache: cache.checked }))
            list(t("Sync requested.", "Wysłano prośbę o synchronizację."));
        }, "secondary")));
    }
    if (page) controls.open = true;
    panel.append(controls);
  }

  function list(status) {
    if (!visible()) return;
    const { data, offline, at, drafts, conflict } = session.snapshot();
    if (!data) return close();
    const openSources = content.querySelector(".guidance-git[open]");
    const scrollTop = box.scrollTop;
    const advanced = settings && !data.limited && spaceId === "personal" &&
      (openSources && previous?.offline === offline ? openSources : gitSources(state, spaceId));
    const active = activeEntries(data, tet);
    const rows = settings ? data.entries : active;
    const other = settings ? [] : data.entries.filter(row => !active.some(entry => sameEntry(entry, row)));
    const message = Object.assign(el("small", "accent", status), { role: "status" });
    const last = data.lastChange;
    const undo = button(t("Undo change", "Cofnij zmianę"), async () => {
      await session.undo(last.revision);
      list(t("Change undone.", "Cofnięto zmianę."));
    }, "accent");
    undo.disabled = offline || last?.revision !== data.revision;
    const sync = (!page || state.syncPanel) && access?.sharing && !offline && !data.limited &&
      spaceId === "personal" && el("div", "guidance-sync");
    const share = access?.sharing && !offline && !data.limited && choice(sharingTitle + "…",
      t("For tasks from Tet", "Do zadań od Teta"), "panel", sharing);
    if (share) share.classList.add("guidance-share");
    const lastLabel = last?.targetLayer === "managedSource" ? managedSourceTitle : last?.name;
    const lastChange = last && details(t("Last change", "Ostatnia zmiana") + " · " + lastLabel,
      ...[changeText(last)].flat(), undo);
    const expanded = showAll?.open;
    showAll = other.length && details(t("Show all", "Pokaż wszystkie"),
      section(other, "instruction"), section(other, "skill"));
    if (showAll) showAll.open = !!expanded;
    const managedCard = managedSourceCard(data, offline);
    show(status && message, offline && el("small", "", cachedLabel(at)),
      ...drafts.map(draft => choice(draft.name, draft.id === conflict?.id ? changedLabel : pendingLabel, "file",
        () => offline ? show(back(), el("h3", "", draft.name), entryText(draft, pendingLabel, true),
          button(t("Discard draft", "Porzuć szkic"), () => { session.discard(draft); list(); }, "secondary")) :
          compare(draft, draft))),
      ...(page ? (data.proposals ?? []).map(row => {
        const after = row.action === "save" ? { ...row, files: row.files ?? row.before?.files } : undefined;
        const decision = approve => async () => {
          await session.resolve(row, approve);
          list();
        };
        return details(t("Proposal · ", "Propozycja · ") + row.name,
          ...[changeText({ ...row, after }, true)].flat(),
          el("div", "row", button(t("Skip", "Pomiń"), decision(false)),
            button(t("Save", "Zapisz"), decision(true), "primary")));
      }) : []),
      lastChange, managedCard, preview(data, tet, active, settings),
      section(rows, "instruction", true), section(rows, "skill", true),
      showAll,
      data.limited && editable && button(edit, () => unlock(), "secondary"),
      !page && sync, share, access?.grant && !access.direct && button(web ? t("End editing in this tab…", "Cofnij edycję w tej karcie…") :
        t("End editing in this browser…", "Cofnij edycję w tej przeglądarce…"), async () => {
        if (await request("revokeGuidance", { spaceId, grant: access.grant })) close();
      }, "guidance-revoke"), advanced);
    if (focusManagedSwitch) {
      focusManagedSwitch = false;
      managedCard?.querySelector("input[type=checkbox]")?.focus({ preventScroll: true });
    } else if (opened) {
      box.scrollTop = listScroll;
      returnFocus?.focus({ preventScroll: true });
      opened = returnFocus = null;
    } else if (openSources) box.scrollTop = scrollTop;
    listing = true;
    if (state.syncPanel) state.syncPanel.replaceChildren(...(sync ? [sync] : []));
    if (sync) syncOptions(sync, data.revision).catch(() => sync.remove());
  }
  let previous;
  const unsubscribe = session.subscribe(() => {
    const next = session.snapshot();
    if (next.denied) return close();
    const managedChanged = previous?.data?.managed?.state !== next.data?.managed?.state ||
      previous?.data?.managed?.enabled !== next.data?.managed?.enabled ||
      previous?.data?.managed?.errorCode !== next.data?.managed?.errorCode;
    if (listing && (previous?.offline !== next.offline || previous?.data?.revision !== next.data?.revision ||
        managedChanged || previous?.conflict !== next.conflict || previous?.drafts.length !== next.drafts.length)) list();
    previous = next;
  });
  box.addEventListener("close", unsubscribe, { once: true });
  try {
    if (!session.snapshot().offline || !session.snapshot().data) await session.refresh();
    previous = session.snapshot();
    if (!visible()) return;
    if (intent && !session.limited) {
      if (!intent.name) return editor(intent.kind);
      const row = previous.data.entries.find(entry => sameEntry(entry, intent));
      if (row && writable(row)) return editor(row.kind, row);
    }
    list();
  } catch (error) {
    show(button(t("Retry", "Ponów"), () => guidance(state, settings, intent, page), "secondary"));
    throw error;
  }
}
