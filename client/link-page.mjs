// SPDX-License-Identifier: MPL-2.0
// The page for people who come with a link. They need no account and see one
// file or an upload button. The files travel over an encrypted channel between
// this page and the computer that keeps them.
import { attachControl } from "../shared/control.mjs";
import { linkKeys, linkRoute } from "../shared/link-keys.mjs";
import { connectRoute } from "../shared/transport.mjs";
import { storageExchange } from "../web/page/exchange.js";
import { downloadStream } from "./space-download.mjs";
import { sizeLabel } from "./view/size-label.js";
import { uploadFile } from "./view/space-upload.js";
import { button, date, el, t } from "./view/ui.js";

const attempts = 5;
// The computer knows which file or folder the link is for and ignores these.
const place = { id: "link", folderName: "link", storageRootId: "link" };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const failure = (status, message) => Object.assign(new Error(message), { status });
const ended = () => failure(403, t("This link doesn’t work. It has expired, been withdrawn, or the computer with the files is offline.",
  "Ten link nie działa. Wygasł, został cofnięty albo komputer z plikami jest wyłączony."));
const limited = () => failure(429, t("Today’s transfer limit for this link has been reached. Try again tomorrow or from another network.",
  "Wykorzystano dzisiejszy limit przesyłania. Spróbuj jutro albo z innej sieci."));

const [heading, description, actions, transfers] = ["heading", "description", "actions", "transfers"].map(id => document.getElementById(id));
function show(title, text, ...controls) {
  document.title = title + " · Nostreka";
  heading.textContent = title;
  description.textContent = text;
  actions.replaceChildren(...controls);
}

const { origin } = location;
let keys, connection;
async function connect() {
  const control = await attachControl(origin, { wire: 2, link: keys.token, relay: origin.replace(/^http/, "ws") + "/v2/relay" });
  const opened = Promise.withResolvers();
  try {
    connectRoute({ ...linkRoute(keys, "device"), origin, stun: control.stun }, { control,
      onopen: channel => opened.resolve(storageExchange(channel)),
      onclose(_code, reason) {
        connection = null;
        control.close();
        opened.reject(reason === "relay_limited" ? limited() : failure(503, "Disconnected."));
      },
    });
    return await opened.promise;
  } catch (error) {
    control.close();
    throw error;
  }
}
// The computer can take a moment to come back, for example after an update.
async function reach(run) {
  for (let attempt = 1; ; attempt++) {
    try {
      connection ??= connect().catch(error => { connection = null; throw error; });
      return await run(await connection);
    } catch (error) {
      // An answer from the computer is final. Anything else is a lost connection.
      if (error.status && ![401, 503].includes(error.status)) throw error;
      if (attempt >= attempts) throw ended();
      await wait(500 * attempt);
    }
  }
}

const calls = {
  spaceFilesStat: () => reach(x => x.stat(place, "")),
  spaceFilesDownloadChunk: params => reach(x => x.downloadChunk(place, { ...params, path: "file" })),
  spaceFilesUploadStart: params => reach(x => x.uploadStart(place, params)),
  spaceFilesUploadCommit: ({ uploadId, sha256 }) => reach(x => x.uploadCommit(place, uploadId, sha256)),
  spaceFilesUploadAbort: ({ uploadId }) => reach(x => x.uploadAbort(place, uploadId)),
  async spaceFilesUploadChunk({ uploadId, offset, file }) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let again = false;
    return reach(async x => {
      // The previous connection may have delivered a part, or all of it.
      const from = again ? (await x.uploadStatus(place, uploadId)).offset : offset;
      again = true;
      const end = offset + bytes.length;
      if (from < offset || from > end) throw failure(409, "Upload offset mismatch.");
      return from === end ? { offset: end } : x.uploadChunk(place, uploadId, from, bytes.subarray(from - offset));
    });
  },
};
const call = (method, params) => calls[method](params);

