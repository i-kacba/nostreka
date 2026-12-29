// SPDX-License-Identifier: MPL-2.0
import { Connect } from "./connect.mjs";
import { askedWords, button, el, formatMoveCode, notice, passphraseField, phraseUnchecked, qrSvg, relTime, suggestPhrase, t, untilDate } from "./ui.js";
import { browserSlot, claimTemporaryTab, clearTemporaryTab, forgetDevice, loadDevice, replaceDevice, saveDevice, signInSlot } from "./profile.js";

const service = document.querySelector('meta[name="public-service"]')?.content;

function browserName() {
  const ua = navigator.userAgent;
  const browser = /Edg(e|A|iOS)?\//.test(ua) ? "Edge" : /Firefox|FxiOS/.test(ua) ? "Firefox"
    : /OPR\//.test(ua) ? "Opera" : /Chrome|CriOS/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "Web";
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) || /Macintosh/.test(ua) && navigator.maxTouchPoints > 1 ? "iPad"
    : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Macintosh/.test(ua) ? "macOS"
    : /CrOS/.test(ua) ? "ChromeOS" : /Linux/.test(ua) ? "Linux" : "";
  return os ? browser + " · " + os : browser;
}

function signIn(gate, signal) {
  const error = el("p", "warning");
  error.role = "alert";
  const start = button(t("Sign in", "Zaloguj się"), async () => {
    error.textContent = "";
    let client;
    try {
      if (localStorage.getItem(browserSlot)) return location.reload();
      client = await Connect.begin(location.origin, browserName(), signal);
      await saveDevice(client, false, signal);
      location.replace("/login?app");
    } catch {
      if (client) void client.cancel().catch(() => {});
      error.textContent = client
        ? t("Allow this site to store data in your browser and try again.",
          "Zezwól tej stronie na zapis danych w przeglądarce i spróbuj ponownie.")
        : t("Couldn’t reach Connect. Please try again.", "Nie udało się połączyć z Connect. Spróbuj ponownie.");
    }
  }, "primary");
  gate(t("Open your threads", "Otwórz swoje wątki"), service
    ? t("Kacper Bąk runs this free alpha. Connect receives this browser’s public key. Clerk uses cookies and device data for sign-in and abuse prevention.",
      "Bezpłatną wersję alfa prowadzi Kacper Bąk. Connect otrzyma klucz publiczny przeglądarki. Clerk używa ciasteczek i danych urządzenia do logowania i wykrywania nadużyć.")
    : t("Sign in and unlock Fleet in this tab.", "Zaloguj się i odblokuj Fleet w tej karcie."),
    start, error);
  return null;
}

function isHostDevice(d) {
  return d.operator || ["host", "storage", "browser-host"].includes(d.kind);
}

function deviceKindLabel(d) {
  if (d.kind === "browser-host" || (d.operator && d.services?.includes("browser"))) return t("Remote browser", "Zdalna przeglądarka");
  if (d.kind === "storage") return t("Storage", "Dysk");
  if (d.kind === "host" || d.operator) return t("Computer with agents", "Komputer z agentami");
  if (d.kind === "mobile") return t("Phone", "Telefon");
  if (d.kind === "session") return t("Phone or web browser", "Telefon lub przeglądarka");
  if (d.session) return t("Web browser", "Przeglądarka");
  return t("Nostreka on a computer", "Nostreka na komputerze");
}

function pickRow(title, subtitle, action, href) {
  const body = [
    el("span", "fleet-pick-text", el("strong", "", title), subtitle && el("small", "muted", subtitle)),
    Object.assign(el("span", "muted", "›"), { ariaHidden: "true" }),
  ];
  if (href) {
    return Object.assign(el("a", "fleet-pick", ...body), { href, target: "_blank", rel: "noopener noreferrer" });
  }
  const node = el("button", "fleet-pick", ...body);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}

