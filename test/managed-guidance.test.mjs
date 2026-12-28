// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createLibraryStore } from "../build/seszat/shared/library-store.mjs";
import { createOwnerLibraryController } from "../build/seszat/shared/owner-library.mjs";
import { guidanceGrant } from "../build/seszat/shared/guidance.mjs";
import { shareableWith } from "../build/seszat/client/view/guidance-data.js";
import { startManagedGuidance } from "../build/seszat/tet/managed-guidance.mjs";
import { readManagedTree } from "../build/seszat/tet/managed-reader.mjs";

function setup(t) {
  const dir = mkdtempSync("/tmp/managed-home-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "managed");
  const file = join(dir, "managed-status.json");
  const status = () => JSON.parse(readFileSync(file, "utf8"));
  const write = (path, body) => writeFileSync(join(root, path), body);
  const open = () => {
    const db = new DatabaseSync(join(dir, "tet.sqlite"));
    const store = createLibraryStore(db, { defaultsDir: null });
    const source = { snapshot: store.managedSnapshot, accept: store.acceptManaged };
    const start = (env = { NOSTREKA_TET_DATA_ROOT: dir }) =>
      startManagedGuidance(source, dir, () => {}, env);
    return { db, store, start };
  };
  mkdirSync(join(root, "rules"), { recursive: true });
  mkdirSync(join(root, "skills"));
  return { dir, root, file, status, write, open };
}

test("last good generation survives restart, rejected candidates and explicit withdrawal", async t => {
  const { root, file, status, write, open } = setup(t);
  const first = open();
  write("rules/private.md", "Private body");
  assert.equal(await first.start({}), undefined);
  assert.equal(first.store.managedSnapshot(), null);
  await (await first.start({ NOSTREKA_MANAGED_DIR: root }))();
  const original = first.store.managedSnapshot();
  assert.equal(status().state, "accepted");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(status().acceptedDigest, original.digest);
  first.db.close();

  renameSync(root, root + ".offline");
  const { db, store, start } = open();
  t.after(() => db.close());
  await (await start())();
  assert.equal(status().errorCode, "missing_root");
  assert.equal(status().acceptedDigest, original.digest);
  assert.deepEqual(store.managedSnapshot(), original);
  renameSync(root + ".offline", root);
  for (const [body, code] of [["", "invalid_entry"], ["x".repeat(65537), "limit_exceeded"],
    ["x".repeat(62000), "budget_exceeded"]]) {
    write("rules/private.md", body);
    await (await start())();
    assert.equal(status().state, "rejected");
    assert.equal(status().errorCode, code);
    assert.doesNotMatch(JSON.stringify(status()), /private|Private body|managed-home-/);
    assert.equal(store.revision(), original.revision);
    assert.deepEqual(store.managedSnapshot(), original);
  }
  write("rules/private.md", "Fixed");
  await (await start())();
  assert.equal(status().errorCode, null);
  assert.equal(store.managedSnapshot().entries[0].instructions, "Fixed");
  rmSync(join(root, "rules/private.md"));
  await (await start())();
  assert.equal(status().state, "withdrawn");
  assert.equal(status().revision, original.revision + 2);
  assert.deepEqual(store.managedSnapshot().entries, []);
});

test("duplicate effective procedures cannot replace the last generation", async t => {
  const { open, root, write, status } = setup(t);
  const { db, start } = open();
  t.after(() => db.close());
  mkdirSync(join(root, "skills/check"));
  write("skills/check/SKILL.md", "---\nname: check\ndescription: Check it\n---\nRead notes.");
  await (await start())();
  const first = status();
  write("rules/check.md", "---\nwork: skill\ndescription: Check it\n---\nAnother procedure.");
  await (await start())();
  assert.equal(status().errorCode, "duplicate_key");
  assert.equal(status().acceptedDigest, first.acceptedDigest);
  assert.notEqual(status().observedDigest, first.acceptedDigest);
});

test("a personal edit during a read survives a shadowed update and a sibling-only update", async t => {
  const { open, root, write } = setup(t);
  const { db, store } = open();
  t.after(() => db.close());
  mkdirSync(join(root, "skills/check"));
  write("skills/check/SKILL.md", "---\nname: check\ndescription: Check it\n---\nRead notes.");
  write("skills/check/notes.md", "one");
  write("rules/name.md", "Managed");
  const pending = readManagedTree(root);
  store.edit("personal", null, { action: "save", kind: "instruction", name: "name", instructions: "Personal" }, store.revision());
  store.reconcileRepoSource("git", { repoUrl: "https://example.org/repo", commitSha: "abcdef0",
    entries: [{ kind: "instruction", name: "git", instructions: "Git" }] });
  const apply = candidate => store.acceptManaged(candidate, new Date().toISOString());
  const first = apply(await pending);
  assert.deepEqual(apply(await readManagedTree(root)), first);
  write("rules/name.md", "Still shadowed");
  const second = apply(await readManagedTree(root));
  assert.equal(second.revision, first.revision + 1);
  write("skills/check/notes.md", "two");
  const third = apply(await readManagedTree(root));
  assert.equal(third.revision, second.revision + 1);
  assert.deepEqual(third.entries.map(e => e.id), first.entries.map(e => e.id));
  assert.deepEqual(third.entries.map(e => e.revision), [second.revision, third.revision]);
  assert.equal(third.entries[1].files["notes.md"], "two");
  assert.deepEqual(store.list("personal", { includeManaged: false }).map(e => e.instructions), ["Git", "Personal"]);
  assert.doesNotMatch(JSON.stringify([
    store.snapshot("personal", { includeManaged: false }),
    store.entriesForWorkHost("personal", { includeManaged: false }),
  ]), /managed|Read notes/);
  assert.deepEqual(store.list("personal", { includeManaged: true }).map(e => e.instructions), ["Git", "Personal", "Read notes."]);
});

test("the registered home notices installation at the next minute and stops polling on close", async t => {
  const { root, open, status, write } = setup(t);
  const { db, start } = open();
  t.after(() => db.close());
  t.mock.timers.enable({ apis: ["setInterval"] });
  renameSync(root, root + ".next");
  const stop = await start();
  renameSync(root + ".next", root);
  write("rules/a.md", "New");
  t.mock.timers.tick(59999);
  assert.throws(status, { code: "ENOENT" });
  t.mock.timers.tick(1);
  await stop();
  assert.equal(status().entryCount, 1);
  assert.equal(status().state, "accepted");
});

test("precedence, context-first filtering, strict UUID matching, and skill collision across layers", async t => {
  const { open, root, write } = setup(t);
  const { db, store } = open();
  t.after(() => db.close());

  const ENV_A = "11111111-1111-4111-8111-111111111111";
  const ENV_B = "22222222-2222-4222-8222-222222222222";

  // Bundled default beneath managed
  const db2 = new DatabaseSync(":memory:");
  t.after(() => db2.close());
  const layered = createLibraryStore(db2, {
    bundledEntries: [
      { id: "b-1", kind: "instruction", name: "shared", purpose: "", instructions: "Bundled shared", forRoles: "all", files: {} },
      { id: "b-2", kind: "instruction", name: "env-only", purpose: "", instructions: "Bundled fallback", forRoles: "work", files: {} },
    ],
  });

  // Managed entries: general rule, strict host-scoped skill, and rule with tet:always + work:skill
  mkdirSync(join(root, "skills/scoped-tool/references"), { recursive: true });
  write("rules/shared.md", "---\nname: shared\nfor: all\n---\nManaged shared");
  write("rules/env-only.md", `---\nname: env-only\nfor: work\nhosts:\n  - ${ENV_A}\n---\nManaged for A`);
  write("rules/household.md", "---\nname: household\ndescription: Household guide\ntet: always\nwork: skill\n---\nHousehold managed body");
  write("skills/scoped-tool/SKILL.md", `---\nname: scoped-tool\ndescription: Tool for A\nfor: work\nhosts:\n  - ${ENV_A}\n---\nRun scoped tool`);
  write("skills/scoped-tool/references/help.md", "Help doc");

  const cand = await readManagedTree(root);
  layered.acceptManaged(cand, new Date().toISOString());

  // 1. Strict UUID matching: hostname matching ENV_A string does NOT match; exact UUID does.
  const workA = layered.compileForWork({ spaceId: "personal", environmentId: ENV_A, host: "etna", driver: "codex" });
  assert.match(workA.rules, /Managed shared/);
  assert.match(workA.rules, /Managed for A/);
  assert.equal(workA.readSkill("scoped-tool"), "Run scoped tool");
  assert.equal(workA.readSkill("scoped-tool", "references/help.md"), "Help doc");

  const workSpoofed = layered.compileForWork({ spaceId: "personal", environmentId: ENV_B, host: ENV_A, driver: "codex" });
  assert.match(workSpoofed.rules, /Bundled fallback/, "foreign managed entry must not shadow bundled fallback");
  assert.doesNotMatch(workSpoofed.rules, /Managed for A/);
  assert.equal(workSpoofed.readSkill("scoped-tool"), undefined, "foreign managed skill must not be readable");

  // 2. Host-specific synced Git shadows general managed on ENV_A, falls back to managed on ENV_B
  layered.reconcileRepoSource("git-sync", {
    repoUrl: "https://example.org/sync",
    scope: "sync",
    commitSha: "1111111",
    entries: [
      { kind: "instruction", name: "shared", instructions: "Git A shared", forRoles: "work", hosts: [ENV_A] },
      { kind: "instruction", name: "harnessed", instructions: "Git Claude only", forRoles: "work", harnesses: ["claudeAgent"] },
    ],
  });
  write("rules/harnessed.md", "---\nname: harnessed\nfor: work\n---\nManaged general harnessed");
  layered.acceptManaged(await readManagedTree(root), new Date().toISOString());

  assert.match(layered.compileForWork({ environmentId: ENV_A, driver: "codex" }).rules, /Git A shared/);
  assert.match(layered.compileForWork({ environmentId: ENV_B, driver: "codex" }).rules, /Managed shared/);

  // 3. Harness-specific Git + general managed: both preserved in entriesForWorkHost, resolved per driver
  const hostEntries = layered.entriesForWorkHost("personal", { environmentId: ENV_B, hostName: "laptop" });
  assert.equal(hostEntries.filter(e => e.name === "harnessed").length, 2, "both harness alternatives travel to paired host");
  assert.match(layered.compileForWork({ environmentId: ENV_B, driver: "claudeAgent" }).rules, /Git Claude only/);
  assert.match(layered.compileForWork({ environmentId: ENV_B, driver: "codex" }).rules, /Managed general harnessed/);

  // 4. Same-name skill collision across layers: personal skill 'household' wins in work over managed rule with work: skill,
  //    while managed rule stays active as standing instruction in Tet.
  layered.edit("personal", null, {
    action: "save", kind: "skill", name: "household",
    purpose: "My personal household skill", instructions: "Personal skill steps", forRoles: "work",
  }, layered.revision());
  const workCollision = layered.compileForWork({ environmentId: ENV_A, driver: "codex" });
  assert.equal(workCollision.skills.filter(s => s.name === "household").length, 1);
  assert.equal(workCollision.readSkill("household"), "Personal skill steps");
  const winnerEntry = workCollision.entries.find(e => e.kind === "skill" && e.name === "household");
  assert.ok(winnerEntry.why.shadowed.some(s => s.sourceKind === "managed"), "managed rule shown in shadowed provenance");
  const tetSnap = layered.snapshot("personal");
  assert.ok(tetSnap.context.instructions.some(i => i.name === "household" && i.instructions === "Household managed body"));

  // 5. Native disable silences managed entry completely
  layered.edit("personal", null, {
    action: "save", kind: "instruction", name: "env-only", instructions: "Personal override", enabled: false,
  }, layered.revision());
  assert.doesNotMatch(layered.compileForWork({ environmentId: ENV_A, driver: "codex" }).rules, /Managed for A|Bundled fallback|Personal override/);
  store.revision(); // keep store referenced
});

test("managed read-only protection, per-source & per-entry disable, override inheritance, refresh, detachment, keep, restore and Undo", async t => {
  const { root, write, status } = setup(t);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const ENV_A = "11111111-1111-4111-8111-111111111111";
  const ENV_B = "22222222-2222-4222-8222-222222222222";
  const store = createLibraryStore(db, {
    bundledEntries: [
      { id: "b-1", kind: "instruction", name: "shared-guide", purpose: "", instructions: "Bundled guide", forRoles: "all", files: {} },
    ],
  });

  mkdirSync(join(root, "skills/tool/refs"), { recursive: true });
  write("rules/shared-guide.md", "---\nname: shared-guide\ndescription: Shared desc\ntet: always\nwork: skill\n---\nManaged guide v1");
  write("skills/tool/SKILL.md", `---\nname: tool\ndescription: Tool desc\nfor: work\nhosts:\n  - ${ENV_A}\n  - ${ENV_B}\n---\nTool v1`);
  write("skills/tool/refs/a.md", "Attachment A");
  store.acceptManaged(await readManagedTree(root), new Date().toISOString());

  // Server-side read-only: cannot remove managed entry directly
  assert.throws(() => store.edit("personal", null, { action: "remove", kind: "skill", name: "tool" }, store.revision()), { status: 403 });

  // Per-entry disable on managed exposes bundled underneath + managedDisabled flag, and Undo reverts
  const disRes = store.edit("personal", null, { action: "disable", kind: "instruction", name: "shared-guide" }, store.revision());
  assert.equal(disRes.targetLayer, "managed");
  const exposed = store.list("personal").find(e => e.name === "shared-guide");
  assert.equal(exposed.sourceKind, "bundled");
  assert.equal(exposed.managedDisabled, true);
  store.undo("personal", disRes.revision);
  assert.equal(store.list("personal").find(e => e.name === "shared-guide").sourceKind, "managed");

  // Per-source switch turns off managed layer and Undo restores it
  const offRes = store.edit("personal", null, { action: "disable", targetLayer: "managedSource" }, store.revision());
  assert.equal(store.isManagedEnabled(), false);
  assert.equal(store.list("personal").find(e => e.name === "shared-guide").sourceKind, "bundled");
  assert.equal(store.list("personal").find(e => e.name === "tool"), undefined);
  store.undo("personal", offRes.revision);
  assert.equal(store.isManagedEnabled(), true);
  assert.equal(store.list("personal").find(e => e.name === "tool").sourceKind, "managed");

  // Personal override inherits attachments, roles, strict hosts, and purpose (even for rule with work: skill)
  const overSkill = store.edit("personal", null, {
    action: "save", kind: "skill", name: "tool", purpose: "Tool desc", instructions: "My tool steps",
  }, store.revision());
  assert.equal(overSkill.overridesManaged, true);
  const myTool = store.list("personal").find(e => e.name === "tool");
  assert.equal(myTool.sourceKind, "native");
  assert.equal(myTool.files["refs/a.md"], "Attachment A");
  assert.deepEqual(myTool.hosts, [ENV_A, ENV_B]);
  assert.equal(myTool.strictHosts, true);

  // Upstream update marks override with hidesNewerManaged
  write("skills/tool/SKILL.md", `---\nname: tool\ndescription: Tool desc\nfor: work\nhosts:\n  - ${ENV_A}\n---\nTool v2`);
  store.acceptManaged(await readManagedTree(root), new Date().toISOString());
  const narrowed = store.list("personal").find(e => e.name === "tool");
  assert.equal(narrowed.hidesNewerManaged, true);
  assert.equal(narrowed.managedNarrowed, true);
  assert.equal(store.compileForWork({ environmentId: ENV_A, driver: "codex" }).readSkill("tool"), "My tool steps");
  assert.equal(store.compileForWork({ environmentId: ENV_B, driver: "codex" }).readSkill("tool"), undefined, "removed host not advertised");

  // Upstream withdraws entry: personal copy retained as managedDetached, not delivered until keep: true
  rmSync(join(root, "skills/tool"), { recursive: true, force: true });
  rmSync(join(root, "rules/shared-guide.md"));
  store.acceptManaged(await readManagedTree(root), new Date().toISOString());
  const detached = store.list("personal").find(e => e.name === "tool");
  assert.equal(detached.managedDetached, true);
  assert.equal(detached.instructions, "My tool steps");
  assert.equal(store.compileForWork({ environmentId: ENV_A, driver: "codex" }).readSkill("tool"), undefined);

  // Keep independently restores delivery
  store.edit("personal", null, { action: "save", kind: "skill", name: "tool", keep: true }, store.revision());
  const kept = store.list("personal").find(e => e.name === "tool");
  assert.equal(kept.managedDetached, undefined);
  assert.equal(store.compileForWork({ environmentId: ENV_A, driver: "codex" }).readSkill("tool"), "My tool steps");

  // Legacy client (allowManaged: false) cannot accidentally override a managed key, but can edit native
  write("rules/shared-guide.md", "---\nname: shared-guide\nfor: all\n---\nManaged back");
  store.acceptManaged(await readManagedTree(root), new Date().toISOString());
  assert.throws(() => store.edit("personal", null, {
    action: "save", kind: "instruction", name: "shared-guide", instructions: "Accidental override",
  }, store.revision(), { allowManaged: false }), { status: 409 });
  assert.equal(typeof status, "function");
});

test("paired host sync negotiation, format upgrade, memory & dated-cache readers, expiry and revocation", async t => {
  const { root, write } = setup(t);
  const homeDb = new DatabaseSync(":memory:");
  const workerMemDb = new DatabaseSync(":memory:");
  const workerCacheDb = new DatabaseSync(":memory:");
  t.after(() => { homeDb.close(); workerMemDb.close(); workerCacheDb.close(); });

  const ENV_W = "33333333-3333-4333-8333-333333333333";
  const ENV_OTHER = "44444444-4444-4444-8444-444444444444";

  const homeStore = createLibraryStore(homeDb, { defaultsDir: null });
  const workerMemStore = createLibraryStore(workerMemDb, { defaultsDir: null });
  const workerCacheStore = createLibraryStore(workerCacheDb, { defaultsDir: null });

  mkdirSync(join(root, "skills/w-skill"), { recursive: true });
  write("rules/m-rule.md", "---\nname: m-rule\nfor: work\n---\nManaged work rule");
  write("skills/w-skill/SKILL.md", `---\nname: w-skill\ndescription: W\nfor: work\nhosts:\n  - ${ENV_W}\n---\nW skill body`);
  write("rules/other-host.md", `---\nname: other-host\nfor: work\nhosts:\n  - ${ENV_OTHER}\n---\nSecret for other`);
  homeStore.acceptManaged(await readManagedTree(root), new Date().toISOString());
  homeStore.reconcileRepoSource("git-claude", {
    repoUrl: "https://example.org/repo",
    scope: "sync",
    commitSha: "abcdef1",
    entries: [{ kind: "instruction", name: "m-rule", instructions: "Git Claude override", forRoles: "work", harnesses: ["claudeAgent"] }],
  });

  const { createOwnerLibraryController } = await import("../build/seszat/shared/owner-library.mjs");

  // Fake home sync endpoint implementing v2 negotiation
  const makeRequest = () => async ({ method, params }) => {
    assert.equal(method, "syncSnapshot");
    const negotiatedFormat = Number(params.guidanceFormat) >= 2 ? 2 : 1;
    const includeManaged = negotiatedFormat >= 2;
    const currentRev = homeStore.revision("personal");
    const sameFormat = negotiatedFormat === 1
      ? (params.afterFormat === undefined || Number(params.afterFormat) === 1)
      : Number(params.afterFormat) === negotiatedFormat;
    if (Number.isSafeInteger(params.afterRevision) && params.afterRevision === currentRev && sameFormat) {
      return { status: 200, data: { value: { unchanged: true, revision: currentRev, guidanceFormat: negotiatedFormat } } };
    }
    const entries = homeStore.entriesForWorkHost("personal", {
      environmentId: params.environmentId,
      hostName: params.hostName,
      includeManaged,
    });
    return { status: 200, data: { value: { revision: currentRev, guidanceFormat: negotiatedFormat, entries } } };
  };

  // Legacy client (v1) gets no managed entries
  const v1Resp = await makeRequest()({ method: "syncSnapshot", params: { environmentId: ENV_W, hostName: "w", afterRevision: -1 } });
  assert.equal(v1Resp.data.value.entries.some(e => e.sourceKind === "managed"), false);
  // Upgrade to v2 with SAME afterRevision forces full read!
  const v2Upgrade = await makeRequest()({
    method: "syncSnapshot",
    params: { environmentId: ENV_W, hostName: "w", afterRevision: v1Resp.data.value.revision, afterFormat: 1, guidanceFormat: 2 },
  });
  assert.equal(v2Upgrade.data.value.unchanged, undefined);
  assert.equal(v2Upgrade.data.value.entries.some(e => e.sourceKind === "managed"), true);
  assert.equal(v2Upgrade.data.value.entries.some(e => e.name === "other-host"), false, "foreign managed entry never sent");

  // Memory-only paired worker (cache: false) resolves harness alternatives correctly
  const memCtrl = createOwnerLibraryController({ store: workerMemStore, environmentId: ENV_W, hostName: "w", mode: "synced" });
  memCtrl.setSyncRoute("route-1", { guidance: { homeEnvironmentId: "home", spaceId: "personal", cache: false }, request: makeRequest() });
  await memCtrl.ensureSynced();
  const codexMem = await memCtrl.snapshot({ driver: "codex" });
  const claudeMem = await memCtrl.snapshot({ driver: "claudeAgent" });
  assert.match(codexMem.rules, /Managed work rule/);
  assert.match(claudeMem.rules, /Git Claude override/);
  assert.equal(await memCtrl.readSkill({ revision: codexMem.revision, skill: "w-skill" }), "W skill body");

  // Dated-cache paired worker (cache: true) stores harness alternatives, resolves per driver, and revokes cleanly
  const cacheCtrl = createOwnerLibraryController({ store: workerCacheStore, environmentId: ENV_W, hostName: "w", mode: "synced" });
  cacheCtrl.setSyncRoute("route-2", { guidance: { homeEnvironmentId: "home", spaceId: "personal", cache: true }, request: makeRequest() });
  await cacheCtrl.ensureSynced();
  const codexCache = await cacheCtrl.snapshot({ driver: "codex" });
  const claudeCache = await cacheCtrl.snapshot({ driver: "claudeAgent" });
  assert.match(codexCache.rules, /Managed work rule/);
  assert.match(claudeCache.rules, /Git Claude override/);
  assert.equal(await cacheCtrl.readSkill({ revision: codexCache.revision, skill: "w-skill" }), "W skill body");

  // Revocation clears cache and blocks skill reads
  cacheCtrl.setSyncRoute("route-2", null, { removed: true });
  await assert.rejects(() => cacheCtrl.readSkill({ revision: codexCache.revision, skill: "w-skill" }), { status: 403 });
});

test("managed-status.json exposes effectiveWorkRule from real resolver and preserves lastSuccessAt on restart", async t => {
  const { dir, root, write, status } = setup(t);
  const dbPath = join(dir, "tet.sqlite");
  const ENV_HOME = "55555555-5555-4555-8555-555555555555";
  const openWithWork = () => {
    const db = new DatabaseSync(dbPath);
    const store = createLibraryStore(db, { defaultsDir: null });
    let writer = null;
    const source = {
      snapshot: store.managedSnapshot,
      accept: store.acceptManaged,
      isEnabled: store.isManagedEnabled,
      status: store.managedStatus,
      setStatus: store.setManagedStatus,
      hasEffectiveWorkRule: () => store.compileForWork({ spaceId: "personal", environmentId: ENV_HOME })
        .entries.some(e => e.sourceKind === "managed" && e.why?.deliveryMode === "always"),
      bindReceiptWriter: fn => { writer = fn; },
    };
    const start = () => startManagedGuidance(source, dir, () => {}, { NOSTREKA_TET_DATA_ROOT: dir });
    return { db, store, start, refreshReceipt: () => writer?.() };
  };

  write("rules/shared-machine.md", "---\nname: shared-machine\nfor: work\n---\nShared rule.");
  const first = openWithWork();
  const stop1 = await first.start();
  assert.equal(status().effectiveWorkRule, true);
  const savedLastSuccess = status().lastSuccessAt;
  assert.ok(savedLastSuccess);

  // Turning off managed source flips effectiveWorkRule to false immediately
  first.store.edit("personal", null, { action: "disable", targetLayer: "managedSource" }, first.store.revision());
  first.refreshReceipt();
  assert.equal(status().enabled, false);
  assert.equal(status().effectiveWorkRule, false);
  first.store.edit("personal", null, { action: "enable", targetLayer: "managedSource" }, first.store.revision());
  first.refreshReceipt();
  assert.equal(status().effectiveWorkRule, true);
  await stop1();
  first.db.close();

  // Restart with failing source preserves lastSuccessAt from previous run
  renameSync(root, root + ".missing");
  const second = openWithWork();
  t.after(() => second.db.close());
  await (await second.start())();
  assert.equal(status().state, "rejected");
  assert.equal(status().lastSuccessAt, savedLastSuccess);
  assert.equal(status().effectiveWorkRule, true);
});

test("review regressions: format 1 uniqueness, non-managed library semantics, user-added scope, narrowing from unrestricted, and format 1 withdrawal", async t => {
  const { root, write } = setup(t);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());

  const ENV_A = "11111111-1111-4111-8111-111111111111";
  const ENV_B = "22222222-2222-4222-8222-222222222222";
  const ENV_C = "33333333-3333-4333-8333-333333333333";

  const store = createLibraryStore(db, {
    bundledEntries: [
      { id: "b-g", kind: "instruction", name: "g", purpose: "", instructions: "Bundled g", forRoles: "all", files: {} },
      { id: "b-tet", kind: "instruction", name: "narrow-tet", purpose: "", instructions: "Bundled all", forRoles: "all", files: {} },
      { id: "b-host", kind: "instruction", name: "narrow-host", purpose: "", instructions: "Bundled any host", forRoles: "work", files: {} },
    ],
  });

  // Fault 1: Format 1 sync never returns duplicate (kind, name) rows even with harness-restricted personal override
  store.edit("personal", null, {
    action: "save", kind: "instruction", name: "g", instructions: "Personal codex g", forRoles: "work", harnesses: ["codex"],
  }, store.revision());
  const fmt1 = store.entriesForWorkHost("personal", { environmentId: ENV_A, hostName: "comp-a", includeManaged: false });
  const fmt1Keys = fmt1.map(e => `${e.kind}\0${e.name}`);
  assert.equal(new Set(fmt1Keys).size, fmt1Keys.length, "format 1 must never repeat a (kind, name) key");
  assert.equal(fmt1.filter(e => e.name === "g").length, 1);
  assert.equal(fmt1.find(e => e.name === "g").instructions, "Personal codex g");

  // Fault 2: Libraries without managed candidates keep main's winner-then-filter behavior
  store.edit("personal", null, {
    action: "save", kind: "instruction", name: "narrow-tet", instructions: "Personal Tet only", forRoles: "tet",
  }, store.revision());
  store.edit("personal", null, {
    action: "save", kind: "instruction", name: "narrow-host", instructions: "Personal B only", forRoles: "work", hosts: [ENV_B],
  }, store.revision());
  const workA = store.compileForWork({ environmentId: ENV_A, host: "comp-a", driver: "codex" });
  assert.doesNotMatch(workA.rules, /Bundled all/, "narrowing built-in to Tet must not resurrect built-in for work");
  assert.doesNotMatch(workA.rules, /Bundled any host/, "narrowing built-in to host B must not resurrect built-in on host A");
  assert.equal(store.entriesForWorkHost("personal", { environmentId: ENV_A, hostName: "comp-a" }).some(e => e.name === "narrow-tet" || e.name === "narrow-host"), false);

  // Fault 3: User-added role and host on a personal version of a managed entry are preserved
  write("rules/work-only.md", `---\nname: work-only\nfor: work\n---\nManaged work only`);
  write("rules/host-a.md", `---\nname: host-a\nfor: work\nhosts:\n  - ${ENV_A}\n---\nManaged host A`);
  store.acceptManaged(await readManagedTree(root), new Date().toISOString());

  // User overrides managed work-only rule and deliberately sets forRoles: "all" (adding Tet)
  store.edit("personal", null, {
    action: "save", kind: "instruction", name: "work-only", instructions: "My work+tet rule", forRoles: "all",
  }, store.revision());
  const addedTetRow = store.list("personal").find(e => e.name === "work-only");
  assert.equal(addedTetRow.managedDetached, undefined);
  assert.equal(addedTetRow.managedNarrowed, undefined);
  assert.ok(store.snapshot("personal").context.instructions.some(i => i.name === "work-only" && i.instructions === "My work+tet rule"));

  // User overrides managed work-only rule and switches to forRoles: "tet" -> must NOT be detached!
  store.edit("personal", null, {
    action: "save", kind: "instruction", name: "work-only", instructions: "My tet-only rule", forRoles: "tet",
  }, store.revision());
  const tetOnlyRow = store.list("personal").find(e => e.name === "work-only");
  assert.equal(tetOnlyRow.managedDetached, undefined);
  assert.ok(store.snapshot("personal").context.instructions.some(i => i.name === "work-only" && i.instructions === "My tet-only rule"));

  // Fault 4: Upstream narrows unrestricted managed entry to hosts [ENV_A] and harnesses ["claudeAgent"]
  write("rules/unrestricted.md", "---\nname: unrestricted\nfor: work\n---\nManaged unrestricted v1");
  store.acceptManaged(await readManagedTree(root), new Date().toISOString());
  store.edit("personal", null, {
    action: "save", kind: "instruction", name: "unrestricted", instructions: "My derived copy",
  }, store.revision());
  // Now upstream narrows unrestricted -> hosts: [ENV_A], harnesses: ["claudeAgent"]
  write("rules/unrestricted.md", `---\nname: unrestricted\nfor: work\nhosts:\n  - ${ENV_A}\nharnesses:\n  - claudeAgent\n---\nManaged narrowed v2`);
  store.acceptManaged(await readManagedTree(root), new Date().toISOString());
  const narrowedRow = store.list("personal").find(e => e.name === "unrestricted");
  assert.equal(narrowedRow.managedNarrowed, true);
  assert.match(store.compileForWork({ environmentId: ENV_A, driver: "claudeAgent" }).rules, /My derived copy/);
  assert.doesNotMatch(store.compileForWork({ environmentId: ENV_B, driver: "claudeAgent" }).rules, /My derived copy/, "computer B must not get narrowed derived copy");
  assert.doesNotMatch(store.compileForWork({ environmentId: ENV_A, driver: "codex" }).rules, /My derived copy/, "codex must not get harness-narrowed derived copy");

  // Fault 5 (round 1) + Fault 3 (round 2): Format 1 workers receive effective hosts/harnesses in hosts/harnesses
  const fmt1A = store.entriesForWorkHost("personal", { environmentId: ENV_A, hostName: "comp-a", includeManaged: false });
  const fmt1Narrowed = fmt1A.find(e => e.name === "unrestricted");
  assert.ok(fmt1Narrowed);
  assert.deepEqual(fmt1Narrowed.harnesses, ["claudeAgent"], "format 1 row must carry effective harnesses in harnesses");
  assert.deepEqual(fmt1Narrowed.hosts, [ENV_A], "format 1 row must carry effective hosts in hosts");
  assert.equal(
    store.entriesForWorkHost("personal", { environmentId: ENV_B, hostName: "comp-b", includeManaged: false }).some(e => e.name === "unrestricted"),
    false,
    "format 1 worker on B must not receive narrowed derived copy",
  );
  rmSync(join(root, "rules/unrestricted.md"));
  store.acceptManaged(await readManagedTree(root), new Date().toISOString());
  assert.equal(
    store.entriesForWorkHost("personal", { environmentId: ENV_A, hostName: "comp-a", includeManaged: false }).some(e => e.name === "unrestricted"),
    false,
    "format 1 worker must not receive withdrawn derived copy",
  );
  assert.equal(
    store.entriesForWorkHost("personal", { environmentId: ENV_A, hostName: "comp-a", includeManaged: true }).some(e => e.name === "unrestricted"),
    false,
    "format 2 worker must not receive withdrawn derived copy",
  );
  assert.equal(ENV_C.length > 0, true);
});

