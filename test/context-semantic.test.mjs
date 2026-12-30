// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { lookupContext } from "../build/seszat/tet/context-lookup.mjs";
import { createEmbeddings } from "../build/seszat/tet/embeddings.mjs";
import { createLibrary } from "../build/seszat/tet/library.mjs";

function fixture(overrides = {}) {
  const caller = { id: "personal", seesOthers: true };
  const space = { id: "sp", name: "Library", visibleToOthers: true };
  const project = { id: "p", kataProject: "Library", parentId: "sp", visibleToOthers: true };
  const rows = [caller, space, project];
  const services = {
    owner: "owner", access: () => ({ caller, rows }), topics: { read: () => ({ topics: [] }) },
    read: async (target, name) => ({ name, revisionId: "rev", text: `**Gate hours.** ${target.id}` }),
    ...overrides,
  };
  const lookup = (args = {}) => lookupContext(services, { scope: { projects: ["Library"] }, query: "gate", ...args }, AbortSignal.timeout(2000));
  return { caller, space, project, services, lookup };
}

// Controlled 1024-dim OpenAI embeddings mock using neutral garden/library concepts.
function mockOpenAiEmbeddings(t, { onRequest } = {}) {
  const requests = [];
  const encode = text => {
    const vec = Array(1024).fill(0);
    const s = String(text).toLowerCase();
    // Axis 0: temporary visitor pass / 24h expiry (EN + colloquial PL)
    if (/visitor pass|24 hours|expires|przepustk|wygas|jutro rano|gości/.test(s)) vec[0] += 1;
    // Axis 1: quiet hours / phone notifications (EN + colloquial PL)
    if (/quiet hours|phone alerts|mute|telefon|powiadom|cisza nocn|brzęcz/.test(s)) vec[1] += 1;
    // Axis 2: evening watering / seedlings exception (EN + colloquial PL)
    if (/water.*evening|seedling|podlew|sadzonk|wieczor|rano|porann/.test(s)) vec[2] += 1;
    // Axis 3: backup / copies count (EN + colloquial PL)
    if (/backup|two copies|kopi|archiw/.test(s)) vec[3] += 1;
    // Axis 4: garden fence / green paint
    if (/fence|green paint|ogrodzen|płot/.test(s)) vec[4] += 1;
    const norm = Math.hypot(...vec);
    return norm > 0 ? vec.map(v => v / norm) : vec;
  };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const payload = JSON.parse(init.body);
    requests.push({ url, payload });
    if (onRequest) {
      const custom = await onRequest({ url, payload });
      if (custom) return custom;
    }
    assert.equal(url, "https://api.openai.com/v1/embeddings");
    assert.equal(payload.model, "text-embedding-3-large");
    assert.equal(payload.dimensions, 1024);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: payload.input.map((text, index) => ({ index, embedding: encode(text) })),
      }),
    };
  });
  return requests;
}

function createTestDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE lib_messages (seq INTEGER PRIMARY KEY, thread TEXT, id TEXT, body TEXT);
    CREATE TABLE lib_revisions (seq INTEGER PRIMARY KEY, id TEXT, spaceId TEXT, revisionId TEXT, data TEXT, bytes BLOB);
    CREATE TABLE lib_threads (key TEXT PRIMARY KEY, spaceId TEXT);
    CREATE TABLE lib_access (reader TEXT, source TEXT);
    CREATE TABLE lib_removed (key TEXT);
  `);
  return db;
}

test("semantic lookup matches colloquial Polish to English decisions, finds two rules, reuses vectors on reorder, and updates only changed exceptions", async t => {
  using db = createTestDb();
  const requests = mockOpenAiEmbeddings(t);
  const embeddings = createEmbeddings(db, { lib: {}, hosts: new Map(), home: {}, config: {}, owner: "owner" });
  t.after(() => embeddings.close());

  // Default provider is local (no external API calls).
  assert.equal(embeddings.settings().provider, "local");
  assert.equal(requests.length, 0);

  // Switch to OpenAI 3-large@1024 (explicit owner choice).
  await embeddings.settings({ provider: "openai", apiKey: "sk-test-key" });
  await embeddings.sync();
  assert.equal(embeddings.settings().ready, true);

  let spaceDecisions = `# Shared decisions

**Temporary visitor pass expires after 24 hours.** Visitors receive a one-day pass at reception.

**Mute phone alerts overnight.** Quiet hours run from 22:00 to 07:00.
`;
  let projectDecisions = `# Project decisions

