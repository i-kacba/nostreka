// SPDX-License-Identifier: MPL-2.0
import { el, locale, t } from "./ui.js";

const names = {
  "keybindings.rules": t("Keyboard shortcuts", "Skróty klawiszowe"),
  "server.responseStreamingMode": t("How replies appear", "Sposób wyświetlania odpowiedzi"),
  "server.enableProviderUpdateChecks": t("Check for provider updates", "Sprawdzanie aktualizacji dostawców"),
  "server.sidebarAutoSettleAfterDays": t("Settle threads after days", "Kończenie wątków po dniach"),
  "server.sidebarAutoSettleOnMerge": t("Settle threads after a merge", "Kończenie wątków po scaleniu"),
  "server.defaultThreadEnvMode": t("Where new threads work", "Miejsce pracy nowych wątków"),
  "server.newWorktreesStartFromOrigin": t("Start worktrees from the remote branch", "Worktree od zdalnej gałęzi"),
  "server.worktreeSubmodules": t("Submodules in worktrees", "Submoduły w worktree"),
  "server.textGenerationModelSelection": t("Model for titles", "Model do tytułów"),
  "server.sourceControlWritingStyle": t("Style of commits and pull requests", "Styl commitów i pull requestów"),
  "server.sourceControlWriterModelSelection": t("Model for commits and pull requests", "Model do commitów i pull requestów"),
  "server.usagePriceOverrides": t("Your model prices", "Własne ceny modeli"),
};
const words = {
  local: t("main folder", "główny folder"), worktree: "worktree",
  recursive: t("all", "wszystkie"), "top-level": t("top level only", "tylko pierwszy poziom"), none: t("none", "żadne"),
  turn: t("when finished", "po zakończeniu"), paragraph: t("paragraph by paragraph", "akapit po akapicie"),
};

/** The settings that differ, in the person's words: `[{ name, shared, local }]`. */
export function differenceRows(differences) {
  const count = value => value.toLocaleString(locale);
  function text(key, value) {
    if (key === "keybindings.rules") return value ? t("extra: ", "dodatkowe: ") + count(value) : t("no extra ones", "bez dodatkowych");
    if (value === null) return key.startsWith("providers.") ? t("removed", "usunięty") : t("not set", "nie ustawiono");
    if (typeof value === "boolean") return value ? t("on", "włączone") : t("off", "wyłączone");
    if (typeof value !== "object") return words[value] ?? String(value);
    if (key.startsWith("providers.")) return [value.displayName, value.enabled ? t("on", "włączony") : t("off", "wyłączony"),
      value.accentColor, value.customModels?.length && t("models: ", "modele: ") + value.customModels
        .map(model => typeof model === "string" ? model : model.name ?? model.slug).join(", "),
      value.autoCompactWindow && t("compacts at ", "kompaktuje przy ") + value.autoCompactWindow].filter(Boolean).join(" · ");
    if (value.model) return value.model;
    return Object.values(value).filter(part => typeof part === "string" && part).join(" · ") || count(Object.keys(value).length);
  }
  return differences.map(({ key, shared, local }) => {
    const id = key.startsWith("providers.") && key.slice(10);
    const row = { name: id ? t("Provider ", "Dostawca ") + (local?.displayName ?? shared?.displayName ?? id) : names[key] ?? key,
      shared: text(key, shared), local: text(key, local) };
    // A field without words of its own here must not look like no difference at all.
    return row.shared === row.local ? { ...row, shared: t("different", "inaczej"), local: t("different", "inaczej") } : row;
  });
}

const reasons = {
  home: t("Connect this computer to your Tet home first.", "Najpierw połącz ten komputer z domem Teta."),
  owner: t("Only the owner of this computer’s Seszat can share its settings.",
    "Ustawienia może udostępniać tylko właściciel Seszata na tym komputerze."),
};

function statusText({ state, reason, pending }) {
  switch (state) {
    case "unavailable": return reasons[reason] ?? "";
    case "service": return t("This computer shares them through a separate service. To move it here, run on it: nostreka-ai settings-sync off. Then restart Nostreka AI there and turn this on.",
      "Ten komputer wymienia je przez osobną usługę. Żeby go przenieść, uruchom na nim: nostreka-ai settings-sync off. Potem zrestartuj tam Nostreka AI i włącz to tutaj.");
    case "joining": return t("Joining your other computers…", "Dołączanie do pozostałych komputerów…");
    case "waiting": return t("Waiting for your Tet home. It has to be online and sync Rules, Skills and Tasks with this computer.",
      "Oczekiwanie na dom Teta. Musi być online i synchronizować z tym komputerem Zasady, Umiejętności i Zadania.");
    case "refused": return t("Your computers now use another Tet home. Turn this off and on again to join them.",
      "Twoje komputery korzystają teraz z innego domu Teta. Wyłącz to i włącz ponownie, żeby do nich dołączyć.");
    case "sharing": return pending ? t("Changes waiting to be sent: ", "Zmiany czekające na wysłanie: ") + pending.toLocaleString(locale)
      : t("Shared with your other computers.", "Wspólne z pozostałymi komputerami.");
    default: return "";
  }
}

