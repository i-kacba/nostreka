// SPDX-License-Identifier: MPL-2.0
import { Connect } from "./connect.mjs";
import { button, el, passphraseField, qrSvg, t } from "./ui.js";
import { browserSlot, claimTemporaryTab, clearTemporaryTab, forgetDevice, loadDevice, saveDevice, signInSlot } from "./profile.js";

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

async function chooseAccess(gate, client, signal) {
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
  signal.addEventListener("abort", () => { field.clear(); ready.reject(signal.reason); }, { once: true });
  const unlock = el("button", "primary", t("Unlock Fleet", "Odblokuj Flotę"));
  const form = el("form", "stack", field.node,
    el("small", "muted", t("This isn’t your account password.", "To nie jest hasło do konta.")), error, unlock);
  function showRemember(recipient, fromPhone = false) {
    function allow(trusted) {
      gate(t("Connecting…", "Łączenie…"), "");
      ready.resolve({ recipient, trusted, fromPhone });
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
      cancel);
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
  let qrAbort = null;
  function showPassphrase() {
    qrAbort?.abort();
    qrAbort = null;
    gate(t("Unlock Fleet", "Odblokuj Flotę"),
      t("Your passphrase stays here. You can remember access on this browser in the next step.",
        "Fraza zostaje w tej karcie. W następnym kroku możesz zapamiętać dostęp w tej przeglądarce."), form,
      button(t("Use your phone", "Użyj telefonu"), showQr, "secondary"),
      button(t("I don’t have my passphrase", "Nie mam frazy"), showLost), cancel);
    field.focus();
  }
  function showLost() {
    gate(t("Set a new passphrase on your phone", "Ustaw nową frazę telefonem"),
      t("You need a phone with Face ID or fingerprint turned on for Fleet.",
        "Potrzebujesz telefonu z włączonym Face ID lub odciskiem palca dla Floty."),
      el("ol", "",
        el("li", "", t("On the phone, open Settings → Fleet.", "Otwórz w nim Ustawienia → Flota.")),
        el("li", "", t("Choose Set a new passphrase.", "Wybierz Ustaw nową frazę."))),
      button(t("Back", "Wróć"), showPassphrase, "secondary"), cancel);
  }
  function showQr() {
    qrAbort?.abort();
    const attempt = new AbortController();
    qrAbort = attempt;
    const stop = AbortSignal.any([signal, attempt.signal]);
    const { nonce, payload } = client.createPhoneAddRequest({ web: true });
    const qrError = el("p", "warning");
    qrError.role = "alert";
    const svg = qrSvg(payload, t("QR code to scan with your phone", "Kod QR do zeskanowania telefonem"));
    svg.style.width = "220px";
    svg.style.height = "220px";
    svg.style.borderRadius = "12px";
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
  const client = await Connect.restore({ ...profile.credentials, web: true });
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
      const { status } = await client.status(signal);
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
      const choice = await chooseAccess(gate, client, signal);
      signal.throwIfAborted();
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
