// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { heldProjects } from "../shared/spaces.mjs";
import { createLibrary } from "../tet/library.mjs";
import { createSpaceTopics, listAssignableTopicDocuments } from "../tet/space-topics.mjs";

function openTestStore(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-space-topics-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(join(dir, "tet.sqlite"));
  db.exec("PRAGMA foreign_keys=ON;");
  t.after(() => db.close());
  const lib = createLibrary(db, ref => ref, {
    storage: { tetDir: dir, localHostId: "home" },
  });
  const topics = createSpaceTopics(db, lib);
  const spaceCtx = spaceId => {
    const all = lib.spaces();
    const space = all.find(s => s.id === spaceId);
    assert.ok(space, `Missing space ${spaceId}`);
    const projects = heldProjects(all, space.id, space.archived);
    return { space, context: { allowedSpaces: [space, ...projects], projects } };
  };
  const read = spaceId => {
    const { space, context } = spaceCtx(spaceId);
    return topics.read(space, context);
  };
  const edit = (spaceId, params) => {
    const { space, context } = spaceCtx(spaceId);
    return topics.edit(space, params, context);
  };
  return { dir, db, lib, topics, read, edit };
}

test("Space topic index supports multi-entry links, cross-project backups, repo-less Space, and preserves manual edits across supplements", async t => {
  const { lib, read, edit } = openTestStore(t);
  const ops = lib.createSpace({ name: "Operations" });
  const notesSpace = lib.createSpace({ name: "Garden Notes" });

  // Create 3 projects inside Operations Space (simulating mail, server, cloud)
  lib.linkProjects([
    { id: "kata-01h0000000000000000000001", name: "mail-app", parentId: ops.id },
    { id: "kata-01h0000000000000000000002", name: "server-ops", parentId: ops.id },
    { id: "kata-01h0000000000000000000003", name: "cloud-sync", parentId: ops.id },
  ]);
  const mailProj = lib.space("kata-01h0000000000000000000001");
  const dbProj = lib.space("kata-01h0000000000000000000002");
  const cloudProj = lib.space("kata-01h0000000000000000000003");

  // Create controlled fictional documents (Space-level, multi-project, and repo-less Space)
  const decideOrig = "# To decide\n\nOpen questions waiting for the owner.\n";
  const decideWrite = await lib.spaceFiles.write(ops, "to-decide.md", { text: decideOrig, baseRevisionId: null });
  const mailWrite = await lib.spaceFiles.write(mailProj, "mail-backup.md", { text: "# Mail backup\nDaily snapshot.\n", baseRevisionId: null });
  const dbWrite = await lib.spaceFiles.write(dbProj, "db-backup.md", { text: "# DB backup\nPostgres dump.\n", baseRevisionId: null });
  const cloudWrite = await lib.spaceFiles.write(cloudProj, "cloud-backup.md", { text: "# Cloud backup\nOffsite copy.\n", baseRevisionId: null });
  const gardenWrite = await lib.spaceFiles.write(notesSpace, "compost-plan.md", { text: "# Compost\nSpring beds.\n", baseRevisionId: null });

  // Repo-less Space works without any projects
  const gardenArea = edit(notesSpace.id, {
    action: "upsertArea",
    category: "plans",
    title: "Spring garden",
    description: "Seasonal work without a repository.",
  });
  edit(notesSpace.id, {
    action: "upsertTopic",
    areaId: gardenArea.areaId,
    title: "Compost beds",
    description: "Where to place new beds.",
    targetSpaceId: notesSpace.id,
    targetPath: "compost-plan.md",
  });
  const gardenRead = read(notesSpace.id);
  assert.equal(gardenRead.projects.length, 0);
  assert.equal(gardenRead.topics.length, 1);
  assert.equal(gardenRead.topics[0].targetPath, "compost-plan.md");
  assert.equal(gardenRead.topics[0].available, true);

  // Caretaker supplement seeds Operations with areas and topics (including 3 entries for to-decide.md and cross-project backups)
  const seeded = edit(ops.id, {
    action: "supplement",
    areas: [
      { id: "area-caretaker", category: "current", title: "Caretaker", description: "How the caretaker coordinates work." },
      { id: "area-tasks", category: "current", title: "Tasks", description: "How open work is tracked." },
      { id: "area-backups", category: "current", title: "Backups", description: "Where backups go across projects." },
      { id: "area-history", category: "history", title: "Completed migrations", description: "Older settled plans." },
    ],
    topics: [
      { id: "t-dec-1", areaId: "area-caretaker", title: "To decide", description: "Escalation rules.", targetSpaceId: ops.id, targetPath: "to-decide.md" },
      { id: "t-dec-2", areaId: "area-tasks", title: "To decide", description: "Decision queue in tasks.", targetSpaceId: ops.id, targetPath: "to-decide.md" },
      { id: "t-dec-3", areaId: "area-backups", title: "To decide", description: "Backup policy questions.", targetSpaceId: ops.id, targetPath: "to-decide.md" },
      { id: "t-b-mail", areaId: "area-backups", title: "Mail snapshots", description: "Online mail archive.", targetSpaceId: mailProj.id, targetPath: "mail-backup.md" },
      { id: "t-b-db", areaId: "area-backups", title: "Database dumps", description: "Nightly SQL dumps.", targetSpaceId: dbProj.id, targetPath: "db-backup.md" },
    ],
  });
  assert.equal(seeded.areas.length, 4);
  assert.equal(seeded.topics.length, 5);
  assert.equal(seeded.summary.addedAreas, 4);
  assert.equal(seeded.summary.addedTopics, 5);

  // One document has 3 entries with the exact same itemId and zero content duplication
  const decideEntries = seeded.topics.filter(item => item.targetPath === "to-decide.md");
  assert.equal(decideEntries.length, 3);
  assert.equal(new Set(decideEntries.map(item => item.targetItemId)).size, 1);

  // User renames an area, renames a topic, reorders topics, removes one topic, restores via Undo, then deletes again
  edit(ops.id, {
    action: "upsertArea",
    id: "area-backups",
    category: "current",
    title: "My Backup Map",
    description: "Custom description kept by user.",
  });
  edit(ops.id, {
    action: "upsertTopic",
    id: "t-b-mail",
    areaId: "area-backups",
    title: "Email recovery guide",
    description: "User custom note.",
    targetSpaceId: mailProj.id,
    targetPath: "mail-backup.md",
  });
  edit(ops.id, {
    action: "reorderTopics",
    areaId: "area-backups",
    topicIds: ["t-b-db", "t-b-mail", "t-dec-3"],
  });
  const afterDelete = edit(ops.id, { action: "deleteTopic", id: "t-dec-3" });
  assert.ok(!afterDelete.topics.some(item => item.id === "t-dec-3"));

  // Undo restores it cleanly
  const afterRestore = edit(ops.id, { action: "restoreTopic", topic: afterDelete.removed });
  assert.ok(afterRestore.topics.some(item => item.id === "t-dec-3"));
  edit(ops.id, { action: "deleteTopic", id: "t-dec-3" });

  // Caretaker supplements again: tries to overwrite renamed area/topic, resurrect deleted topic, and add a new cloud-backup topic
  const supplemented = edit(ops.id, {
    action: "supplement",
    areas: [
      { id: "area-backups", category: "current", title: "Backups", description: "Caretaker default description." },
    ],
    topics: [
      { id: "t-b-mail", areaId: "area-backups", title: "Mail snapshots", description: "Caretaker overwrite attempt.", targetSpaceId: mailProj.id, targetPath: "mail-backup.md" },
      { id: "t-dec-3", areaId: "area-backups", title: "To decide", description: "Resurrect attempt.", targetSpaceId: ops.id, targetPath: "to-decide.md" },
      { id: "t-b-cloud", areaId: "area-backups", title: "Offsite cloud backup", description: "Added by supplement.", targetSpaceId: cloudProj.id, targetPath: "cloud-backup.md" },
    ],
  });

  // Verify ALL manual edits survived AND new topic was appended at the end
  const backupsArea = supplemented.areas.find(a => a.id === "area-backups");
  assert.equal(backupsArea.title, "My Backup Map");
  assert.equal(backupsArea.description, "Custom description kept by user.");

  const backupTopics = supplemented.topics.filter(item => item.areaId === "area-backups");
  assert.deepEqual(backupTopics.map(item => item.id), ["t-b-db", "t-b-mail", "t-b-cloud"]);
  assert.equal(backupTopics[1].title, "Email recovery guide");
  assert.equal(backupTopics[1].description, "User custom note.");
  assert.ok(!backupTopics.some(item => item.id === "t-dec-3"));

  // Fresh read (as another client) sees the exact persisted layout
  const reopened = read(ops.id);
  assert.deepEqual(reopened.topics.filter(item => item.areaId === "area-backups").map(item => item.id), ["t-b-db", "t-b-mail", "t-b-cloud"]);

  // Original files and revisions are completely untouched
  const decideRead = lib.spaceFiles.read(ops, "to-decide.md");
  assert.equal(decideRead.text, decideOrig);
  assert.equal(decideRead.revisionId, decideWrite.revisionId);
  assert.equal(lib.spaceFiles.read(mailProj, "mail-backup.md").revisionId, mailWrite.revisionId);
  assert.equal(lib.spaceFiles.read(dbProj, "db-backup.md").revisionId, dbWrite.revisionId);
  assert.equal(lib.spaceFiles.read(cloudProj, "cloud-backup.md").revisionId, cloudWrite.revisionId);
  assert.equal(lib.spaceFiles.read(notesSpace, "compost-plan.md").revisionId, gardenWrite.revisionId);
});

