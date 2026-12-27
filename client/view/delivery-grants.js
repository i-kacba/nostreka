// SPDX-License-Identifier: MPL-2.0
// The repositories where Nostreka may act on pull requests for the person, and what exactly it may do in each.
import { button, el, request, t } from "./ui.js";

const actions = {
  merge: [t("Merge reviewed changes", "Scalaj przejrzane zmiany"), t("After a good review and passing checks.", "Po dobrym przeglądzie i zaliczonych testach.")],
  update: [t("Update the branch", "Odświeżaj gałąź PR-a"), t("When the base branch has changed the same files.", "Gdy gałąź docelowa zmieniła te same pliki.")],
  retry: [t("Retry failed checks", "Ponawiaj nieudane testy"), t("Once for each version of a change.", "Raz dla każdej wersji zmiany.")],
  release: [t("Start releases", "Uruchamiaj wydania"), t("With the release workflow of this repository.", "Procesem wydania z tego repozytorium.")],
};
const nameOf = repository => repository.replace(/^github\.com\//, "");

function toggle(action, on, change) {
  const input = el("input");
  input.type = "checkbox";
  input.role = "switch";
  input.checked = on;
  input.onchange = () => change(input);
  const [label, hint] = actions[action];
  return el("label", "role-switch", el("span", "", label, el("small", "", hint)), input);
}

function pick(label, options, value) {
  const select = el("select");
  select.replaceChildren(...options.map(([key, name]) => new Option(name, key)));
  if (value !== undefined) select.value = value;
  return [select, el("label", "grant-field", el("span", "", label), select)];
}

// `ask` reads the consents of one Space and changes them.
export function deliveryGrants(ask = change => request("delivery", change)) {
  let state, form, version = 0;
  const list = el("div", "");
  const status = el("p", "warning");
  status.role = "alert";
  const add = button(t("Add a repository", "Dodaj repozytorium"), () => openForm(), "accent", "add");
  const node = el("section", "delivery-grants", el("strong", "", t("Act on pull requests for me", "Działaj na PR-ach za mnie")),
    el("small", "", t("Only in these repositories, and only on pull requests handed over after you allow it.",
      "Tylko w tych repozytoriach i tylko na PR-ach oddanych po Twojej zgodzie.")), list, add, status);
  node.hidden = true;

  async function send(change) {
    const mine = ++version;
    status.textContent = "";
    try {
      const next = await ask(change);
      if (mine === version) state = next;
    } catch (error) {
      // The home may have taken a change whose answer got lost, so show what it says now.
      const now = await ask({}).catch(() => state);
      if (mine === version) {
        state = now;
        status.textContent = t("Couldn’t confirm the change. This is how it is now.", "Nie udało się potwierdzić zmiany. Tak jest teraz.");
      }
    }
    draw();
  }

  function card(grant) {
    const name = nameOf(grant.repository);
    // A consent stays in reach to take back, also when its computer is away or can no longer do it.
    const shown = Object.keys(actions).filter(key => grant.supported.includes(key) || grant.actions.includes(key));
    const problem = !grant.ready ? t(`${grant.host} is offline, so nothing happens until it is back.`, `${grant.host} jest offline, więc do jego powrotu nic się nie dzieje.`) :
      !grant.supported.length && t(`Update Nostreka AI on ${grant.host}. Until then this stays with you.`, `Zaktualizuj Nostreka AI na ${grant.host}. Do tego czasu robisz to ręcznie.`);
    const remove = button(t("Remove", "Usuń"), () => send({ remove: grant.id }));
    remove.ariaLabel = t("Remove", "Usuń") + " · " + name + " · " + grant.base;
    const group = el("div", "grant", el("div", "row", el("div", "grow", el("strong", "", name), el("small", "", `${grant.base} · ${grant.host} · @${grant.account}`)), remove),
      ...shown.map(key => {
        const row = toggle(key, grant.actions.includes(key), input => void send({ change: { id: grant.id, action: key, on: input.checked } }));
        row.lastChild.dataset.grant = grant.id + key;
        // Off can always be chosen. On needs a computer that can do it.
        row.lastChild.disabled = !grant.actions.includes(key) && !grant.ready;
        return row;
      }), problem && el("p", "muted", problem));
    group.role = "group";
    group.ariaLabel = name + " · " + grant.base;
    return group;
  }

  function closeForm() {
    form?.remove();
    form = undefined;
    add.hidden = !state?.hosts.length;
  }

  // Each choice narrows the next one, and nothing is allowed before the person has seen the account.
  function openForm() {
    if (form) return;
    add.hidden = true;
    const wanted = new Set(["merge"]);
    let target, step = 0;
    const [host, hostField] = pick(t("Computer", "Komputer"), state.hosts.map(row => [row.environmentId, row.name]));
    hostField.hidden = state.hosts.length < 2;
    const [repository, repositoryField] = pick(t("Repository", "Repozytorium"), []);
    const [base, baseField] = pick(t("Into the branch", "Do gałęzi"), []);
    const details = el("div", "");
    const hint = el("p", "muted");
    hint.role = "status";
    const save = button(t("Allow", "Zezwól"), async () => {
      const mine = form;
      await send({ add: { environmentId: host.value, repository: target.repository, base: base.value, accountId: target.accountId, actions: [...wanted] } });
      if (form !== mine) return;
      // The account may be another one by now, so the person sees it before they try again.
      if (status.textContent) return chosen();
      closeForm();
      add.focus();
    }, "primary");
    const ready = () => { save.disabled = !target || !base.value || !wanted.size; };
    async function look(fields, use, missing) {
      const mine = ++step;
      target = undefined;
      details.replaceChildren();
      baseField.hidden = true;
      hint.textContent = t("Checking…", "Sprawdzam…");
      ready();
      let found;
      try { found = await ask({ look: { environmentId: host.value, ...fields } }); } catch { /* Said below. */ }
      if (mine !== step || !form) return;
      hint.textContent = found ? "" : missing;
      if (found) await use(found);
      ready();
    }
    const chosen = () => look({ repository: repository.value }, found => {
      target = found;
      base.replaceChildren(...found.branches.map(name => new Option(name, name)));
      if (found.base) base.value = found.base;
      baseField.hidden = false;
      const can = state.hosts.find(row => row.environmentId === host.value)?.actions ?? [];
      for (const key of wanted) if (!can.includes(key)) wanted.delete(key);
      details.replaceChildren(el("p", "muted", t(`Nostreka will act as @${found.account} on GitHub.`, `Nostreka będzie działać na GitHubie jako @${found.account}.`)),
        ...Object.keys(actions).filter(key => can.includes(key)).map(key => toggle(key, wanted.has(key), input => {
          if (input.checked) wanted.add(key);
          else wanted.delete(key);
          ready();
        })));
    }, t("Couldn’t read this repository. Check that GitHub is signed in on that computer.", "Nie udało się odczytać repozytorium. Sprawdź, czy na tym komputerze jest zalogowany GitHub."));
    const computer = () => {
      repositoryField.hidden = true;
      return look({}, async ({ repositories }) => {
        repository.replaceChildren(...repositories.map(name => new Option(nameOf(name), name)));
        repositoryField.hidden = !repositories.length;
        if (repositories.length) await chosen();
        else hint.textContent = t("There is no GitHub repository on this computer.", "Na tym komputerze nie ma repozytorium z GitHuba.");
      }, t("Couldn’t reach this computer.", "Brak połączenia z tym komputerem."));
    };
    host.onchange = () => void computer();
    repository.onchange = () => void chosen();
    form = el("div", "grant", hostField, repositoryField, baseField, details, hint,
      el("div", "row end", button(t("Cancel", "Anuluj"), () => { closeForm(); add.focus(); }), save));
    list.after(form);
    (state.hosts.length < 2 ? repository : host).focus();
    void computer();
  }

  function draw() {
    node.hidden = !state || (!state.grants.length && !state.hosts.length);
    if (!state) return;
    const active = list.contains(document.activeElement) ? document.activeElement.dataset.grant ?? "" : undefined;
    list.replaceChildren(...state.grants.map(card));
    if (active !== undefined) ([...list.querySelectorAll("input")].find(input => input.dataset.grant === active) ?? add).focus({ preventScroll: true });
    if (!form) add.hidden = !state.hosts.length;
  }

  return { node,
    async load() {
      const mine = ++version;
      let next;
      // A home from before this setting refuses the request, and everything stays manual.
      try { next = await ask({}); } catch (error) { if (![400, 403, 404].includes(error.status)) return; }
      if (mine !== version) return;
      state = next;
      draw();
    },
    reset() {
      version++;
      state = undefined;
      status.textContent = "";
      closeForm();
      draw();
    } };
}
