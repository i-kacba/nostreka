// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

// Catches a release that starts without its own consent, and a saved one that cannot be taken back while its computer is away.
test("starting a release needs its own switch, and tracking can be removed offline", async t => {
  function element(tag) {
    return { tag, children: [], dataset: {}, listeners: {}, value: "",
      append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = items; },
      addEventListener(type, run) { this.listeners[type] = run; },
      get lastChild() { return this.children.at(-1); },
      contains(node) { return node === this || this.children.some(child => child.contains?.(node)); },
      querySelectorAll() { return all(this).filter(node => ["input", "button"].includes(node.tag)); },
      focus() { document.activeElement = this; } };
  }
  const all = node => node.children ? [node, ...node.children.flatMap(all)] : [];
  const saved = Object.fromEntries(["window", "document", "Option"].map(key => [key, globalThis[key]]));
  globalThis.window = new EventTarget();
  globalThis.document = { createElement: element, createElementNS: (_, tag) => ({ ...element(tag), setAttribute() {} }), documentElement: { dataset: { locale: "en" } } };
  globalThis.Option = function (name, value) { Object.assign(this, { name, value }); };
  t.after(() => Object.assign(globalThis, saved));
  const { deliveryGrants } = await import("../client/view/delivery-grants.js");

  const grant = { id: "one", repository: "github.com/studio/app", base: "main", host: "Desk", account: "ada", ready: true, actions: ["merge"], supported: ["merge"], canPublish: true };
  const chosen = { runId: 7, job: "publish", step: "Upload", asset: "app.zip" };
  const sent = [];
  const view = deliveryGrants(async change => {
    if (change.examples) return { runs: [{ runId: 7, workflowId: 5, name: "Release", sha: "a".repeat(40), steps: [{ job: "publish", step: "Upload", assets: ["app.zip"] },
      { job: "publish", step: "Sources", assets: ["source-{sha}.zip"] }], assets: ["app.zip", "source-{sha}.zip"] }], environments: [] };
    if (change.publication) {
      sent.push(change.publication);
      const { id, remove, ...publication } = change.publication;
      grant.publication = remove ? undefined : { ...publication, name: "Release", workflowId: 5 };
    }
    return { grants: [{ ...grant }], hosts: [] };
  });
  const find = tag => all(view.node).filter(node => node.tag === tag);
  const press = async label => {
    find("button").find(node => node.children.includes(label)).listeners.click();
    await setImmediate();
  };
  await view.load();
  assert.equal(find("input").length, 1);
  await press("Track the release");
  const [run, step] = find("select");
  run.value = "7";
  run.onchange();
  step.value = "1";
  step.onchange();
  assert.equal(find("select")[2].value, "source-{sha}.zip");
  step.value = "0";
  step.onchange();
  assert.equal(find("input")[1].checked, false);
  await press("Save");
  assert.deepEqual(sent.pop(), { id: "one", ...chosen });
  await press("Change");
  find("input")[1].checked = true;
  await press("Save");
  assert.deepEqual(sent.pop(), { id: "one", ...chosen, inputs: {} });
  Object.assign(grant, { ready: false, supported: [], canPublish: false });
  await view.load();
  const [change, remove] = find("button").filter(node => node.dataset.grant === "onepublication");
  assert.equal(change.disabled, true);
  remove.listeners.click();
  await setImmediate();
  assert.deepEqual(sent, [{ id: "one", remove: true }]);
});