async function chooseAccess(gate, client, initialStatus, signal) {
  const kind = await client.phraseKind(signal).catch(() => "own");
  signal.throwIfAborted();
  const cancel = button(t("Cancel", "Anuluj"), () => {
    client.lock();
    void client.cancel().catch(() => {});
    void forgetDevice(client.id, false);
    location.replace("/app/");
  });
  const field = passphraseField({ submit: () => form.requestSubmit(), manager: true });
  field.show(kind);
  const error = el("p", "warning");
  error.role = "alert";
  const ready = Promise.withResolvers();
  let qrAbort = null;
  let moveAbort = null;
  let blockAbort = null;
  let draftPhrase = "";
  let draftOwn = false;
  let pickedDevice = null;
  function stopPolls() {
    qrAbort?.abort();
    qrAbort = null;
    moveAbort?.abort();
    moveAbort = null;
    blockAbort?.abort();
    blockAbort = null;
  }
  signal.addEventListener("abort", () => {
    stopPolls();
    field.clear();
    draftPhrase = "";
    ready.reject(signal.reason);
  }, { once: true });
  const unlock = el("button", "primary", t("Unlock Fleet", "Odblokuj Flotę"));
  const form = el("form", "stack", field.node,
    el("small", "muted", t("This isn’t your account password.", "To nie jest hasło do konta.")), error, unlock);
  function showRemember(recipient, fromPhone = false, { newClient = null, restored = false } = {}) {
    stopPolls();
    function allow(trusted) {
      gate(t("Connecting…", "Łączenie…"), "");
      ready.resolve({ recipient, trusted, fromPhone, newClient, restored });
    }
    const scope = el("ul", "scope-list",
      el("li", "", t("open Tet and your threads, start agents and edit Space files",
        "otwierać Teta i wątki, uruchamiać agentów i edytować pliki Spaces")),
      el("li", "", t("change computer settings, install providers and run MCP servers",
        "zmieniać ustawienia komputerów, instalować dostawców i uruchamiać serwery MCP")),
      el("li", "", t("edit your Rules & Skills. Those edits keep guiding agents after you lock this browser.",
        "edytować Twoje Zasady i umiejętności. Te zmiany nadal kierują agentami po zablokowaniu przeglądarki.")));
    const notes = el("p", "muted",
      t("Changing who has access asks for your passphrase again after 30 minutes. To end access, use Account → Lock. From another device, use Fleet → Sessions → Log out.",
        "Zmiana uprawnień wymaga ponownego wpisania frazy po 30 minutach. Żeby zakończyć dostęp, użyj Konto → Zablokuj. Z innego urządzenia użyj Flota → Sesje → Wyloguj."));
    const remember = button(t("Remember this browser", "Zapamiętaj tę przeglądarkę"), () => allow(true), "secondary");
    const temp = button(t("Don’t remember", "Nie zapamiętuj"), () => allow(false), "secondary");
    gate(t("Remember this browser?", "Zapamiętać tę przeglądarkę?"),
      t("With access, anyone using this browser can:", "Z dostępem każdy użytkownik tej przeglądarki może:"),
      scope, notes,
      remember, el("small", "muted", t("Works across tabs and restarts. Ends after 30 days without use.",
        "Działa między kartami i restartami. Wygasa po 30 dniach bezczynności.")),
      temp, el("small", "muted", t("Same access, only in this tab. On a shared computer, choose this and close the tab when done.",
        "Ten sam dostęp, tylko w tej karcie. Na wspólnym komputerze wybierz to i zamknij kartę po pracy.")),
      ...(newClient ? [] : [cancel]));
    const heading = document.getElementById("heading");
    if (heading) {
      heading.tabIndex = -1;
      heading.focus();
    }
  }
  form.onsubmit = async event => {
    event.preventDefault();
    if (unlock.disabled) return;
    error.textContent = field.problem;
    if (error.textContent) return field.focus();
    const { value } = field;
    unlock.disabled = field.disabled = true;
    try {
      const { recipient } = await client.unlockFleet(value, signal);
      signal.throwIfAborted();
      field.clear();
      showRemember(recipient, false);
    } catch (e) {
      if (e.status !== 403 || e.code === "unauthorized") return ready.reject(e);
      error.textContent = field.wrong;
      unlock.disabled = field.disabled = false;
      field.focus();
    }
  };
  function showPassphrase() {
    stopPolls();
    gate(t("Unlock Fleet", "Odblokuj Flotę"),
      t("Your passphrase stays here. You can remember access on this browser in the next step.",
        "Fraza zostaje w tej karcie. W następnym kroku możesz zapamiętać dostęp w tej przeglądarce."), form,
      button(t("Use your phone", "Użyj telefonu"), showQr, "secondary"),
      button(t("I don’t have my passphrase", "Nie mam frazy"), showLost), cancel);
    field.focus();
  }
  function showLost() {
    stopPolls();
    const blockable = Array.isArray(initialStatus?.blockDevices)
      ? initialStatus.blockDevices.filter(d => !d.blocked && d.id !== client.id)
      : null;
    const list = el("div", "fleet-rows",
      pickRow(t("A device", "Urządzenie"), t("Block it without the passphrase", "Zablokujesz je bez frazy"),
        blockable ? () => showDeviceList(blockable) : null,
        blockable ? null : "/login"),
      pickRow(t("My passphrase", "Fraza"), t("Set a new one", "Ustawisz nową"), showLostPhrase),
      pickRow(t("All my devices", "Wszystkie urządzenia"), t("Unlock Fleet with the passphrase", "Odblokujesz Flotę frazą"), showPassphrase));
    const oldFleet = initialStatus?.oldFleets?.[0];
    gate(t("What did you lose?", "Co zginęło?"), "", list,
      ...(oldFleet ? [button(t("Restore the old Fleet", "Przywróć starą Flotę"), () => showRestore(oldFleet), "secondary")] : []),
      cancel);
  }
  function showDeviceList(devices) {
    const rows = devices.length
      ? el("div", "fleet-rows", ...devices.map(d => {
        const label = deviceKindLabel(d);
        const seen = d.online ? "Online" : d.lastUsed ? t("Last seen ", "Ostatnio ") + relTime(d.lastUsed) : "Offline";
        const sub = [seen, "ID " + d.id.slice(0, 4).toUpperCase(), d.old && t("Old Fleet", "Stara Flota")].filter(Boolean).join(", ");
        return pickRow(label, sub, () => showDevAsk(d, devices));
      }))
      : el("p", "muted", t("No other devices in Fleet.", "Brak innych urządzeń we Flocie."));
    gate(t("Which device?", "Które urządzenie?"), "", rows,
      el("small", "muted", t("Unlock Fleet to see the names.", "Nazwy zobaczysz po odblokowaniu Floty.")),
      button(t("Back", "Wróć"), showLost, "secondary"));
  }
  function deviceLabelForAsk(d) {
    const base = `${deviceKindLabel(d)} (${d.id.slice(0, 4).toUpperCase()})`;
    return base.replace(/^Komputer/, "komputer").replace(/^Telefon/, "telefon");
  }
  function showDevAsk(d, devices) {
    stopPolls();
    pickedDevice = d;
    const label = `${deviceKindLabel(d)} (${d.id.slice(0, 4).toUpperCase()})`;
    const statusLine = el("p", "muted");
    statusLine.role = "status";
    statusLine.hidden = true;
    let polling = false;
    function startBlockPoll() {
      if (polling) return;
      polling = true;
      const attempt = new AbortController();
      blockAbort = attempt;
      const stop = AbortSignal.any([signal, attempt.signal]);
      let wake = null;
      const onVis = () => { if (!document.hidden) wake?.(); };
      document.addEventListener("visibilitychange", onVis, { signal: stop });
      (async () => {
        while (!stop.aborted) {
          await new Promise(resolve => {
            const timer = setTimeout(() => { wake = null; resolve(); }, 2000);
            wake = () => { clearTimeout(timer); wake = null; resolve(); };
            stop.addEventListener("abort", () => { clearTimeout(timer); wake = null; resolve(); }, { once: true });
          });
          if (stop.aborted) return;
          try {
            const st = await client.status(stop, { summary: 1 });
            if (stop.aborted) return;
            if (!Array.isArray(st?.blockDevices)) continue;
            initialStatus.blockDevices = st.blockDevices;
            const row = st.blockDevices.find(x => x.id === d.id);
            if (!row || row.blocked === true) {
              attempt.abort();
              showBlocked(d, st.blockDevices.filter(x => !x.blocked && x.id !== client.id));
              return;
            }
          } catch {
            // A failed poll never counts as blocked.
          }
        }
      })();
    }
    gate(t(`Block ${label}?`, `Zablokować ${deviceLabelForAsk(d)}?`),
      t("This device will lose access to Fleet, Tet and your computers. Data on its disk will stay.",
        "To urządzenie straci dostęp do Floty, Teta i Twoich komputerów. Dane na jego dysku zostaną."),
      statusLine,
      button(t("Block", "Zablokuj"), () => {
        window.open(location.origin + "/login#block=" + d.id, "_blank", "noopener,noreferrer");
        statusLine.textContent = t("Confirm the block on the page that opened.", "Potwierdź blokadę na otwartej stronie.");
        statusLine.hidden = false;
        startBlockPoll();
      }, "primary"),
      button(t("Back", "Wróć"), () => {
        stopPolls();
        const latest = Array.isArray(initialStatus?.blockDevices)
          ? initialStatus.blockDevices.filter(x => !x.blocked && x.id !== client.id)
          : devices;
        showDeviceList(latest);
      }, "secondary"));
  }
  function showBlocked(d, devices) {
    const label = `${deviceKindLabel(d)} (${d.id.slice(0, 4).toUpperCase()})`;
    const hasOfflineHost = devices.some(x => isHostDevice(x) && !x.online && x.id !== d.id);
    const note = isHostDevice(d) ? el("div", "fleet-note stack",
      el("strong", "", t("Sign it out of other services", "Wyloguj go z innych usług")),
      el("p", "", t("Agents may have left sign-ins to GitHub, model providers and other services on it. This block doesn’t cover them.",
        "Agenci mogli zostawić na nim loginy do GitHuba, dostawców modeli i innych usług. Ta blokada ich nie obejmuje."))) : null;
    const leakBox = el("div", "fleet-box stack",
      el("div", "",
        el("strong", "", t("Was your Fleet passphrase on it?", "Czy była na nim fraza Floty?")),
        el("small", "muted", t("In a note or a photo, for example.", "Na przykład w notatce lub na zdjęciu."))),
      el("div", "actions",
        button(t("No", "Nie"), showPassphrase, "secondary"),
        initialStatus?.newFleet === 1 && button(t("Yes, or not sure", "Tak lub nie wiem"), () => showFresh(true), "secondary")));
    gate(t(`Blocked: ${label}`, `Zablokowano: ${label}`),
      hasOfflineHost ? t("One of your computers is offline. It will block this device when it reconnects.",
        "Jeden z Twoich komputerów jest offline. Zablokuje to urządzenie, gdy się połączy.") : "",
      ...(note ? [note] : []),
      leakBox,
      el("small", "muted", t("If you find the device, unblock it with your passphrase.",
        "Jeśli urządzenie się znajdzie, odblokujesz je frazą.")));
  }
  function showLostPhrase() {
    stopPolls();
    const steps = el("ol", "fleet-todo",
      el("li", "", t("On the phone, open Settings → Fleet.", "Otwórz w nim Ustawienia → Flota.")),
      el("li", "", t("Choose ", "Wybierz "), el("strong", "", t("Set a new passphrase", "Ustaw nową frazę")), "."));
    gate(t("Set a new passphrase on your phone", "Ustaw nową frazę telefonem"),
      t("You need a phone with Face ID or fingerprint turned on for Fleet.",
        "Potrzebujesz telefonu z włączonym Face ID lub odciskiem palca dla Floty."),
      steps,
      ...(initialStatus?.newFleet === 1 ? [button(t("I don’t have such a phone", "Nie mam takiego telefonu"), () => showFresh(false), "secondary")] : []),
      button(t("Back", "Wróć"), showLost), cancel);
  }
  function showFresh(leak = false) {
    stopPolls();
    const until = untilDate(Date.now() + 30 * 86_400_000);
    const steps = el("ol", "fleet-todo",
      el("li", "", t("Save a new passphrase.", "Zapisz nową frazę.")),
      el("li", "", t("Enter a code at each computer with agents.", "Wpisz kod przy każdym komputerze z agentami.")));
    const contactsNote = el("p", "muted",
      t("Contacts with other people's Tets have to be confirmed again on both sides.",
        "Kontakty z Tetami innych osób trzeba będzie potwierdzić ponownie po obu stronach."));
    const sub = el("p", "muted", leak
      ? t("Move your computers right away. Until then, the old passphrase works on them.",
        "Przenieś komputery od razu. Do tego czasu działa na nich stara fraza.")
      : t(`Computers work as before until you move them. If you find the old passphrase, you can restore the old Fleet until ${until}.`,
        `Do czasu przeniesienia komputery działają jak dotąd. Jeśli znajdziesz starą frazę, do ${until} przywrócisz nią starą Flotę.`));
    gate(t("Start a new Fleet", "Załóż nową Flotę"),
      leak ? t("Whoever knows your passphrase may already have the key to your Fleet. Changing the passphrase won’t revoke it.",
        "Kto zna Twoją frazę, może mieć już klucz do Floty. Zmiana frazy go nie unieważni.")
        : t("You can’t open the old Fleet without its passphrase. Conversations and files stay on your computers.",
          "Bez frazy nie otworzysz starej Floty. Rozmowy i pliki zostaną na Twoich komputerach."),
      steps, contactsNote, sub,
      button(t("Start a new Fleet", "Załóż nową Flotę"), () => {
        draftPhrase = suggestPhrase();
        draftOwn = false;
        showSave(leak);
      }, "primary"),
      button(t("Back", "Wróć"), () => leak && pickedDevice
        ? showBlocked(pickedDevice, (initialStatus?.blockDevices ?? []).filter(d => !d.blocked && d.id !== client.id))
        : showLost()));
  }
  function showSave(leak = false) {
    const words = el("ol", "fleet-words", ...draftPhrase.split(" ").map((word, i) =>
      el("li", "", el("span", "", String(i + 1)), word)));
    words.translate = false;
    const copyBtn = button(t("Copy", "Kopiuj"), () => {
      navigator.clipboard?.writeText(draftPhrase).catch(() => {});
      copyBtn.textContent = t("Copied", "Skopiowano");
    }, "secondary");
    gate(t("Save your new passphrase", "Zapisz nową frazę"),
      t("You’ll need it to open Fleet on a new device. We can’t recover it.",
        "Otworzysz nią Flotę na nowym urządzeniu. Nie możemy jej odzyskać."),
      words,
      button(t("I’ve saved it", "Mam ją zapisaną"), () => showCheck(leak), "primary"),
      copyBtn,
      button(t("Use your own", "Użyj własnej"), () => showOwn(leak), "secondary"),
      button(t("Back", "Wróć"), () => showFresh(leak)));
  }
  function showOwn(leak = false) {
    const ownField = passphraseField({ submit: () => ownForm.requestSubmit(), title: t("Fleet passphrase", "Fraza Floty") });
    ownField.show("own");
    const ownErr = el("p", "warning");
    ownErr.role = "alert";
    const submit = el("button", "primary", t("Continue", "Dalej"));
    const ownForm = el("form", "stack", ownField.node, ownErr, submit);
    ownForm.onsubmit = event => {
      event.preventDefault();
      const v = ownField.value.trim();
      if (v.length < 15) {
        ownErr.textContent = t(`Too short. Characters missing: ${15 - v.length}.`, `Za krótka. Brakujące znaki: ${15 - v.length}.`);
        return ownField.focus();
      }
      draftPhrase = v;
      draftOwn = true;
      ownField.clear();
      showCheck(leak);
    };
    gate(t("Your own passphrase", "Własna fraza"),
      t("At least 15 characters. Don’t reuse a password.", "Co najmniej 15 znaków. Nie używaj hasła z innego miejsca."),
      ownForm,
      button(t("Use six words", "Użyj sześciu słów"), () => {
        draftPhrase = suggestPhrase();
        draftOwn = false;
        showSave(leak);
      }, "secondary"));
    ownField.focus();
  }
  function showCheck(leak = false) {
    const ask = draftOwn ? null : askedWords();
    const checkField = passphraseField({ submit: () => checkForm.requestSubmit(), title: t("Fleet passphrase", "Fraza Floty") });
    if (draftOwn) checkField.show("own");
    else checkField.show("words", ask);
    const checkErr = el("p", "warning");
    checkErr.role = "alert";
    const submit = el("button", "primary", t("Start a new Fleet", "Załóż nową Flotę"));
    const checkForm = el("form", "stack", checkField.node, checkErr, submit);
    checkForm.onsubmit = async event => {
      event.preventDefault();
      if (submit.disabled) return;
      checkErr.textContent = checkField.problem;
      if (checkErr.textContent) return checkField.focus();
      const matches = draftOwn
        ? checkField.value.trim() === draftPhrase
        : checkField.value === ask.map(i => draftPhrase.split(" ")[i]).join(" ");
      if (!matches) {
        checkErr.textContent = checkField.wrong;
        return checkField.focus();
      }
      submit.disabled = checkField.disabled = true;
      checkErr.textContent = "";
      try {
        const phrase = draftPhrase;
        const kindUsed = draftOwn ? "own" : "words";
        const next = await client.startNewFleet(phrase, kindUsed, {
          session: "web",
          save: created => replaceDevice(created, false, client.id, signal),
        }, signal);
        signal.throwIfAborted();
        const code = await next.showMoveCode(phrase, signal);
        signal.throwIfAborted();
        draftPhrase = "";
        checkField.clear();
        showHosts(next, code);
      } catch (e) {
        if (signal.aborted) return;
        if (e.code === "revoked" || e.status === 401) return ready.reject(e);
        checkErr.textContent = e.status === 426
          ? t("Update Nostreka on this computer first.", "Najpierw zaktualizuj Nostrekę na tym komputerze.")
          : phraseUnchecked;
        submit.disabled = checkField.disabled = false;
        checkField.focus();
      }
    };
    gate(draftOwn ? t("Repeat your passphrase", "Powtórz frazę") : t("Check your copy", "Sprawdź zapis"),
      draftOwn ? t("Enter it from your saved copy.", "Wpisz ją ze swojego zapisu.")
        : t("Enter two words from your saved copy.", "Wpisz dwa słowa ze swojego zapisu."),
      checkForm,
      button(draftOwn ? t("Back", "Wróć") : t("Show passphrase", "Pokaż frazę"),
        () => draftOwn ? showOwn(leak) : showSave(leak), "secondary"));
    checkField.focus();
  }
  function showHosts(next, initialCode) {
    stopPolls();
    const attempt = new AbortController();
    moveAbort = attempt;
    const stop = AbortSignal.any([signal, attempt.signal]);
    const moved = new Map();
    let code = initialCode;
    let expired = false;
    const codeBox = el("div", "fleet-move-code");
    const newCodeWrap = el("div", "stack");
    const movedBox = el("div", "stack");
    const moveErr = el("p", "warning");
    moveErr.role = "alert";
    const reauthBox = el("div", "stack");

    function drawCode() {
      codeBox.hidden = !code || expired;
      codeBox.textContent = formatMoveCode(code);
      newCodeWrap.replaceChildren();
      if (!code && !expired) {
        newCodeWrap.append(button(t("Show a new code", "Pokaż nowy kod"), () => {
          try {
            code = next.nextMoveCode();
            drawCode();
          } catch {
            expired = true;
            drawReauth();
          }
        }, "primary"));
      }
    }
    function drawMoved() {
      movedBox.replaceChildren();
      if (!moved.size) {
        movedBox.append(el("small", "muted", t("Computers you move will appear here.", "Przeniesione komputery pojawią się tutaj.")));
        return;
      }
      movedBox.append(el("div", "fleet-rows", ...[...moved.values()].map(m =>
        el("div", "fleet-row-item",
          el("span", "", el("strong", "", m.name), el("small", "fleet-ok", t("Moved", "Przeniesiony")))))));
    }
    function drawReauth() {
      drawCode();
      reauthBox.replaceChildren();
      if (!expired) return;
      const reField = passphraseField({ submit: () => reForm.requestSubmit(), title: t("Fleet passphrase", "Fraza Floty") });
      reField.show(draftOwn ? "own" : "words");
      const reBtn = el("button", "primary", t("Continue", "Dalej"));
      const reForm = el("form", "stack", reField.node, reBtn);
      reForm.onsubmit = async event => {
        event.preventDefault();
        if (reBtn.disabled) return;
        moveErr.textContent = reField.problem;
        if (moveErr.textContent) return reField.focus();
        reBtn.disabled = reField.disabled = true;
        try {
          code = await next.showMoveCode(reField.value, stop);
          reField.clear();
          expired = false;
          moveErr.textContent = "";
          reauthBox.replaceChildren();
          drawCode();
          startLoop();
        } catch (e) {
          if (stop.aborted) return;
          moveErr.textContent = e.status === 403 ? reField.wrong : phraseUnchecked;
          reBtn.disabled = reField.disabled = false;
          reField.focus();
        }
      };
      reauthBox.append(reForm);
      reField.focus();
    }
    let looping = false;
    function startLoop() {
      if (looping) return;
      looping = true;
      (async () => {
        try {
          while (!stop.aborted && !expired) {
            try {
              const res = await next.checkMoves(stop);
              if (stop.aborted) return;
              if (res.code !== code) {
                code = res.code;
                drawCode();
              }
              if (res.moved?.length) {
                for (const m of res.moved) moved.set(m.id, m);
                drawMoved();
                void saveDevice(next, false, signal, true).catch(() => {});
              }
              moveErr.textContent = "";
            } catch (e) {
              if (stop.aborted) return;
              if (e.code === "passphrase") {
                expired = true;
                drawReauth();
                return;
              }
              if (e.code === "revoked" || e.status === 401) {
                ready.reject(e);
                return;
              }
              moveErr.textContent = t("Waiting for connection…", "Czekam na połączenie…");
            }
            await new Promise(resolve => {
              const timer = setTimeout(resolve, 1500);
              stop.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
            });
          }
        } finally {
          looping = false;
        }
      })();
    }
    drawCode();
    drawMoved();
    gate(t("Move your computers", "Przenieś komputery"),
      t("On each computer with agents, open Nostreka and enter this code:",
        "Na każdym komputerze z agentami otwórz Nostrekę i wpisz kod:"),
      codeBox, newCodeWrap, reauthBox,
      el("p", "muted", t("On a server, run this over SSH:", "Na serwerze uruchom przez SSH:")),
      el("code", "fleet-code", "nostreka-ai connect move"),
      movedBox, moveErr,
      button(t("Finish later", "Dokończ później"), () => {
        attempt.abort();
        next.hideMoveCode();
        showRemember(next.id, false, { newClient: next, restored: true });
      }, "secondary"));
    startLoop();
  }
  function showRestore(oldFleet) {
    stopPolls();
    const attempt = new AbortController();
    qrAbort = attempt;
    const stop = AbortSignal.any([signal, attempt.signal]);
    const rField = passphraseField({ submit: () => rForm.requestSubmit(), title: t("Old Fleet passphrase", "Fraza starej Floty") });
    const rErr = el("p", "warning");
    rErr.role = "alert";
    const submit = el("button", "primary", t("Restore", "Przywróć"));
    const rForm = el("form", "stack", rField.node, rErr, submit);
    void client.phraseKind(stop, undefined, oldFleet.id).then(k => {
      if (stop.aborted) return;
      rField.show(k);
      rField.focus();
    }).catch(() => {
      if (stop.aborted) return;
      rField.show("own");
      rField.focus();
    });
    rForm.onsubmit = async event => {
      event.preventDefault();
      if (submit.disabled) return;
      rErr.textContent = rField.problem;
      if (rErr.textContent) return rField.focus();
      submit.disabled = rField.disabled = true;
      rErr.textContent = "";
      try {
        const next = await client.restoreFleet(rField.value, oldFleet.id, {
          session: "web",
          save: created => replaceDevice(created, false, client.id, signal),
        }, signal);
        signal.throwIfAborted();
        rField.clear();
        showRemember(next.id, false, { newClient: next, restored: true });
      } catch (e) {
        if (signal.aborted) return;
        if (e.code === "revoked" || e.status === 401) return ready.reject(e);
        rErr.textContent = e.status === 403 ? rField.wrong : phraseUnchecked;
        submit.disabled = rField.disabled = false;
        rField.focus();
      }
    };
    gate(t("Restore the old Fleet", "Przywróć starą Flotę"),
      t("Its devices come back too. Computers you moved to the new one have to be moved back.",
        "Wrócą też jej urządzenia. Komputery przeniesione do nowej trzeba przenieść z powrotem."),
      rForm,
      button(t("Cancel", "Anuluj"), showLost, "secondary"));
    rField.focus();
  }
  function showQr() {
    stopPolls();
    const attempt = new AbortController();
    qrAbort = attempt;
    const stop = AbortSignal.any([signal, attempt.signal]);
    const { nonce, payload } = client.createPhoneAddRequest({ web: true });
    const qrError = el("p", "warning");
    qrError.role = "alert";
    const svg = qrSvg(payload, t("QR code to scan with your phone", "Kod QR do zeskanowania telefonem"));
    gate(t("Scan the code with your phone", "Zeskanuj kod telefonem"),
      t("On your phone, open Settings → Fleet → Add a device. Face ID or fingerprint must be on for Fleet.",
        "W telefonie otwórz Ustawienia → Flota → Dodaj urządzenie. Telefon musi mieć włączone Face ID lub odcisk palca dla Floty."),
      svg, qrError,
      button(t("Enter passphrase", "Wpisz frazę"), showPassphrase, "secondary"),
      cancel);
    (async () => {
      while (!stop.aborted) {
        try {
          const st = await client.status(stop, { wait: true });
          if (st.status === "connected" && st.fleetBox) {
            await client.acceptPhoneApproval(st, nonce, { web: true }, stop);
            showRemember(client.id, true);
            return;
          }
        } catch (e) {
          if (stop.aborted) return;
          if (e.code === "revoked" || e.status === 401 || e.status === 403) {
            ready.reject(e);
            return;
          }
          qrError.textContent = t("Waiting for connection…", "Czekam na połączenie…");
        }
        await new Promise(resolve => {
          const timer = setTimeout(resolve, 1500);
          stop.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
        });
      }
    })();
  }
  showPassphrase();
  return ready.promise;
}