test("review round 2: worker/home parity, limited use grant narrowing, explicit host withdrawal, and withdrawn copy fallback", async t => {
  const { root, write } = setup(t);
  const homeDb = new DatabaseSync(":memory:");
  t.after(() => homeDb.close());

  const ENV_HOME = "00000000-0000-4000-8000-000000000000";
  const ENV_A = "11111111-1111-4111-8111-111111111111";
  const ENV_B = "22222222-2222-4222-8222-222222222222";
  const ENV_C = "33333333-3333-4333-8333-333333333333";

  const bundledEntries = [
    { id: "b-x", kind: "instruction", name: "x", purpose: "", instructions: "Bundled x", forRoles: "all", files: {} },
    { id: "b-fall", kind: "instruction", name: "fall", purpose: "", instructions: "Bundled fall", forRoles: "all", files: {} },
  ];
  const homeStore = createLibraryStore(homeDb, { bundledEntries });

  // Fault 1: Built-in "x", managed "x" limited to host B, personal "x" limited to codex.
  // Host A receives [built-in "x", personal "x"] without the managed row.
  // Home and worker (both cache: false and cache: true) must agree: claudeAgent on A gets "Bundled x", codex gets "Personal codex x".
  write("rules/x.md", `---\nname: x\nfor: work\nhosts:\n  - ${ENV_B}\n---\nManaged x on B`);
  homeStore.acceptManaged(await readManagedTree(root), new Date().toISOString());
  homeStore.edit("personal", null, {
    action: "save", kind: "instruction", name: "x", instructions: "Personal codex x", forRoles: "work", hosts: null, harnesses: ["codex"],
  }, homeStore.revision());

  const homeClaudeA = homeStore.compileForWork({ environmentId: ENV_A, host: "comp-a", driver: "claudeAgent" });
  const homeCodexA = homeStore.compileForWork({ environmentId: ENV_A, host: "comp-a", driver: "codex" });
  assert.match(homeClaudeA.rules, /Bundled x/);
  assert.match(homeCodexA.rules, /Personal codex x/);

  for (const cache of [false, true]) {
    const workerDb = new DatabaseSync(":memory:");
    t.after(() => workerDb.close());
    const workerStore = createLibraryStore(workerDb, { defaultsDir: null });
    const controller = createOwnerLibraryController({
      store: workerStore,
      environmentId: ENV_A,
      hostName: "comp-a",
      mode: "synced",
    });
    controller.setSyncRoute("route-1", {
      guidance: { homeEnvironmentId: ENV_HOME, spaceId: "personal", cache },
      request: async ({ method, spaceId, params }) => {
        assert.equal(method, "syncSnapshot");
        const includeManaged = Number(params.guidanceFormat) >= 2;
        const entries = homeStore.entriesForWorkHost(spaceId, {
          environmentId: params.environmentId,
          hostName: params.hostName,
          includeManaged,
        }).map(({ managedVersion: _mv, managedOrigin: _mo, ...row }) => row);
        return {
          status: 200,
          data: {
            value: {
              revision: homeStore.revision(spaceId),
              guidanceFormat: includeManaged ? 2 : 1,
              homeEnvironmentId: ENV_HOME,
              spaceId,
              entries,
            },
          },
        };
      },
    });
    const workerClaude = await controller.snapshot({ driver: "claudeAgent" });
    const workerCodex = await controller.snapshot({ driver: "codex" });
    assert.equal(workerClaude.rules, homeClaudeA.rules, `worker (cache=${cache}) claudeAgent must match home`);
    assert.equal(workerCodex.rules, homeCodexA.rules, `worker (cache=${cache}) codex must match home`);
  }

  // Fault 2: Limited "use" grant (guidanceGrant) and shareableWith enforce effectiveHosts, effectiveHarnesses and managedDetached
  write("rules/shared-rule.md", "---\nname: shared-rule\nfor: work\n---\nManaged shared v1");
  homeStore.acceptManaged(await readManagedTree(root), new Date().toISOString());
  homeStore.edit("personal", null, {
    action: "save", kind: "instruction", name: "shared-rule", instructions: "Personal shared copy", forRoles: "work",
  }, homeStore.revision());
  const sharedEntryId = homeStore.list("personal").find(e => e.name === "shared-rule").id;

  const makeUseGrant = (envId, driver) => {
    const ac = new AbortController();
    const tet = {
      homeEnvironmentId: ENV_HOME,
      guidance: async ({ method, spaceId, params }) => {
        assert.equal(method, "getGuidance");
        const includeManaged = Number(params.guidanceFormat) >= 2;
        const entries = homeStore.list(spaceId, {
          environmentId: params.work?.environmentId,
          excludeForeignLocal: true,
          excludeForeignManaged: true,
          includeManaged,
        });
        return { status: 200, data: { value: { entries } } };
      },
    };
    return guidanceGrant(tet, {
      device: "dev-b",
      guidance: {
        access: "use",
        homeEnvironmentId: ENV_HOME,
        spaceId: "personal",
        environmentId: envId,
        driver,
        instanceId: "inst-1",
        entryIds: [sharedEntryId],
      },
      current: () => true,
      signal: ac.signal,
    });
  };

  const callUse = (grant, envId, driver) => grant({
    method: "getGuidance",
    spaceId: "personal",
    params: { environmentId: envId, threadId: "t-1", driver, instanceId: "inst-1", guidanceFormat: 2 },
  });

  const grantCodexB = makeUseGrant(ENV_B, "codex");
  const grantCodexA = makeUseGrant(ENV_A, "codex");
  const grantClaudeA = makeUseGrant(ENV_A, "claudeAgent");

  // Initially unrestricted -> codex on B gets it
  assert.equal((await callUse(grantCodexB, ENV_B, "codex")).status, 200);

  // Source narrows to hosts: [ENV_A] -> B is denied (409), A still gets it; shareableWith agrees
  write("rules/shared-rule.md", `---\nname: shared-rule\nfor: work\nhosts:\n  - ${ENV_A}\n---\nManaged shared v2`);
  homeStore.acceptManaged(await readManagedTree(root), new Date().toISOString());
  assert.equal((await callUse(grantCodexB, ENV_B, "codex")).status, 409, "narrowed host B must be refused via use grant");
  assert.equal((await callUse(grantCodexA, ENV_A, "codex")).status, 200, "allowed host A must still succeed");
  const sharedRowV2 = homeStore.list("personal").find(e => e.id === sharedEntryId);
  assert.equal(shareableWith(sharedRowV2, { environmentId: ENV_B, driver: "codex" }), false);
  assert.equal(shareableWith(sharedRowV2, { environmentId: ENV_A, driver: "codex" }), true);

  // Source narrows to harnesses: ["claudeAgent"] -> codex on A is refused, claudeAgent on A succeeds
  write("rules/shared-rule.md", `---\nname: shared-rule\nfor: work\nhosts:\n  - ${ENV_A}\nharnesses:\n  - claudeAgent\n---\nManaged shared v3`);
  homeStore.acceptManaged(await readManagedTree(root), new Date().toISOString());
  assert.equal((await callUse(grantCodexA, ENV_A, "codex")).status, 409, "narrowed-out harness codex must be refused via use grant");
  assert.equal((await callUse(grantClaudeA, ENV_A, "claudeAgent")).status, 200, "allowed harness claudeAgent must succeed");
  const sharedRowV3 = homeStore.list("personal").find(e => e.id === sharedEntryId);
  assert.equal(shareableWith(sharedRowV3, { environmentId: ENV_A, driver: "codex" }), false);
  assert.equal(shareableWith(sharedRowV3, { environmentId: ENV_A, driver: "claudeAgent" }), true);

  // Source withdraws -> even claudeAgent on A is refused (managedDetached)
  rmSync(join(root, "rules/shared-rule.md"));
  homeStore.acceptManaged(await readManagedTree(root), new Date().toISOString());
  assert.equal((await callUse(grantClaudeA, ENV_A, "claudeAgent")).status, 409, "withdrawn derived copy must be refused via use grant");
  const sharedRowWithdrawn = homeStore.list("personal").find(e => e.id === sharedEntryId);
  assert.equal(shareableWith(sharedRowWithdrawn, { environmentId: ENV_A, driver: "claudeAgent" }), false);

  // Fault 4: Explicit hosts/harnesses list still withdraws hosts/harnesses that were in origin and removed upstream, while keeping added ones
  write("rules/explicit-ab.md", `---\nname: explicit-ab\nfor: work\nhosts:\n  - ${ENV_A}\n  - ${ENV_B}\n---\nManaged AB`);
  write("rules/explicit-ac.md", `---\nname: explicit-ac\nfor: work\nhosts:\n  - ${ENV_A}\n---\nManaged A`);
  write("rules/explicit-h.md", "---\nname: explicit-h\nfor: work\nharnesses:\n  - codex\n---\nManaged codex");
  homeStore.acceptManaged(await readManagedTree(root), new Date().toISOString());

  homeStore.edit("personal", null, {
    action: "save", kind: "instruction", name: "explicit-ab", instructions: "Personal A only", forRoles: "work", hosts: [ENV_A],
  }, homeStore.revision());
  homeStore.edit("personal", null, {
    action: "save", kind: "instruction", name: "explicit-ac", instructions: "Personal A+C", forRoles: "work", hosts: [ENV_A, ENV_C],
  }, homeStore.revision());
  homeStore.edit("personal", null, {
    action: "save", kind: "instruction", name: "explicit-h", instructions: "Personal codex+claude", forRoles: "work", harnesses: ["codex", "claudeAgent"],
  }, homeStore.revision());

  write("rules/explicit-ab.md", `---\nname: explicit-ab\nfor: work\nhosts:\n  - ${ENV_B}\n---\nManaged B only`);
  write("rules/explicit-ac.md", `---\nname: explicit-ac\nfor: work\nhosts:\n  - ${ENV_B}\n---\nManaged B only`);
  write("rules/explicit-h.md", "---\nname: explicit-h\nfor: work\nharnesses:\n  - antigravity\n---\nManaged antigravity");
  homeStore.acceptManaged(await readManagedTree(root), new Date().toISOString());

  assert.doesNotMatch(homeStore.compileForWork({ environmentId: ENV_A, driver: "codex" }).rules, /Personal A only/, "A must lose explicit-ab when removed upstream");
  assert.doesNotMatch(homeStore.compileForWork({ environmentId: ENV_A, driver: "codex" }).rules, /Personal A\+C/, "A must lose explicit-ac when removed upstream");
  assert.match(homeStore.compileForWork({ environmentId: ENV_C, driver: "codex" }).rules, /Personal A\+C/, "user-added C must stay on explicit-ac");
  assert.doesNotMatch(homeStore.compileForWork({ environmentId: ENV_A, driver: "codex" }).rules, /Personal codex\+claude/, "codex must lose explicit-h when removed upstream");
  assert.match(homeStore.compileForWork({ environmentId: ENV_A, driver: "claudeAgent" }).rules, /Personal codex\+claude/, "user-added claudeAgent must stay on explicit-h");

  // Fault 5: Withdrawn personal copy must NOT hide lower built-in layer, while native disable still silences it
  write("rules/fall.md", "---\nname: fall\nfor: work\n---\nManaged fall");
  homeStore.acceptManaged(await readManagedTree(root), new Date().toISOString());
  homeStore.edit("personal", null, {
    action: "save", kind: "instruction", name: "fall", instructions: "Personal fall", forRoles: "work",
  }, homeStore.revision());
  rmSync(join(root, "rules/fall.md"));
  homeStore.acceptManaged(await readManagedTree(root), new Date().toISOString());

  assert.match(homeStore.compileForWork({ environmentId: ENV_A, driver: "codex" }).rules, /Bundled fall/, "withdrawn personal copy must fall back to built-in underneath");
  const fmt1AfterWithdraw = homeStore.entriesForWorkHost("personal", { environmentId: ENV_A, hostName: "comp-a", includeManaged: false });
  const fmt1Fall = fmt1AfterWithdraw.filter(e => e.name === "fall");
  assert.equal(fmt1Fall.length, 1, "format 1 must return one row per key");
  assert.equal(fmt1Fall[0].instructions, "Bundled fall");

  // Native disable must still silence the item even when built-in exists underneath
  homeStore.edit("personal", null, {
    action: "disable", kind: "instruction", name: "fall",
  }, homeStore.revision());
  assert.doesNotMatch(homeStore.compileForWork({ environmentId: ENV_A, driver: "codex" }).rules, /Bundled fall/, "native disable must still silence the item");
});
