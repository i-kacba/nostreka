// SPDX-License-Identifier: MPL-2.0
// How much the caretaker and agents at work decide without the person. Shared by desktop Settings and the web app.
import { button, el, t } from "./ui.js";
import { tetProblem, tetUnreachable } from "./tet-settings.js";

export const autonomyTitle = t("Agent autonomy", "Samodzielność agentów");

const saving = t("Saving…", "Zapisuję…");
const saved = t("Saved", "Zapisano");
const notSaved = t("Could not save the change. Try again.", "Nie udało się zapisać zmiany. Spróbuj ponownie.");
const retryLabel = t("Try again", "Spróbuj ponownie");

const levelOrder = ["cautious", "balanced", "high"];
const levelCopy = {
  cautious: {
    name: t("Cautious", "Ostrożna"),
    detail: t("They ask before changing anything that already works.", "Pytają przed zmianą czegokolwiek, co już działa."),
  },
  balanced: {
    name: t("Balanced", "Wyważona"),
    tag: t("default", "domyślna"),
    detail: t("They do everyday work on their own. They ask about access and rolling changes back.",
      "Zwykłe prace robią sami. Pytają o dostępy i wycofanie zmian."),
  },
  high: {
    name: t("High", "Duża"),
    detail: t("They come to you only with what they can’t solve and with important decisions.",
      "Przychodzą tylko z tym, czego nie umieją rozwiązać, i z ważnymi decyzjami."),
  },
};

const rowSpecs = [
  {
    key: "configuration",
    title: t("Configuration and restarts", "Konfiguracja i restarty"),
    detail: t("Settings, updates and short interruptions of services.", "Ustawienia, aktualizacje i krótkie przerwy w działaniu usług."),
    options: [
      ["ask", t("Ask", "Pytają")],
      ["act", t("Do it themselves", "Robią sami")],
    ],
  },
  {
    key: "access",
    title: t("Accounts and access", "Konta i dostępy"),
    detail: t("Only for your own people, computers and services.", "Tylko dla Twoich ludzi, komputerów i usług."),
    options: [
      ["ask", t("Ask", "Pytają")],
      ["act", t("Do it themselves", "Robią sami")],
    ],
  },
  {
    key: "repair",
    title: t("When something breaks", "Gdy coś się zepsuje"),
    detail: t("They roll back only without losing data, and always let you know.",
      "Wycofują tylko bez utraty danych i zawsze dają Ci znać."),
    options: [
      ["wait", t("Tell you and wait", "Mówią i czekają")],
      ["repair", t("Repair it, ask before rolling back", "Naprawiają, o wycofanie pytają")],
      ["rollback", t("Repair it, roll back if that fails", "Naprawiają, a w razie kłopotu wycofują")],
    ],
  },
  {
    key: "details",
    title: t("Details of look and behavior", "Szczegóły wyglądu i działania"),
    detail: t("Small things you haven’t settled. They always ask about bigger changes.",
      "Drobiazgi, których nie ustaliliście. O większe zmiany pytają zawsze."),
    options: [
      ["ask", t("Ask", "Pytają")],
      ["choose", t("Choose themselves and tell you what they chose", "Wybierają sami i mówią, co wybrali")],
    ],
  },
  {
    key: "acceptance",
    title: t("Finished tasks", "Gotowe zadania"),
    detail: t("Agents check the result in every case.", "Agenci sprawdzają wynik w każdym przypadku."),
    options: [
      ["all", t("You accept all of them", "Odbierasz wszystkie")],
      ["marked", t("You accept only marked ones", "Odbierasz tylko oznaczone")],
    ],
  },
  {
    key: "report",
    title: t("Report on what changed", "Raport z tego, co się zmieniło"),
    detail: t("One message, only when something changed.", "Jedna wiadomość, tylko gdy coś się zmieniło."),
    options: [
      ["off", t("No report", "Bez raportu")],
      ["daily", t("Once a day", "Raz dziennie")],
    ],
  },
];

const spaceOptions = [
  ["", t("Same as everywhere", "Jak wszędzie")],
  ...levelOrder.map(key => [key, levelCopy[key].name]),
];

function answer(promise) {
  const late = Promise.withResolvers();
  const timer = setTimeout(late.reject, 20_000);
  return Promise.race([promise, late.promise]).finally(() => clearTimeout(timer));
}

const valid = value => value && typeof value.level === "string" && value.items && typeof value.items === "object";

