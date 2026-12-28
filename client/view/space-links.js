// SPDX-License-Identifier: MPL-2.0
import { button, date, dialog, el, field, hostError, request, t } from "./ui.js";
import { sizeLabel } from "./size-label.js";

const HOUR = 60 * 60 * 1000, DAY = 24 * HOUR;
const durations = [[HOUR, t("1 hour", "1 godzinę")], [DAY, t("1 day", "1 dzień")], [7 * DAY, t("7 days", "7 dni")], [30 * DAY, t("30 days", "30 dni")]];

function address({ url }, style) {
  const input = field(t("Link", "Link"), false, url);
  input.readOnly = true;
  input.className = "grow";
  input.onfocus = () => input.select();
  const copy = button(t("Copy", "Kopiuj"), async () => {
    try {
      await navigator.clipboard.writeText(url);
      copy.lastChild.textContent = t("Copied", "Skopiowano");
    } catch { input.focus(); }
  }, style);
  return el("div", "row", input, copy);
}

const until = link => t("Works until ", "Działa do ") + date(link.expires);

export function createLink(entry) {
  const receive = entry.kind === "directory";
  const lasts = el("select");
  lasts.append(...durations.map(([ms, label]) => new Option(label, ms)));
  lasts.value = 7 * DAY;
  const body = el("div", "stack",
    el("p", "", receive ? t(`Anyone with the link can add files to “${entry.name}”. They can’t see what is there or replace anything.`,
      `Każdy, kto ma link, doda pliki do folderu „${entry.name}”. Nie zobaczy jego zawartości i niczego nie zastąpi.`) :
      t(`Anyone with the link can download “${entry.name}”. They can’t see other files or conversations.`,
        `Każdy, kto ma link, pobierze plik „${entry.name}”. Nie zobaczy innych plików ani rozmów.`)),
    receive && el("small", "", t("Up to 2 GB per file and 10 GB in total.", "Do 2 GB na plik i 10 GB łącznie.")),
    el("label", "stack", t("How long it works", "Jak długo działa"), lasts),
    el("div", "row end", button(t("Create link", "Utwórz link"), async () => {
      const link = await request("spaceFilesCreateLink", { path: entry.path, receive, expires: Date.now() + Number(lasts.value) });
      body.replaceChildren(address(link, "primary"), el("small", "", until(link) + ". " +
        t("You can withdraw it earlier in Links.", "Możesz go cofnąć wcześniej w Linkach.")));
      body.querySelector(".primary").focus();
    }, "primary")));
  dialog(receive ? t("Receive files by link", "Zbieraj pliki przez link") : t("Share by link", "Udostępnij przez link"), body);
}

export function showLinks(space) {
  const list = el("div", "stack", el("p", "muted", t("Loading…", "Wczytywanie…")));
  dialog(t("Links", "Linki"), list);
  function used({ receive, files, bytes }) {
    if (receive) return t("Files received: ", "Odebrane pliki: ") + files + (bytes ? " · " + sizeLabel(bytes) : "");
    return t("Downloads: ", "Pobrania: ") + files;
  }
  async function load() {
    try {
      const { links, online } = await request("spaceFilesLinks");
      if (!list.isConnected) return;
      list.replaceChildren(...links.map(link => el("div", "stack",
        el("div", "row", el("div", "grow", el("strong", "", link.path || space.name),
          el("small", "", (link.receive ? t("Receives files", "Zbiera pliki") : t("Download", "Do pobrania")) + " · " + until(link) + " · " + used(link))),
        button(t("Withdraw link", "Cofnij link"), async () => {
          await request("spaceFilesWithdrawLink", { link: link.id });
          await load();
        }, "danger")), link.url && address(link, "secondary"))));
      if (!links.length) list.append(el("p", "muted", t("No active links. Create one from the options of a file or folder.",
        "Brak aktywnych linków. Utworzysz je w opcjach pliku lub folderu.")));
      else if (!online) list.prepend(el("p", "warning", t("The computer with these files isn’t connected to Connect, so the links don’t work now.",
        "Komputer z tymi plikami nie ma połączenia z Connect, więc linki teraz nie działają.")));
    } catch (error) {
      if (error.name !== "AbortError" && list.isConnected) list.replaceChildren(el("p", "warning", hostError(error.message)));
    }
  }
  void load();
}