**Water the garden in the evening.** Less water evaporates.

Exceptions: seedlings get water in the morning.

**Keep two backup copies.** One local and one offsite.

## Drafts

**Try solar lights.** Unconfirmed draft about visitor pass.

## History

**Old visitor pass.** Previously lasted 48 hours.
`;
  let spaceRev = "s-rev-1";
  let projRev = "p-rev-1";

  const { services, lookup } = fixture({
    embeddings,
    topics: { read: () => ({ topics: [{ category: "current", targetSpaceId: "p", targetPath: "guide.md", targetItemId: "guide-1", title: "Garden guide" }] }) },
    read: async (target, name) => {
      if (name === "guide.md") return { name, itemId: "guide-1", revisionId: "g-1", text: "# Guide\n\nGarden fence painting guide." };
      if (target.id === "sp") return { name, itemId: "dec-sp", revisionId: spaceRev, text: spaceDecisions };
      return { name, itemId: "dec-p", revisionId: projRev, text: projectDecisions };
    },
  });

  // Cold paid index: querying before decisions are indexed must NOT bulk-embed on the query path.
  const beforeCold = requests.length;
  const cold = await lookup({ query: "czy przepustka dla gości wygasa jutro rano?" });
  assert.equal(cold.semantic, false);
  assert.equal(cold.index.total, 4);
  assert.equal(requests.length, beforeCold);

  // Explicitly index authorized decision sources (per-entry vectors, drafts/history excluded).
  const synced = await embeddings.syncDecisions([
    { sourceId: "sp", itemId: "dec-sp", revisionId: spaceRev, text: spaceDecisions },
    { sourceId: "p", itemId: "dec-p", revisionId: projRev, text: projectDecisions },
  ], { owner: "owner" });
  assert.equal(synced.indexed, 4);
  assert.equal(db.prepare("SELECT count(*) n FROM tet_decision_vectors").get().n, 4);
  // Descriptions and search_history vectors remain untouched.
  assert.equal(db.prepare("SELECT count(*) n FROM tet_vectors").get().n, 0);

  // 1. Colloquial Polish question -> English decision entry.
  const plToEn = await lookup({ query: "czy przepustka dla gości wygasa jutro rano?" });
  assert.equal(plToEn.status, "ok");
  assert.equal(plToEn.semantic, true);
  assert.equal(plToEn.decisions[0].title, "Temporary visitor pass expires after 24 hours");
  assert.equal(plToEn.decisions[0].reason, "semantic");
  assert.match(plToEn.decisions[0].text, /one-day pass at reception/);
  assert.doesNotMatch(JSON.stringify(plToEn), /solar lights|48 hours/);

  // 2. Question needing two decisions across Space + project returns both.
  const twoRules = await lookup({ query: "przepustka dla gości i dwie kopie archiwum" });
  assert.equal(twoRules.semantic, true);
  const foundTitles = twoRules.decisions.map(d => d.title);
  assert.ok(foundTitles.includes("Temporary visitor pass expires after 24 hours"));
  assert.ok(foundTitles.includes("Keep two backup copies"));

  // 3. Short follow-up with misleading topic still surfaces the bare-question match.
  const followUp = await lookup({ query: "ogrodzenie i płot: a na telefonie?" });
  assert.equal(followUp.semantic, true);
  assert.ok(followUp.decisions.some(d => d.title === "Mute phone alerts overnight"));

  // 4. Reordering entries in decisions.md must NOT re-embed entries and must return current IDs/lines/text.
  spaceDecisions = `# Shared decisions

**Mute phone alerts overnight.** Quiet hours run from 22:00 to 07:00.