test("Topic index survives file rename via itemId and prevents leaks on project move or cross-Space access", async t => {
  const { lib, read, edit } = openTestStore(t);
  const spaceA = lib.createSpace({ name: "Space Alpha" });
  const spaceB = lib.createSpace({ name: "Space Beta" });
  lib.linkProjects([
    { id: "kata-01h0000000000000000000011", name: "alpha-proj", parentId: spaceA.id },
    { id: "kata-01h0000000000000000000012", name: "beta-proj", parentId: spaceB.id },
  ]);
  const alphaProj = lib.space("kata-01h0000000000000000000011");
  const betaProj = lib.space("kata-01h0000000000000000000012");

  const orig = await lib.spaceFiles.write(alphaProj, "roadmap.md", { text: "# Roadmap\nOriginal text.\n", baseRevisionId: null });
  await lib.spaceFiles.write(betaProj, "secret-beta.md", { text: "# Secret\nPrivate.\n", baseRevisionId: null });

  const area = edit(spaceA.id, {
    action: "upsertArea",
    category: "current",
    title: "Architecture",
  });
  edit(spaceA.id, {
    action: "upsertTopic",
    areaId: area.areaId,
    title: "Custom Roadmap Name",
    description: "Should survive rename and disappear on project move.",
    targetSpaceId: alphaProj.id,
    targetPath: "roadmap.md",
  });

  // Cross-Space assignment is rejected (403)
  assert.throws(
    () => edit(spaceA.id, {
      action: "upsertTopic",
      areaId: area.areaId,
      title: "Leak attempt",
      targetSpaceId: betaProj.id,
      targetPath: "secret-beta.md",
    }),
    err => err.status === 403,
  );

  // Rename file through Nostreka -> topic still resolves to renamed path via itemId
  lib.spaceFiles.move(alphaProj, "roadmap.md", "architecture-roadmap.md", { baseRevisionId: orig.revisionId });
  const afterRename = read(spaceA.id);
  assert.equal(afterRename.topics.length, 1);
  assert.equal(afterRename.topics[0].targetPath, "architecture-roadmap.md");
  assert.equal(afterRename.topics[0].title, "Custom Roadmap Name");
  assert.equal(afterRename.topics[0].available, true);

  // Move project alpha-proj to Space Beta -> Space Alpha no longer leaks its topic title, description or path
  lib.updateSpace(alphaProj.id, { parentId: spaceB.id });
  const afterMove = read(spaceA.id);
  assert.equal(afterMove.topics.length, 0);
  assert.ok(!JSON.stringify(afterMove).includes("Custom Roadmap Name"));
  assert.ok(!JSON.stringify(afterMove).includes("architecture-roadmap.md"));
});