const read = call => answer(call("autonomySettings", {})).then(
  value => valid(value) ? { value } : { unsupported: true },
  error => error?.status === 400 ? { unsupported: true } :
    error?.status === 403 ? { refused: true } : { lost: true },
);

function applied(value, change) {
  if (change.level !== undefined) return value.level === change.level && !(value.changed?.length > 0);
  if (change.items) return Object.entries(change.items).every(([key, val]) => value.items?.[key] === val);
  if (change.spaces) return Object.entries(change.spaces).every(([id, val]) => (value.spaces?.[id] ?? null) === val);
  return true;
}

async function save(call, change, current) {
  try {
    const next = await answer(call("autonomySettings", change));
    if (valid(next)) return { settings: next };
  } catch {
    // Ask the home what it kept before saying the change failed.
  }
  const { value } = await read(call);
  if (!value) return { settings: current, problem: notSaved };
  return { settings: value, problem: !applied(value, change) && notSaved };
}

function option(value, label) {
  const node = el("option", "", label);
  node.value = value;
  return node;
}

/**
 * Agent autonomy settings card. `call(method, params)` reaches Tet's home and `spaces` lists the owner's Spaces.
 * Unreachable or older homes explain what is needed instead of showing empty fields.
 */
export function autonomySettings({ call, spaces = [] }) {
  const root = el("div", "autonomy-settings");
  const availableSpaces = (spaces ?? []).filter(space => space && !space.parentId && !space.kataProject && !space.archived);

  function render(initial) {
    let settings = initial;
    let busy = false;
    const controls = [];

    const intro = el("p", "autonomy-intro",
      t("When the caretaker and agents should come to you, and what they handle on their own. Tet reaches out as before.",
        "Kiedy Opiekun i agenci mają przyjść do Ciebie, a co załatwiają sami. Tet odzywa się tak jak dotąd."));
    const note = el("p", "autonomy-note",
      t("These are instructions for agents. Permissions on a computer are set separately.",
        "To wskazówki dla agentów. Uprawnienia na komputerze ustawia się osobno."));

    const levelsGroup = el("div", "autonomy-levels");
    levelsGroup.setAttribute("role", "radiogroup");
    levelsGroup.setAttribute("aria-label", t("Level of autonomy", "Poziom samodzielności"));

    const stateLine = el("p", "autonomy-state");
    const feedback = el("p", "autonomy-feedback muted");
    feedback.setAttribute("role", "status");

    function say(text, failed = false) {
      feedback.className = "autonomy-feedback " + (failed ? "warning" : "muted");
      feedback.textContent = text;
    }

    function setDisabled(disabled) {
      for (const control of controls) control.disabled = disabled;
      for (const link of stateLine.querySelectorAll?.("button") ?? []) link.disabled = disabled;
    }

    async function commit(change, source) {
      if (busy) return;
      busy = true;
      say(saving);
      setDisabled(true);
      const result = await save(call, change, settings);
      settings = result.settings;
      busy = false;
      setDisabled(false);
      draw();
      if (source && document.activeElement === document.body) source.focus();
      say(result.problem || saved, !!result.problem);
    }

    const cards = levelOrder.map((key, index) => {
      const info = levelCopy[key];
      const heading = el("b", "", info.name, info.tag && el("span", "autonomy-tag", info.tag));
      const card = el("button", "autonomy-level", heading, el("small", "", info.detail));
      card.type = "button";
      card.setAttribute("role", "radio");
      card.addEventListener("click", () => {
        if (settings.level === key && !(settings.changed?.length > 0)) return;
        void commit({ level: key }, card);
      });
      card.addEventListener("keydown", event => {
        const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
        if (!step) return;
        event.preventDefault();
        const nextIndex = (index + step + levelOrder.length) % levelOrder.length;
        const [nextKey, nextCard] = cards[nextIndex];
        nextCard.focus();
        if (settings.level === nextKey && !(settings.changed?.length > 0)) return;
        void commit({ level: nextKey }, nextCard);
      });
      levelsGroup.append(card);
      controls.push(card);
      return [key, card];
    });

    const rowsBox = el("div", "autonomy-rows");
    const rowControls = rowSpecs.map(spec => {
      const hint = el("small", "", spec.detail);
      hint.id = "autonomy-hint-" + spec.key;
      const select = el("select");
      select.setAttribute("aria-label", spec.title);
      select.setAttribute("aria-describedby", hint.id);
      for (const [val, label] of spec.options) select.append(option(val, label));
      select.addEventListener("change", () => void commit({ items: { [spec.key]: select.value } }, select));
      const row = el("div", "autonomy-row", el("span", "autonomy-label", spec.title, hint), select);
      rowsBox.append(row);
      controls.push(select);
      return { key: spec.key, row, select };
    });

    const alwaysHeading = el("h2", "", t("Always ask", "Zawsze pytają"));
    const alwaysBox = el("p", "autonomy-always",
      t("Before they spend money, delete the only copy of data, write to someone in your name, let in an outsider or risk you losing access.",
        "Zanim zapłacą, skasują jedyną kopię danych, napiszą do kogoś w Twoim imieniu, wpuszczą obcą osobę albo zaryzykują, że stracisz dostęp."));

    const spaceControls = [];
    let spacesHeading = null;
    let spacesBox = null;
    if (availableSpaces.length > 0) {
      spacesHeading = el("h2", "", t("Exceptions in Spaces", "Wyjątki w Spaces"));
      spacesBox = el("div", "autonomy-rows");
      for (const space of availableSpaces) {
        const select = el("select");
        select.setAttribute("aria-label", space.name);
        for (const [val, label] of spaceOptions) select.append(option(val, label));
        select.addEventListener("change", () => {
          const next = select.value || null;
          void commit({ spaces: { [space.id]: next } }, select);
        });
        spacesBox.append(el("div", "autonomy-row", el("span", "autonomy-label", space.name), select));
        controls.push(select);
        spaceControls.push({ id: space.id, select });
      }
    }

    function draw() {
      const changed = new Set(settings.changed ?? []);
      const custom = changed.size > 0;
      const base = levelOrder.includes(settings.level) ? settings.level : "balanced";
      for (const [key, card] of cards) {
        const checked = !custom && key === base;
        card.setAttribute("aria-checked", String(checked));
        card.tabIndex = key === base ? 0 : -1;
      }
      for (const { key, row, select } of rowControls) {
        if (settings.items?.[key] !== undefined) select.value = settings.items[key];
        row.classList.toggle("changed", custom && changed.has(key));
      }
      for (const { id, select } of spaceControls) {
        select.value = settings.spaces?.[id] ?? "";
      }
      if (custom) {
        const baseName = levelCopy[base].name;
        const resetButton = el("button", "autonomy-link", t("Go back to it", "Wróć do niego"));
        resetButton.type = "button";
        resetButton.disabled = busy;
        resetButton.addEventListener("click", () => void commit({ level: base }, cards.find(([key]) => key === base)?.[1]));
        stateLine.replaceChildren(
          t(`Your own settings based on “${baseName}”. `, `Własne ustawienia na bazie poziomu „${baseName}”. `),
          resetButton,
        );
      } else {
        stateLine.replaceChildren();
      }
    }

    draw();
    root.replaceChildren(
      intro,
      note,
      levelsGroup,
      stateLine,
      feedback,
      el("h2", "", t("What this means", "Co to oznacza")),
      rowsBox,
      alwaysHeading,
      alwaysBox,
      ...(spacesHeading ? [spacesHeading, spacesBox] : []),
    );
  }

  async function load() {
    const loading = el("p", "muted", t("Loading…", "Wczytuję…"));
    loading.setAttribute("role", "status");
    root.replaceChildren(loading);
    const result = await read(call);
    if (result.lost) return root.replaceChildren(tetUnreachable(load));
    if (result.unsupported) {
      return root.replaceChildren(tetProblem(
        t("Tet’s home runs an older version", "Dom Teta ma starszą wersję"),
        t("Update Nostreka AI on the computer where Tet runs to set this here.",
          "Aby to tu ustawić, zaktualizuj Nostreka AI na komputerze, na którym działa Tet."),
        button(retryLabel, load, "secondary"),
      ));
    }
    if (result.refused) {
      return root.replaceChildren(tetProblem(
        t("Tet’s home didn’t share its settings", "Dom Teta nie udostępnił ustawień"),
        t("Lock Fleet and unlock it again. If that doesn’t help, update Nostreka AI on the computer where Tet runs.",
          "Zablokuj Flotę i odblokuj ją ponownie. Jeśli to nie pomoże, zaktualizuj Nostreka AI na komputerze, na którym działa Tet."),
        button(retryLabel, load, "secondary"),
      ));
    }
    render(result.value);
  }

  void load();
  return root;
}