**Temporary visitor pass expires after 24 hours.** Visitors receive a one-day pass at reception.
`;
  spaceRev = "s-rev-2";
  const beforeReorder = requests.length;
  const afterReorder = await lookup({ query: "czy przepustka dla gości wygasa?" });
  assert.equal(requests.length - beforeReorder, 1);
  assert.equal(afterReorder.semantic, true);
  assert.equal(afterReorder.decisions[0].title, "Temporary visitor pass expires after 24 hours");
  assert.equal(afterReorder.decisions[0].revisionId, "s-rev-2");
  assert.equal(afterReorder.decisions[0].line, 5);
  const reopened = await lookup({ ids: [afterReorder.decisions[0].id] });
  assert.equal(reopened.status, "ok");
  assert.equal(reopened.decisions[0].title, "Temporary visitor pass expires after 24 hours");

  // 5. Editing an exception in 1 entry re-embeds ONLY that 1 entry, drops the old digest, and quotes current text.
  projectDecisions = projectDecisions.replace(
    "Exceptions: seedlings get water in the morning.",
    "Exceptions: seedlings and herbs get water at dawn.",
  );
  projRev = "p-rev-2";
  const beforeEdit = requests.length;
  const afterEdit = await lookup({ query: "kiedy podlewamy sadzonki?" });
  const editCalls = requests.slice(beforeEdit);
  assert.equal(editCalls.length, 2);
  assert.equal(editCalls[0].payload.input.length, 1);
  assert.match(editCalls[0].payload.input[0], /seedlings and herbs get water at dawn/);
  assert.equal(afterEdit.semantic, true);
  assert.equal(afterEdit.decisions[0].title, "Water the garden in the evening");
  assert.match(afterEdit.decisions[0].text, /seedlings and herbs get water at dawn/);
  assert.equal(db.prepare("SELECT count(*) n FROM tet_decision_vectors").get().n, 4);

  // 6. Disconnected source: offline project does not leak its cached vectors; reachable Space still works.
  const originalRead = services.read;
  services.read = async (target, name) => {
    if (target.id === "p") throw new Error("Storage host offline");
    return originalRead(target, name);
  };
  const disconnected = await lookup({ query: "kiedy podlewamy sadzonki i cisza nocna?" });
  assert.equal(disconnected.status, "partial");
  assert.equal(disconnected.semantic, true);
  assert.ok(disconnected.decisions.every(d => d.project === undefined));
  assert.doesNotMatch(JSON.stringify(disconnected), /Water the garden|backup copies/);
  services.read = originalRead;
});

test("model change, missing external consent, access revocation and provider errors fail safe without silent switching", async t => {
  using db = createTestDb();
  let failApi = false;
  const requests = mockOpenAiEmbeddings(t, {
    onRequest: async () => (failApi ? { ok: false, status: 503, json: async () => ({}) } : null),
  });
  const embeddings = createEmbeddings(db, { lib: {}, hosts: new Map(), home: {}, config: {}, owner: "owner" });
  t.after(() => embeddings.close());
  await embeddings.settings({ provider: "openai", apiKey: "sk-test-key" });
  await embeddings.sync();

  const md = "# Decisions\n\n**Mute phone alerts overnight.** Quiet hours run from 22:00 to 07:00.\n\n**Paint the fence green.** Matches the gate.\n";
  const { caller, services, lookup } = fixture({
    embeddings,
    read: async (target, name) => ({ name, itemId: `dec-${target.id}`, revisionId: "r1", text: md }),
  });

  await embeddings.syncDecisions([
    { sourceId: "sp", itemId: "dec-sp", revisionId: "r1", text: md },
    { sourceId: "p", itemId: "dec-p", revisionId: "r1", text: md },
  ], { owner: "owner" });

  // 1. Missing external consent: 0 OpenAI calls, no silent switch to local, word/index/ids still work immediately.
  const beforeNoConsent = requests.length;
  services.allowExternal = false;
  const noConsent = await lookup({ query: "fence" });
  assert.equal(requests.length, beforeNoConsent);
  assert.equal(noConsent.status, "ok");
  assert.equal(noConsent.semantic, false);
  assert.equal(noConsent.decisions[0].title, "Paint the fence green");
  assert.equal(noConsent.decisions[0].reason, "words");
  const openedNoConsent = await lookup({ ids: [noConsent.decisions[0].id] });
  assert.equal(openedNoConsent.status, "ok");
  services.allowExternal = true;

  // 2. Provider error (503): no silent switch, word search & index immediately succeed with semantic: false.
  failApi = true;
  const onError = await lookup({ query: "fence" });
  assert.equal(onError.status, "ok");
  assert.equal(onError.semantic, false);
  assert.equal(onError.decisions[0].title, "Paint the fence green");
  assert.equal(onError.decisions[0].reason, "words");
  failApi = false;

  // 3. Access revocation before processing: returns unavailable with 0 OpenAI calls.
  const beforeRevoke = requests.length;
  caller.seesOthers = false;
  const revoked = await lookup({ query: "cisza nocna" });
  assert.deepEqual(revoked, { status: "unavailable", partial: true });
  assert.equal(requests.length, beforeRevoke);
  caller.seesOthers = true;

  // 4. Incompatible model/dimension rows are rejected and purged on model switch.
  db.prepare(`INSERT INTO tet_decision_vectors (owner,sourceId,docKey,digest,revisionId,provider,model,dimensions,vector)
    VALUES ('owner','sp','dec-sp','stale-digest','r0','openai','text-embedding-3-large@3072',3072,?)`).run(new Uint8Array(3072 * 4));
  await embeddings.settings({ provider: "local" });
  assert.equal(db.prepare("SELECT count(*) n FROM tet_decision_vectors").get().n, 0);
  // Before local indexing finishes (ready === false), lookup returns immediately with word hits and semantic: false.
  assert.equal(embeddings.settings().ready, false);
  const whileIndexing = await lookup({ query: "fence" });
  assert.equal(whileIndexing.status, "ok");
  assert.equal(whileIndexing.semantic, false);
  assert.equal(whileIndexing.decisions[0].title, "Paint the fence green");
});

test("background embeddings.sync indexes decisions.md per entry from library and purges deleted entries and removed files", async t => {
  using db = new DatabaseSync(":memory:");
  const lib = createLibrary(db);
  const garden = lib.createSpace({ name: "Garden", seesOthers: true, visibleToOthers: true });
  const md1 = "# Decisions\n\n**Temporary visitor pass expires after 24 hours.** Visitors receive a one-day pass.\n\n**Keep two backup copies.** One local and one offsite.\n";
  const saved = lib.note(garden.id, { name: "decisions.md", text: md1 });

  const requests = mockOpenAiEmbeddings(t);
  const embeddings = createEmbeddings(db, { lib, hosts: new Map(), home: {}, config: {}, owner: "owner" });
  t.after(() => embeddings.close());
  await embeddings.settings({ provider: "openai", apiKey: "sk-test-key" });
  await embeddings.sync();

  // Per-entry decision vectors were indexed during background sync (2 entries, separate from tet_vectors).
  assert.equal(db.prepare("SELECT count(*) n FROM tet_decision_vectors WHERE sourceId=?").get(garden.id).n, 2);

  // Deleting one entry in a new revision removes its orphaned vector and does NOT re-embed the surviving entry.
  const md2 = "# Decisions\n\n**Temporary visitor pass expires after 24 hours.** Visitors receive a one-day pass.\n";
  lib.note(garden.id, { id: saved.id, baseRevisionId: saved.revisionId, name: "decisions.md", text: md2 });
  const beforeSecondSync = requests.length;
  await embeddings.sync();
  assert.equal(db.prepare("SELECT count(*) n FROM tet_decision_vectors WHERE sourceId=?").get(garden.id).n, 1);
  // Only the whole-file library revision changed; no decision entry was re-embedded (the surviving entry kept its digest).
  const decisionBatches = requests.slice(beforeSecondSync).filter(r => r.payload.input.every(t => !t.startsWith("decisions.md\n")));
  assert.equal(decisionBatches.length, 0);

  // When decisions.md returns 404/null in lookupContext, its cached decision vectors are pruned.
  const caller = { id: "personal", seesOthers: true };
  const rows = [caller, { id: garden.id, name: "Garden", visibleToOthers: true }];
  const res = await lookupContext(
    {
      owner: "owner",
      embeddings,
      access: () => ({ caller, rows }),
      topics: { read: () => ({ topics: [] }) },
      read: async () => null,
    },
    { scope: { space: garden.id }, query: "przepustka" },
    AbortSignal.timeout(2000),
  );
  assert.equal(res.semantic, false);
  assert.equal(db.prepare("SELECT count(*) n FROM tet_decision_vectors WHERE sourceId=?").get(garden.id).n, 0);
});

test("remote Space decisions backfill from authorized remote read when cache and vectors are empty, and keep vectors across mismatched home/host itemIds", async t => {
  using db = new DatabaseSync(":memory:");
  const lib = createLibrary(db);
  const remote = lib.createSpace({ name: "Remote", seesOthers: true, visibleToOthers: true });
  db.exec(`
    CREATE TABLE lib_space_files (
      spaceId TEXT NOT NULL,
      itemId TEXT NOT NULL,
      revisionId TEXT NOT NULL,
      relPath TEXT NOT NULL,
      searchable TEXT NOT NULL,
      diskMtimeNs INTEGER,
      diskSize INTEGER,
      sha256 TEXT,
      words TEXT,
      deleted INTEGER NOT NULL DEFAULT 0,
      dataless INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE lib_file_migrations (itemId TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE lib_storage_cursors (hostId TEXT PRIMARY KEY, cursor INTEGER NOT NULL, updatedAt TEXT NOT NULL);
  `);

  const entries = [
    "**Temporary visitor pass expires after 24 hours.** Visitors receive a one-day pass at reception.",
    ...Array.from({ length: 11 }, (_, i) => `**Remote rule ${i + 2}.** Standard operating clause number ${i + 2}.`),
  ];
  const rawMarkdown = `# Remote decisions\n\n${entries.join("\n\n")}\n`;
  const foldedWords = "decisions.md remote decisions temporary visitor pass expires after 24 hours";

  db.prepare(`INSERT INTO lib_space_files (spaceId, itemId, revisionId, relPath, searchable, sha256, words, deleted, dataless)
    VALUES (?, 'home-item-1', 'rev-1', 'decisions.md', 'text', 'sha-1', ?, 0, 0)`).run(remote.id, foldedWords);
  // Saved cursor with no new remote changes (e.g. upgraded home or restart + model switch).
  db.prepare(`INSERT INTO lib_storage_cursors (hostId, cursor, updatedAt) VALUES ('remote-host', 42, '2026-12-29T00:00:00Z')`).run();

  // Cold start: remote raw text cache is empty and tet_decision_vectors is empty.
  const libWithSpaceFiles = {
    ...lib,
    spaceFiles: {
      enabled: true,
      readTextForEmbedding(_sp, row, { rawOnly = false } = {}) {
        return rawOnly ? null : row.words;
      },
    },
  };

  let remoteOffline = false;
  let remoteReads = 0;
  const readDecision = async (_sp, name, { recheck }) => {
    remoteReads++;
    if (remoteOffline) throw new Error("Storage host offline");
    if (recheck && !recheck()) return null;
    return { name, itemId: "host-item-99", revisionId: "rev-1", text: rawMarkdown };
  };

  const requests = mockOpenAiEmbeddings(t);
  const embeddings = createEmbeddings(db, { lib: libWithSpaceFiles, hosts: new Map(), home: {}, config: {}, owner: "owner", readDecision });
  t.after(() => embeddings.close());
  await embeddings.settings({ provider: "openai", apiKey: "sk-test-key" });

  // First background sync with empty cache and no vectors: backfills via authorized readDecision.
  await embeddings.sync();
  assert.equal(remoteReads, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM tet_decision_vectors WHERE sourceId=?").get(remote.id).n, 12);

  // Lookup reads from the storage host, which returns a different itemId ('host-item-99').
  const caller = { id: "personal", seesOthers: true };
  const rows = [caller, { id: remote.id, name: "Remote", visibleToOthers: true }];
  const lookup = query => lookupContext(
    {
      owner: "owner",
      embeddings,
      access: () => ({ caller, rows }),
      topics: { read: () => ({ topics: [] }) },
      read: async () => ({ name: "decisions.md", itemId: "host-item-99", revisionId: "rev-1", text: rawMarkdown }),
    },
    { scope: { space: remote.id }, query },
    AbortSignal.timeout(2000),
  );

  const beforeLookup = requests.length;
  const first = await lookup("czy przepustka dla gości wygasa jutro rano?");
  assert.equal(first.status, "ok");
  assert.equal(first.semantic, true);
  assert.equal(first.decisions[0].title, "Temporary visitor pass expires after 24 hours");
  // Only the query itself was sent (1 request); no vectors were wiped or re-embedded.
  assert.equal(requests.length - beforeLookup, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM tet_decision_vectors WHERE sourceId=?").get(remote.id).n, 12);

  // Second background sync with empty cache sends zero decision entries and makes zero remote reads.
  const beforeSecondSync = requests.length;
  const readsBeforeSecondSync = remoteReads;
  await embeddings.sync();
  assert.equal(requests.length, beforeSecondSync);
  assert.equal(remoteReads, readsBeforeSecondSync);
  assert.equal(db.prepare("SELECT count(*) n FROM tet_decision_vectors WHERE sourceId=?").get(remote.id).n, 12);

  // Offline remote host during a revision change preserves existing good vectors.
  db.prepare(`UPDATE lib_space_files SET revisionId='rev-2' WHERE spaceId=?`).run(remote.id);
  remoteOffline = true;
  await embeddings.sync();
  assert.equal(db.prepare("SELECT count(*) n FROM tet_decision_vectors WHERE sourceId=?").get(remote.id).n, 12);
});