export async function leaveDevice(id, trusted, client) {
  // A failed status check may have prevented the portal from starting.
  if (!client) {
    const profile = await loadDevice(id, trusted).catch(() => null);
    if (profile?.hosts && profile.credentials.origin === location.origin) {
      client = await Connect.restore({ ...profile.credentials, web: true }).catch(() => null);
    }
  }
  if (client?.id === id) void client.leaveTab().catch(() => {});
  await forgetDevice(id, trusted);
}

async function finishSignOut() {
  const slot = "nostreka.sign-out";
  const id = localStorage.getItem(slot);
  if (!id) return;
  localStorage.removeItem(slot);
  await leaveDevice(id, true);
}

export async function device(gate, signal) {
  const documents = document.getElementById("documents");
  documents.append(Object.assign(el("a", "", t("Account and lost devices", "Konto i zgubione urządzenia")), { href: "/login" }));
  if (service) {
    const lang = t("en", "pl");
    for (const [label, href] of [
      [t("Terms", "Regulamin"), "/terms." + lang + ".html"],
      [t("Privacy", "Prywatność"), "/privacy." + lang + ".html"],
      [t("Contact", "Kontakt"), "mailto:hello@nostreka.com"],
    ]) {
      const link = el("a", "", label);
      Object.assign(link, { href, target: "_blank", rel: "noopener noreferrer" });
      documents.append(link);
    }
  }
  await finishSignOut();
  signal.throwIfAborted();
  const remembered = localStorage.getItem(browserSlot);
  const id = remembered || sessionStorage.getItem(signInSlot);
  if (!id) return signIn(gate, signal);
  const profile = await loadDevice(id, !!remembered);
  signal.throwIfAborted();
  if (profile?.credentials.origin !== location.origin) {
    await forgetDevice(id, !!remembered);
    return signIn(gate, signal);
  }
  const client = await Connect.restore(profile.hosts ? { ...profile.credentials, web: true } : profile.credentials);
  if (client.id !== id) throw new Error();
  let trusted = !!remembered;
  let approved = false;
  signal.addEventListener("abort", () => client.lock(), { once: true });
  try {
    let hosts = profile.hosts;
    if (hosts) {
      if (!trusted) {
        const claim = await claimTemporaryTab(id, signal);
        signal.throwIfAborted();
        if (!claim.ok) {
          client.lock();
          if (claim.reason === "duplicate") clearTemporaryTab(id);
          else await leaveDevice(id, false, client);
          return signIn(gate, signal);
        }
      }
      await client.resumeWeb(hosts, signal);
    } else {
      const initialStatus = await client.status(signal, { summary: 1 });
      const { status } = initialStatus;
      signal.throwIfAborted();
      if (status !== "pending") {
        await forgetDevice(id, false);
        if (localStorage.getItem(browserSlot)) return location.reload();
        // A lost approval response can leave the pending key paired. It
        // never acquired a saved scope, so a retry must not use that grant.
        if (status === "connected") void client.leaveTab().catch(() => {});
        else void client.cancel().catch(() => {});
        if (status === "first") {
          gate(t("Set up Fleet first", "Najpierw skonfiguruj Fleet"),
            t("Open Tools → Fleet in Nostreka on your computer to get started.",
              "W Nostrece na komputerze otwórz Narzędzia → Fleet i skonfiguruj dostęp."),
            button(t("Try again", "Spróbuj ponownie"), () => location.reload(), "primary"));
          return null;
        }
        return signIn(gate, signal);
      }
      const choice = await chooseAccess(gate, client, initialStatus, signal);
      signal.throwIfAborted();
      if (choice.newClient) {
        const next = choice.newClient;
        signal.addEventListener("abort", () => next.lock(), { once: true });
        if (localStorage.getItem(browserSlot)) {
          void next.leaveTab().catch(() => {});
          await forgetDevice(next.id, false);
          return location.reload();
        }
        if (choice.trusted) {
          await saveDevice(next, true, signal);
          await forgetDevice(next.id, false);
        } else {
          await saveDevice(next, false, signal, true);
          await claimTemporaryTab(next.id, signal, { fresh: true });
        }
        trusted = choice.trusted;
        hosts = next.webProfile().hosts;
        if (trusted && localStorage.getItem(browserSlot) !== next.id) throw Object.assign(new Error(), { status: 401 });
        if (choice.restored) notice(t("Old Fleet restored.", "Przywrócono starą Flotę."));
        return { client: next, trusted, names: new Map(hosts.map(h => [h.id, h.name])) };
      }
      const { recipient } = choice;
      if (localStorage.getItem(browserSlot)) {
        void client.cancel().catch(() => {});
        await forgetDevice(id, false);
        return location.reload();
      }
      const state = choice.fromPhone
        ? await client.status(signal, { sessionManage: 1 })
        : await client.allowFleet({ recipient, web: true });
      approved = true;
      signal.throwIfAborted();
      hosts = client.webProfile().hosts;
      await client.approvedWebRoutes(state);
      await saveDevice(client, choice.trusted, signal);
      trusted = choice.trusted;
      approved = false;
      if (trusted) await forgetDevice(id, false);
      else await claimTemporaryTab(id, signal, { fresh: true });
    }
    signal.throwIfAborted();
    if (trusted && localStorage.getItem(browserSlot) !== id) throw Object.assign(new Error(), { status: 401 });
    return { client, trusted, names: new Map(hosts.map(h => [h.id, h.name])) };
  } catch (error) {
    client.lock();
    if (approved) {
      void client.leaveTab().catch(() => {});
      await forgetDevice(id, false);
    }
    if (!signal.aborted && (error.code === "revoked" || [409, 410].includes(error.status))) await forgetDevice(id, trusted);
    throw error;
  }
}
