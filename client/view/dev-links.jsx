// SPDX-License-Identifier: MPL-2.0
import { useLayoutEffect, useRef, useState } from "react";
import { ExternalLink, Link, X } from "lucide-react";
import { CopyText, Tool } from "./controls.jsx";
import { locale, request, run, t } from "./ui.js";

const title = t("Public links", "Linki publiczne");
const hours = new Intl.RelativeTimeFormat(locale, { numeric: "always" });

function ends(expiresAt) {
  const minutes = Math.max(1, Math.round((Date.parse(expiresAt) - Date.now()) / 60_000));
  return t("ends ", "wygasa ") + (minutes < 90 ? hours.format(minutes, "minute") : hours.format(Math.round(minutes / 60), "hour"));
}

const change = (threadId, params) => request("devLink", { threadId, ...params });

export function DevLinkPicker({ threadId, disabled, onChanged }) {
  const [open, setOpen] = useState(false);
  const picker = useRef(null);
  useLayoutEffect(() => { if (open) picker.current.showModal(); }, [open]);
  const label = t("Create a public link", "Utwórz link publiczny");
  async function create(event) {
    event.preventDefault();
    const dialog = picker.current;
    const port = Number(new FormData(event.currentTarget).get("port"));
    dialog.querySelector("[role=alert]").textContent = "";
    await run(event.nativeEvent.submitter, async () => {
      await change(threadId, { op: "create", port });
      if (dialog.isConnected) dialog.close();
      onChanged();
    });
  }
  return <>
    <Tool icon={Link} label={label} disabled={disabled} action={() => setOpen(true)} />
    {open && <dialog ref={picker} className="dev-link-picker" aria-label={label} onClose={() => setOpen(false)}>
      <header className="row"><h2 className="grow">{label}</h2>
        <Tool icon={X} label={t("Close", "Zamknij")} action={() => picker.current.close()} /></header>
      <p>{t("Anyone with the link can open this page for 24 hours.", "Każdy, kto ma link, otworzy tę stronę przez 24 godziny.")}</p>
      <form className="row" onSubmit={create}>
        <label className="grow">{t("Port of the local server", "Port lokalnego serwera")}
          <input name="port" type="number" inputMode="numeric" min="1" max="65535" required autoFocus placeholder="3000" /></label>
        <button className="primary">{t("Create link", "Utwórz link")}</button>
      </form>
      <p className="warning" role="alert" />
    </dialog>}
  </>;
}

export function DevLinks({ threadId, value, disabled, onChanged }) {
  if (!value?.links.length) return null;
  return <section className="dev-links" aria-label={title}>
    <h3>{title}</h3>
    {!value.online && <small className="warning" role="status">{t("The links can’t be reached right now.", "Linki chwilowo nie działają.")}</small>}
    {value.links.map(({ id, url, port, expiresAt }) => <div key={id} className="tab-row row">
      <button className="grow" title={url} onClick={event => run(event.currentTarget, () => request("openLink", { url }))}>
        <ExternalLink /><span className="truncate grow">localhost:{port}</span><small className="muted">{ends(expiresAt)}</small></button>
      <CopyText text={url} label={t("Copy link", "Kopiuj link")} />
      <Tool icon={X} label={t("Stop this link", "Wyłącz ten link")} disabled={disabled}
        action={async () => { await change(threadId, { op: "stop", id }); onChanged(); }} />
    </div>)}
  </section>;
}