function transfer(name) {
  const state = el("small"), bar = el("progress"), row = el("div", "stack", el("strong", "", name), bar, state);
  bar.ariaLabel = name;
  transfers.append(row);
  return {
    progress(offset, size) {
      bar.max = size || 1;
      bar.value = size ? offset : 1;
      state.textContent = sizeLabel(offset) + " / " + sizeLabel(size);
    },
    done(text) { bar.remove(); state.textContent = text; },
    fail(error) { bar.remove(); state.className = "warning"; state.textContent = message(error); },
  };
}

const answers = {
  "This file is too large.": () => t("This file is over 2 GB.", "Ten plik ma ponad 2 GB."),
  "This link has no room for this file.": () => t("This link has no room left for this file.", "Limit tego linku nie pomieści już tego pliku."),
  "There is no room for this file on the computer.": () => t("There is no room for this file on the computer.", "Na komputerze brakuje miejsca na ten plik."),
  "Too many uploads at once. Try again shortly.": () => t("Too many uploads at once. Try again shortly.", "Za dużo plików naraz. Spróbuj za chwilę."),
  "This link has ended.": () => ended().message,
  "File not found.": () => t("The file is no longer there.", "Tego pliku już nie ma."),
  "File changed.": () => t("The file changed while downloading. Try again.", "Plik zmienił się w trakcie pobierania. Spróbuj ponownie."),
};
const message = error => Object.hasOwn(answers, error.message) ? answers[error.message]() : [403, 429].includes(error.status) ? error.message :
  t("It didn’t work. Try again.", "Nie udało się. Spróbuj ponownie.");

async function save(file) {
  let sink;
  try {
    sink = await (await window.showSaveFilePicker?.({ suggestedName: file.name }))?.createWritable();
  } catch (error) {
    if (error.name === "AbortError") return;
  }
  transfers.replaceChildren();
  const row = transfer(file.name);
  try {
    const current = await call("spaceFilesStat");
    row.progress(0, current.size);
    const stream = downloadStream(call, { ...current, path: "file" }, offset => row.progress(offset, current.size));
    if (sink) await stream.pipeTo(sink);
    else {
      const link = el("a");
      link.download = current.name;
      link.href = URL.createObjectURL(await new Response(stream).blob());
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
    }
    row.done(t("Downloaded", "Pobrano") + " · " + sizeLabel(current.size));
  } catch (error) { row.fail(error); }
}

let queue = Promise.resolve();
function add(files) {
  for (const file of files) {
    const row = transfer(file.name);
    row.progress(0, file.size);
    // One at a time, so that a slow connection finishes some of them.
    queue = queue.then(async () => {
      await uploadFile(call, file.name, file, offset => row.progress(offset, file.size));
      row.done(t("Sent", "Wysłano") + " · " + sizeLabel(file.size));
    }).catch(row.fail);
  }
}

async function open() {
  show(t("Opening the link…", "Otwieranie linku…"), "");
  try {
    keys ??= await linkKeys(location.hash.slice(1)).catch(() => { throw ended(); });
    const info = await call("spaceFilesStat");
    const until = t("The link works until ", "Link działa do ") + date(info.expires) + ".";
    if (info.kind === "file") {
      return show(info.name, sizeLabel(info.size) + " · " + until, button(t("Download", "Pobierz"), () => save(info), "primary", "down"));
    }
    const pick = Object.assign(el("input"), { type: "file", multiple: true, hidden: true });
    pick.onchange = () => { add(pick.files); pick.value = ""; };
    show(t("Send files", "Wyślij pliki"), t("They go straight to the person who gave you this link. Up to 2 GB per file. ",
      "Trafią prosto do osoby, od której masz ten link. Do 2 GB na plik. ") + until,
    pick, button(t("Choose files", "Wybierz pliki"), () => pick.click(), "primary", "send"));
    document.ondragover = event => event.preventDefault();
    document.ondrop = event => { event.preventDefault(); add(event.dataTransfer.files); };
  } catch (error) {
    show(t("This link can’t be opened", "Nie można otworzyć linku"), message(error), button(t("Try again", "Spróbuj ponownie"), open, "secondary"));
  }
}
window.addEventListener("hashchange", () => location.reload());
void open();