test("Assignable topic documents include files in subfolders and can be assigned", async t => {
  const { lib, read, edit } = openTestStore(t);
  const space = lib.createSpace({ name: "Engineering" });
  lib.linkProjects([
    { id: "kata-01h0000000000000000000021", name: "core-app", parentId: space.id },
  ]);
  const proj = lib.space("kata-01h0000000000000000000021");

  lib.spaceFiles.mkdir(space, "notes");
  await lib.spaceFiles.write(space, "notes/plan.md", { text: "# Plan\nSubfolder plan.\n", baseRevisionId: null });
  lib.spaceFiles.mkdir(proj, "docs");
  lib.spaceFiles.mkdir(proj, "docs/rfc");
  await lib.spaceFiles.write(proj, "docs/rfc/storage.md", { text: "# Storage RFC\nNested doc.\n", baseRevisionId: null });

  const listed = await listAssignableTopicDocuments({
    space,
    projects: [proj],
    spaceFiles: lib.spaceFiles,
    documentType: name => /\.(md|txt|html)$/i.test(name),
  });
  assert.equal(listed.partial, false);
  assert.deepEqual(
    listed.documents.map(d => [d.projectName, d.path]),
    [
      [null, "notes/plan.md"],
      ["core-app", "docs/rfc/storage.md"],
    ],
  );

  const area = edit(space.id, { action: "upsertArea", category: "plans", title: "Roadmaps" });
  const nestedDoc = listed.documents.find(d => d.path === "docs/rfc/storage.md");
  edit(space.id, {
    action: "upsertTopic",
    areaId: area.areaId,
    title: "Storage RFC",
    description: "Nested document from subfolder.",
    targetSpaceId: nestedDoc.spaceId,
    targetPath: nestedDoc.path,
    targetItemId: nestedDoc.itemId,
  });

  const index = read(space.id);
  assert.equal(index.topics.length, 1);
  assert.equal(index.topics[0].targetPath, "docs/rfc/storage.md");
  assert.equal(index.topics[0].available, true);
});

