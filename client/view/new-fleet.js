// SPDX-License-Identifier: MPL-2.0
import { askedWords, button, el, formatMoveCode, passphraseField, phraseUnchecked, suggestPhrase, t, untilDate } from "./ui.js";

// An already signed-in browser needs a second, pending sign-in before it can start a Fleet.
export function showNewFleet({ gate, signal, leak, back, signIn, start, revoked }) {
  let attempt;
  let draftPhrase = "";
  let draftOwn = false;
  showFresh();

  function showFresh() {
    attempt?.abort();
    draftPhrase = "";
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
      ...(signIn ? [el("p", "", t("This browser moves to the new Fleet.", "Ta przeglądarka przejdzie do nowej Floty."))] : []),
      button(t("Start a new Fleet", "Załóż nową Flotę"), begin, "primary"),
      button(t("Back", "Wróć"), back));
  }

  async function begin() {
    attempt = new AbortController();
    const stop = AbortSignal.any([signal, attempt.signal]);
    if (signIn) {
      const error = el("p", "warning");
      error.role = "alert";
      let url;
      const openTab = () => window.open(url, "_blank", "noopener,noreferrer");
      const open = button(t("Sign in to Nostreka", "Zaloguj się do Nostreki"), openTab, "primary");
      open.disabled = true;
      gate(t("Start a new Fleet", "Załóż nową Flotę"),
        t("Check the server and account in the sign-in tab, then return to Fleet.",
          "Sprawdź serwer i konto w karcie logowania, potem wróć do Floty."),
        open, error, button(t("Back", "Wróć"), showFresh));
      try {
        start = await signIn(stop, link => {
          url = link;
          open.disabled = false;
          openTab();
        });
      } catch (e) {
        if (stop.aborted) return;
        open.disabled = true;
        error.textContent = [401, 410].includes(e.status)
          ? t("This request expired. Cancel and start again.", "Prośba wygasła. Anuluj ją i zacznij ponownie.")
          : t("Couldn’t reach Connect. Please try again.", "Nie udało się połączyć z Connect. Spróbuj ponownie.");
        return;
      }
      if (stop.aborted) return;
    }
    draftPhrase = suggestPhrase();
    draftOwn = false;
    showSave();
  }

  function showSave() {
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
      button(t("I’ve saved it", "Mam ją zapisaną"), showCheck, "primary"),
      copyBtn,
      button(t("Use your own", "Użyj własnej"), showOwn, "secondary"),
      button(t("Back", "Wróć"), showFresh));
  }
  function showOwn() {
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
      showCheck();
    };
    gate(t("Your own passphrase", "Własna fraza"),
      t("At least 15 characters. Don’t reuse a password.", "Co najmniej 15 znaków. Nie używaj hasła z innego miejsca."),
      ownForm,
      button(t("Use six words", "Użyj sześciu słów"), () => {
        draftPhrase = suggestPhrase();
        draftOwn = false;
        showSave();
      }, "secondary"));
    ownField.focus();
  }
  function showCheck() {
    const ask = draftOwn ? null : askedWords();
    const checkField = passphraseField({ submit: () => checkForm.requestSubmit(), title: t("Fleet passphrase", "Fraza Floty") });
    if (draftOwn) checkField.show("own");
    else checkField.show("words", ask);
    const checkErr = el("p", "warning");
    checkErr.role = "alert";
    const submit = el("button", "primary", t("Start a new Fleet", "Załóż nową Flotę"));
    const checkForm = el("form", "stack", checkField.node, checkErr, submit);
    const backButton = button(draftOwn ? t("Back", "Wróć") : t("Show passphrase", "Pokaż frazę"),
      draftOwn ? showOwn : showSave, "secondary");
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
      submit.disabled = checkField.disabled = backButton.disabled = true;
      checkErr.textContent = "";
      try {
        await start(draftPhrase, draftOwn ? "own" : "words");
        draftPhrase = "";
        checkField.clear();
      } catch (e) {
        if (signal.aborted) return;
        if (revoked && (e.code === "revoked" || e.status === 401)) return revoked(e);
        checkErr.textContent = e.status === 426
          ? t("Update Nostreka on this computer first.", "Najpierw zaktualizuj Nostrekę na tym komputerze.")
          : phraseUnchecked;
        submit.disabled = checkField.disabled = backButton.disabled = false;
        checkField.focus();
      }
    };
    gate(draftOwn ? t("Repeat your passphrase", "Powtórz frazę") : t("Check your copy", "Sprawdź zapis"),
      draftOwn ? t("Enter it from your saved copy.", "Wpisz ją ze swojego zapisu.")
        : t("Enter two words from your saved copy.", "Wpisz dwa słowa ze swojego zapisu."),
      checkForm,
      backButton);
    checkField.focus();
  }
}

export function showHosts({ gate, fleet, stop, kind, initialCode, finish, onMoved, revoked }) {
  const moved = new Map();
  let code = initialCode;
  let expired = !initialCode;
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
          code = fleet.nextMoveCode();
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
    reField.show(kind);
    const reBtn = el("button", "primary", t("Continue", "Dalej"));
    const reForm = el("form", "stack", reField.node, reBtn);
    reForm.onsubmit = async event => {
      event.preventDefault();
      if (reBtn.disabled) return;
      moveErr.textContent = reField.problem;
      if (moveErr.textContent) return reField.focus();
      reBtn.disabled = reField.disabled = true;
      try {
        code = await fleet.showMoveCode(reField.value, stop);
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
            const res = await fleet.checkMoves(stop);
            if (stop.aborted) return;
            if (res.code !== code) {
              code = res.code;
              drawCode();
            }
            if (res.moved?.length) {
              for (const m of res.moved) moved.set(m.id, m);
              drawMoved();
              onMoved?.();
            }
            moveErr.textContent = "";
          } catch (e) {
            if (stop.aborted) return;
            if (e.code === "passphrase") {
              expired = true;
              drawReauth();
              return;
            }
            if (revoked && (e.code === "revoked" || e.status === 401)) {
              revoked(e);
              return;
            }
            moveErr.textContent = t("Waiting for connection…", "Czekam na połączenie…");
          }
          await new Promise(resolve => setTimeout(resolve, 1500));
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
    button(t("Finish later", "Dokończ później"), finish, "secondary"));
  if (expired) drawReauth();
  else startLoop();
}