/** The switch for settings that a computer shares with the person's other computers. */
export function settingsSync({ call, methods, signal }) {
  const supported = methods.includes("settingsSync.set");
  const input = Object.assign(el("input"), { type: "checkbox", disabled: true });
  input.setAttribute("role", "switch");
  const status = el("p"), choice = el("div");
  status.setAttribute("role", "status");
  const section = el("section", "settings-sync", el("h2", "", t("Shared settings", "Wspólne ustawienia")),
    supported ? el("label", "choice role-switch", el("span", "", t("Share with my other computers", "Wspólne z moimi komputerami"),
      el("small", "", t("Providers with their names, colors and models, Seszat shortcuts, and preferences for worktrees and generated titles. Sign-ins, paths, permissions and models for Auto stay on each computer.",
        "Dostawcy z nazwami, kolorami i modelami, skróty Seszata oraz preferencje worktree i generowanych tytułów. Logowania, ścieżki, uprawnienia i modele dla Auto zostają na każdym komputerze."))), input)
      : el("p", "", t("Update Nostreka AI on this computer to share its settings with your other computers.",
        "Zaktualizuj Nostreka AI na tym komputerze, żeby jego ustawienia były wspólne z pozostałymi.")),
    status, choice);
  let timer, shown, latest = 0;

  function show(value) {
    const { state, differences } = shown = value;
    section.hidden = state === "unavailable" && value.reason === "tetOnly";
    input.checked = !["off", "unavailable", "service"].includes(state);
    input.disabled = ["unavailable", "service"].includes(state);
    status.className = "";
    status.textContent = statusText(value);
    choice.replaceChildren();
    choice.className = "";
    if (state === "differs") {
      choice.className = "box";
      const pick = (use, label) => {
        const control = el("button", "", label);
        control.type = "button";
        control.addEventListener("click", () => change({ on: true, use }));
        return control;
      };
      choice.append(el("h3", "", t("Which settings to keep?", "Które ustawienia zachować?")),
        el("p", "", t("These differ from your other computers. Nothing changes until you choose.",
          "Te różnią się od pozostałych komputerów. Dopóki nie wybierzesz, nic się nie zmieni.")),
        el("ul", "storage-list", ...differenceRows(differences).map(row => el("li", "", el("strong", "", row.name),
          el("small", "", t("Other computers: ", "Pozostałe komputery: ") + row.shared),
          el("small", "", t("This computer: ", "Ten komputer: ") + row.local)))),
        el("div", "actions", pick("shared", t("Use the other computers’", "Weź z pozostałych komputerów")),
          pick("local", t("Use this computer’s", "Zostaw z tego komputera"))));
    }
    // Seszat joins on its own a moment after the choice, and a home can come back.
    clearTimeout(timer);
    if (["joining", "waiting"].includes(state) && !signal.aborted) timer = setTimeout(() => load().catch(() => {}), 5000);
  }

  async function load() {
    if (!supported) return;
    const read = ++latest;
    const value = await call("settingsSync.state", {});
    if (!signal.aborted && read === latest) show(value);
  }

  async function change(request) {
    const read = ++latest;
    clearTimeout(timer);
    input.disabled = true;
    choice.inert = true;
    status.className = "";
    status.textContent = t("Saving…", "Zapisuję…");
    try {
      const value = await call("settingsSync.set", request);
      if (!signal.aborted && read === latest) show(value);
    } catch {
      if (signal.aborted) return;
      // Without an answer the last known state comes back, so the person can try again.
      await load().catch(() => { if (!signal.aborted) show(shown); });
      if (signal.aborted) return;
      status.className = "error";
      status.textContent = t("Couldn’t save. Check the connection and try again.", "Nie udało się zapisać. Sprawdź połączenie i spróbuj ponownie.");
    } finally { choice.inert = false; }
  }
  input.addEventListener("change", () => change({ on: input.checked }));
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  return { section, load };
}