test("Assignable topic documents traverse deeply nested folders (>16 levels) and enforce timeout on slow sync list()", async () => {
  const space = { id: "space-deep", name: "Deep" };
  const deepSegments = Array.from({ length: 18 }, (_, i) => `d${i + 1}`);
  const deepPath = `${deepSegments.join("/")}/plan.md`;

  const deepSpaceFiles = {
    enabled: true,
    effectiveBinding: () => ({ storageHostId: "local", storageRootId: "root" }),
    isLocalHost: () => true,
    list: (_sp, dirPath) => {
      const depth = dirPath ? dirPath.split("/").length : 0;
      if (depth < deepSegments.length) {
        const name = deepSegments[depth];
        return { entries: [{ kind: "directory", name, path: dirPath ? `${dirPath}/${name}` : name }] };
      }
      return { entries: [{ kind: "file", name: "plan.md", path: deepPath, itemId: "item-deep" }] };
    },
  };

  const deepListed = await listAssignableTopicDocuments({
    space,
    projects: [],
    spaceFiles: deepSpaceFiles,
    documentType: name => name.endsWith(".md"),
  });
  assert.equal(deepListed.partial, false);
  assert.deepEqual(deepListed.documents.map(d => d.path), [deepPath]);

  // Slow synchronous local list(): stops once timeoutMs elapses, sets partial=true, keeps collected docs
  let listCalls = 0;
  const slowSpaceFiles = {
    enabled: true,
    effectiveBinding: () => ({ storageHostId: "local", storageRootId: "root" }),
    isLocalHost: () => true,
    list: (_sp, dirPath) => {
      listCalls++;
      const end = Date.now() + 4;
      while (Date.now() < end) {}
      if (dirPath === "") {
        return {
          entries: [
            { kind: "file", name: "root.md", path: "root.md", itemId: "item-root" },
            ...Array.from({ length: 10 }, (_, i) => ({ kind: "directory", name: `sub${i}`, path: `sub${i}` })),
          ],
        };
      }
      return { entries: [{ kind: "file", name: `${dirPath}.md`, path: `${dirPath}/${dirPath}.md`, itemId: `item-${dirPath}` }] };
    },
  };

  const timed = await listAssignableTopicDocuments({
    space,
    projects: [],
    spaceFiles: slowSpaceFiles,
    documentType: name => name.endsWith(".md"),
    timeoutMs: 6,
  });
  assert.equal(timed.partial, true);
  assert.ok(listCalls < 11, `Expected early stop before all 11 dirs, got ${listCalls}`);
  assert.ok(timed.documents.some(d => d.path === "root.md"));
});
