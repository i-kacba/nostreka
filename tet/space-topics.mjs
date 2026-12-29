// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from "node:crypto";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { normalizeRelPath } from "./space-files.mjs";

function fail(status, message, extra) {
  throw Object.assign(new Error(message), { status, ...extra });
}

export const TOPIC_CATEGORIES = ["current", "ideas", "plans", "history"];
const CATEGORY_SET = new Set(TOPIC_CATEGORIES);
const MAX_TITLE = 160;
const MAX_DESCRIPTION = 400;

function validId(value, label = "identifier") {
  if (typeof value !== "string" || !value.trim() || value.length > 120 || value.includes("\0")) {
    fail(400, `Invalid ${label}.`);
  }
  return value.trim();
}

function validCategory(value) {
  if (typeof value !== "string" || !CATEGORY_SET.has(value)) fail(400, "Invalid topic category.");
  return value;
}

function validTitle(value) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) fail(400, "Title is required.");
  const trimmed = value.trim();
  if (trimmed.length > MAX_TITLE) fail(400, "Title is too long.");
  return trimmed;
}

function validDescription(value) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string" || value.includes("\0")) fail(400, "Invalid description.");
  const trimmed = value.trim();
  if (trimmed.length > MAX_DESCRIPTION) fail(400, "Description is too long.");
  return trimmed;
}

function validPath(value) {
  if (typeof value !== "string" || !value.trim()) fail(400, "Document path is required.");
  return normalizeRelPath(value.trim(), { allowEmpty: false, forWrite: false });
}

function validOptionalItemId(value) {
  if (value === undefined || value === null || value === "") return null;
  return validId(value, "itemId");
}

export function createSpaceTopics(db, lib) {
  const sql = db.createTagStore();
  db.exec(`
    CREATE TABLE IF NOT EXISTS lib_space_topic_meta (
      spaceId TEXT PRIMARY KEY REFERENCES lib_spaces(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL DEFAULT 0,
      updatedAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS lib_space_topic_areas (
      spaceId TEXT NOT NULL REFERENCES lib_spaces(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      category TEXT NOT NULL CHECK(category IN ('current','ideas','plans','history')),
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      sortOrder INTEGER NOT NULL DEFAULT 0,
      origin TEXT NOT NULL DEFAULT 'user' CHECK(origin IN ('user','caretaker')),
      manualTitle INTEGER NOT NULL DEFAULT 0,
      manualDescription INTEGER NOT NULL DEFAULT 0,
      manualOrder INTEGER NOT NULL DEFAULT 0,
      deleted INTEGER NOT NULL DEFAULT 0,
      updatedAt TEXT NOT NULL,
      PRIMARY KEY (spaceId, id)
    );
    CREATE TABLE IF NOT EXISTS lib_space_topics (
      spaceId TEXT NOT NULL REFERENCES lib_spaces(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      areaId TEXT NOT NULL,
      category TEXT NOT NULL CHECK(category IN ('current','ideas','plans','history')),
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      targetSpaceId TEXT NOT NULL,
      targetItemId TEXT,
      targetPath TEXT NOT NULL,
      sortOrder INTEGER NOT NULL DEFAULT 0,
      origin TEXT NOT NULL DEFAULT 'user' CHECK(origin IN ('user','caretaker')),
      manualTitle INTEGER NOT NULL DEFAULT 0,
      manualDescription INTEGER NOT NULL DEFAULT 0,
      manualPlacement INTEGER NOT NULL DEFAULT 0,
      manualOrder INTEGER NOT NULL DEFAULT 0,
      deleted INTEGER NOT NULL DEFAULT 0,
      updatedAt TEXT NOT NULL,
      PRIMARY KEY (spaceId, id)
    );
    CREATE INDEX IF NOT EXISTS lib_space_topics_area ON lib_space_topics(spaceId, areaId, sortOrder);
    CREATE INDEX IF NOT EXISTS lib_space_topics_target ON lib_space_topics(targetSpaceId, targetItemId);
  `);

  function atomic(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      throw error;
    }
  }

  function hasFilesTable() {
    return !!sql.get`SELECT 1 FROM sqlite_schema WHERE type='table' AND name='lib_space_files'`;
  }

  function bumpRevision(spaceId, nowIso) {
    const existing = sql.get`SELECT revision FROM lib_space_topic_meta WHERE spaceId=${spaceId}`;
    const next = (existing?.revision ?? 0) + 1;
    sql.run`INSERT INTO lib_space_topic_meta(spaceId, revision, updatedAt) VALUES (${spaceId}, ${next}, ${nowIso})
      ON CONFLICT(spaceId) DO UPDATE SET revision=${next}, updatedAt=${nowIso}`;
    return next;
  }

  function nextAreaOrder(spaceId, category) {
    const row = sql.get`SELECT MAX(sortOrder) AS maxOrder FROM lib_space_topic_areas
      WHERE spaceId=${spaceId} AND category=${category} AND deleted=0`;
    return typeof row?.maxOrder === "number" ? row.maxOrder + 1 : 0;
  }

  function nextTopicOrder(spaceId, areaId) {
    const row = sql.get`SELECT MAX(sortOrder) AS maxOrder FROM lib_space_topics
      WHERE spaceId=${spaceId} AND areaId=${areaId} AND deleted=0`;
    return typeof row?.maxOrder === "number" ? row.maxOrder + 1 : 0;
  }

  function lookupFile(targetSpace, targetItemId, targetPath) {
    if (lib.spaceFiles?.enabled && hasFilesTable()) {
      if (targetItemId) {
        const byId = sql.get`SELECT relPath, itemId, revisionId, mime, updatedAt FROM lib_space_files
          WHERE spaceId=${targetSpace.id} AND itemId=${targetItemId} AND deleted=0 LIMIT 1`;
        if (byId) {
          return { available: true, path: byId.relPath, itemId: byId.itemId, revisionId: byId.revisionId, updatedAt: byId.updatedAt };
        }
      }
      if (targetPath) {
        const byPath = sql.get`SELECT relPath, itemId, revisionId, mime, updatedAt FROM lib_space_files
          WHERE spaceId=${targetSpace.id} AND relPath=${targetPath} AND deleted=0 LIMIT 1`;
        if (byPath) {
          return { available: true, path: byPath.relPath, itemId: byPath.itemId, revisionId: byPath.revisionId, updatedAt: byPath.updatedAt };
        }
        try {
          const binding = lib.spaceFiles.effectiveBinding(targetSpace);
          if (lib.spaceFiles.isLocalHost(binding.storageHostId)) {
            const entry = lib.spaceFiles.stat(targetSpace, targetPath);
            if (entry && entry.kind === "file") {
              return {
                available: true,
                path: entry.path ?? targetPath,
                itemId: entry.itemId ?? targetItemId ?? null,
                revisionId: entry.revisionId ?? null,
                updatedAt: entry.mtimeMs ? new Date(entry.mtimeMs).toISOString() : null,
              };
            }
          }
        } catch {
          // Missing or inaccessible file falls through to unavailable.
        }
      }
      return { available: false, path: targetPath, itemId: targetItemId ?? null, revisionId: null, updatedAt: null };
    }
    const items = lib.items(targetSpace.id);
    const matched = (targetItemId && items.find(item => item.spaceId === targetSpace.id && item.id === targetItemId))
      || items.find(item => item.spaceId === targetSpace.id && item.name === targetPath);
    if (matched) {
      return { available: true, path: matched.name, itemId: matched.id, revisionId: matched.revisionId ?? null, updatedAt: matched.createdAt ?? null };
    }
    return { available: false, path: targetPath, itemId: targetItemId ?? null, revisionId: null, updatedAt: null };
  }

  function resolveAllowedTarget(spaceId, allowedMap, rawSpaceId, rawPath, rawItemId) {
    const targetSpaceId = validId(rawSpaceId, "targetSpaceId");
    const targetSpace = allowedMap.get(targetSpaceId);
    if (!targetSpace) fail(403, "Target document is outside this Space.");
    const targetPath = validPath(rawPath);
    const providedItemId = validOptionalItemId(rawItemId);
    const resolved = lookupFile(targetSpace, providedItemId, targetPath);
    return {
      targetSpaceId,
      targetPath: resolved.available ? resolved.path : targetPath,
      targetItemId: resolved.itemId ?? providedItemId,
      available: resolved.available,
    };
  }

  function read(space, { allowedSpaces = [space], projects = [], readOnly = false } = {}) {
    const allowedMap = new Map(allowedSpaces.map(s => [s.id, s]));
    const meta = sql.get`SELECT revision, updatedAt FROM lib_space_topic_meta WHERE spaceId=${space.id}`;
    const rawAreas = sql.all`SELECT * FROM lib_space_topic_areas
      WHERE spaceId=${space.id} AND deleted=0
      ORDER BY category ASC, sortOrder ASC, updatedAt ASC, id ASC`;
    const activeAreaIds = new Set(rawAreas.map(row => row.id));
    const rawTopics = sql.all`SELECT * FROM lib_space_topics
      WHERE spaceId=${space.id} AND deleted=0
      ORDER BY areaId ASC, sortOrder ASC, updatedAt ASC, id ASC`;

    const topics = [];
    for (const row of rawTopics) {
      if (!activeAreaIds.has(row.areaId)) continue;
      // Never leak titles, descriptions or paths for projects that moved out or lost access.
      const targetSpace = allowedMap.get(row.targetSpaceId);
      if (!targetSpace) continue;
      const resolved = lookupFile(targetSpace, row.targetItemId, row.targetPath);
      const effectivePath = resolved.available ? resolved.path : row.targetPath;
      const effectiveItemId = resolved.itemId ?? row.targetItemId ?? null;
      if (!readOnly && (effectivePath !== row.targetPath || effectiveItemId !== row.targetItemId)) {
        sql.run`UPDATE lib_space_topics SET targetPath=${effectivePath}, targetItemId=${effectiveItemId}
          WHERE spaceId=${space.id} AND id=${row.id}`;
      }
      topics.push({
        id: row.id,
        areaId: row.areaId,
        category: row.category,
        title: row.title,
        description: row.description,
        targetSpaceId: row.targetSpaceId,
        targetProjectName: targetSpace.id === space.id ? null : targetSpace.name,
        targetItemId: readOnly ? row.targetItemId ?? effectiveItemId : effectiveItemId,
        targetPath: effectivePath,
        available: resolved.available,
        revisionId: resolved.revisionId,
        sortOrder: row.sortOrder,
        origin: row.origin,
        manualTitle: !!row.manualTitle,
        manualDescription: !!row.manualDescription,
        manualPlacement: !!row.manualPlacement,
        manualOrder: !!row.manualOrder,
        updatedAt: row.updatedAt,
      });
    }

    const areas = rawAreas.map(row => ({
      id: row.id,
      category: row.category,
      title: row.title,
      description: row.description,
      sortOrder: row.sortOrder,
      origin: row.origin,
      manualTitle: !!row.manualTitle,
      manualDescription: !!row.manualDescription,
      manualOrder: !!row.manualOrder,
      updatedAt: row.updatedAt,
    }));

    return {
      spaceId: space.id,
      revision: meta?.revision ?? 0,
      updatedAt: meta?.updatedAt ?? null,
      categories: TOPIC_CATEGORIES,
      projects: projects.map(p => ({ id: p.id, name: p.name, archived: !!p.archived })),
      areas,
      topics,
    };
  }

  function edit(space, params = {}, context = {}) {
    const { allowedSpaces = [space], projects = [] } = context;
    const allowedMap = new Map(allowedSpaces.map(s => [s.id, s]));
    const action = params?.action;
    const nowIso = new Date().toISOString();

    if (action === "upsertArea") {
      const category = validCategory(params.category);
      const title = validTitle(params.title);
      const description = validDescription(params.description);
      const areaId = params.id ? validId(params.id, "area id") : randomUUID();
      return atomic(() => {
        const existing = sql.get`SELECT * FROM lib_space_topic_areas WHERE spaceId=${space.id} AND id=${areaId}`;
        if (existing) {
          const nextOrder = existing.category === category ? existing.sortOrder : nextAreaOrder(space.id, category);
          sql.run`UPDATE lib_space_topic_areas
            SET category=${category}, title=${title}, description=${description}, sortOrder=${nextOrder},
                manualTitle=1, manualDescription=1, deleted=0, updatedAt=${nowIso}
            WHERE spaceId=${space.id} AND id=${areaId}`;
          if (existing.category !== category) {
            sql.run`UPDATE lib_space_topics SET category=${category}, updatedAt=${nowIso}
              WHERE spaceId=${space.id} AND areaId=${areaId} AND deleted=0`;
          }
        } else {
          const sortOrder = nextAreaOrder(space.id, category);
          sql.run`INSERT INTO lib_space_topic_areas(spaceId, id, category, title, description, sortOrder, origin, manualTitle, manualDescription, manualOrder, deleted, updatedAt)
            VALUES (${space.id}, ${areaId}, ${category}, ${title}, ${description}, ${sortOrder}, 'user', 1, 1, 0, 0, ${nowIso})`;
        }
        bumpRevision(space.id, nowIso);
        return { ...read(space, context), areaId };
      });
    }

    if (action === "deleteArea") {
      const areaId = validId(params.id, "area id");
      return atomic(() => {
        const existing = sql.get`SELECT * FROM lib_space_topic_areas WHERE spaceId=${space.id} AND id=${areaId} AND deleted=0`;
        if (!existing) fail(404, "Topic area not found.");
        if (existing.origin === "caretaker") {
          sql.run`UPDATE lib_space_topic_areas SET deleted=1, updatedAt=${nowIso} WHERE spaceId=${space.id} AND id=${areaId}`;
        } else {
          sql.run`DELETE FROM lib_space_topic_areas WHERE spaceId=${space.id} AND id=${areaId}`;
        }
        sql.run`UPDATE lib_space_topics SET deleted=1, updatedAt=${nowIso}
          WHERE spaceId=${space.id} AND areaId=${areaId} AND origin='caretaker'`;
        sql.run`DELETE FROM lib_space_topics
          WHERE spaceId=${space.id} AND areaId=${areaId} AND origin='user'`;
        bumpRevision(space.id, nowIso);
        return read(space, context);
      });
    }

    if (action === "reorderAreas") {
      const category = validCategory(params.category);
      if (!Array.isArray(params.areaIds) || !params.areaIds.length) fail(400, "areaIds is required.");
      const ids = params.areaIds.map(id => validId(id, "area id"));
      return atomic(() => {
        const active = sql.all`SELECT id FROM lib_space_topic_areas
          WHERE spaceId=${space.id} AND category=${category} AND deleted=0
          ORDER BY sortOrder ASC, updatedAt ASC, id ASC`;
        const activeSet = new Set(active.map(r => r.id));
        const ordered = [];
        for (const id of ids) if (activeSet.has(id) && !ordered.includes(id)) ordered.push(id);
        for (const row of active) if (!ordered.includes(row.id)) ordered.push(row.id);
        ordered.forEach((id, index) => {
          sql.run`UPDATE lib_space_topic_areas SET sortOrder=${index}, manualOrder=1, updatedAt=${nowIso}
            WHERE spaceId=${space.id} AND id=${id}`;
        });
        bumpRevision(space.id, nowIso);
        return read(space, context);
      });
    }

    if (action === "upsertTopic") {
      const areaId = validId(params.areaId, "areaId");
      const title = validTitle(params.title);
      const description = validDescription(params.description);
      const topicId = params.id ? validId(params.id, "topic id") : randomUUID();
      const target = resolveAllowedTarget(space.id, allowedMap, params.targetSpaceId, params.targetPath, params.targetItemId);
      return atomic(() => {
        const area = sql.get`SELECT * FROM lib_space_topic_areas WHERE spaceId=${space.id} AND id=${areaId} AND deleted=0`;
        if (!area) fail(404, "Topic area not found.");
        const category = area.category;
        const existing = sql.get`SELECT * FROM lib_space_topics WHERE spaceId=${space.id} AND id=${topicId}`;
        if (existing) {
          const movedArea = existing.areaId !== areaId;
          const sortOrder = movedArea ? nextTopicOrder(space.id, areaId) : existing.sortOrder;
          sql.run`UPDATE lib_space_topics
            SET areaId=${areaId}, category=${category}, title=${title}, description=${description},
                targetSpaceId=${target.targetSpaceId}, targetItemId=${target.targetItemId}, targetPath=${target.targetPath},
                sortOrder=${sortOrder}, manualTitle=1, manualDescription=1, manualPlacement=1, deleted=0, updatedAt=${nowIso}
            WHERE spaceId=${space.id} AND id=${topicId}`;
        } else {
          const sortOrder = nextTopicOrder(space.id, areaId);
          sql.run`INSERT INTO lib_space_topics(spaceId, id, areaId, category, title, description, targetSpaceId, targetItemId, targetPath, sortOrder, origin, manualTitle, manualDescription, manualPlacement, manualOrder, deleted, updatedAt)
            VALUES (${space.id}, ${topicId}, ${areaId}, ${category}, ${title}, ${description}, ${target.targetSpaceId}, ${target.targetItemId}, ${target.targetPath}, ${sortOrder}, 'user', 1, 1, 1, 0, 0, ${nowIso})`;
        }
        bumpRevision(space.id, nowIso);
        return { ...read(space, context), topicId };
      });
    }

    if (action === "deleteTopic") {
      const topicId = validId(params.id, "topic id");
      return atomic(() => {
        const existing = sql.get`SELECT * FROM lib_space_topics WHERE spaceId=${space.id} AND id=${topicId} AND deleted=0`;
        if (!existing) fail(404, "Topic not found.");
        const removed = {
          id: existing.id,
          areaId: existing.areaId,
          category: existing.category,
          title: existing.title,
          description: existing.description,
          targetSpaceId: existing.targetSpaceId,
          targetItemId: existing.targetItemId,
          targetPath: existing.targetPath,
          sortOrder: existing.sortOrder,
          origin: existing.origin,
          manualTitle: !!existing.manualTitle,
          manualDescription: !!existing.manualDescription,
          manualPlacement: !!existing.manualPlacement,
          manualOrder: !!existing.manualOrder,
        };
        if (existing.origin === "caretaker") {
          sql.run`UPDATE lib_space_topics SET deleted=1, updatedAt=${nowIso} WHERE spaceId=${space.id} AND id=${topicId}`;
        } else {
          sql.run`DELETE FROM lib_space_topics WHERE spaceId=${space.id} AND id=${topicId}`;
        }
        bumpRevision(space.id, nowIso);
        return { ...read(space, context), removed };
      });
    }

    if (action === "restoreTopic") {
      const topic = params.topic ?? params;
      const topicId = validId(topic.id, "topic id");
      const areaId = validId(topic.areaId, "areaId");
      const title = validTitle(topic.title);
      const description = validDescription(topic.description);
      const target = resolveAllowedTarget(space.id, allowedMap, topic.targetSpaceId, topic.targetPath, topic.targetItemId);
      const sortOrder = Number.isInteger(topic.sortOrder) && topic.sortOrder >= 0 ? topic.sortOrder : null;
      const origin = topic.origin === "caretaker" ? "caretaker" : "user";
      return atomic(() => {
        const area = sql.get`SELECT * FROM lib_space_topic_areas WHERE spaceId=${space.id} AND id=${areaId} AND deleted=0`;
        if (!area) fail(404, "Topic area not found.");
        const existing = sql.get`SELECT * FROM lib_space_topics WHERE spaceId=${space.id} AND id=${topicId}`;
        if (existing) {
          sql.run`UPDATE lib_space_topics
            SET deleted=0, areaId=${areaId}, category=${area.category}, title=${title}, description=${description},
                targetSpaceId=${target.targetSpaceId}, targetItemId=${target.targetItemId}, targetPath=${target.targetPath},
                sortOrder=${sortOrder ?? existing.sortOrder}, updatedAt=${nowIso}
            WHERE spaceId=${space.id} AND id=${topicId}`;
        } else {
          sql.run`INSERT INTO lib_space_topics(spaceId, id, areaId, category, title, description, targetSpaceId, targetItemId, targetPath, sortOrder, origin, manualTitle, manualDescription, manualPlacement, manualOrder, deleted, updatedAt)
            VALUES (${space.id}, ${topicId}, ${areaId}, ${area.category}, ${title}, ${description}, ${target.targetSpaceId}, ${target.targetItemId}, ${target.targetPath},
              ${sortOrder ?? nextTopicOrder(space.id, areaId)}, ${origin}, ${Number(topic.manualTitle ?? true)}, ${Number(topic.manualDescription ?? true)},
              ${Number(topic.manualPlacement ?? true)}, ${Number(topic.manualOrder ?? false)}, 0, ${nowIso})`;
        }
        bumpRevision(space.id, nowIso);
        return { ...read(space, context), topicId };
      });
    }

    if (action === "reorderTopics") {
      const areaId = validId(params.areaId, "areaId");
      if (!Array.isArray(params.topicIds) || !params.topicIds.length) fail(400, "topicIds is required.");
      const ids = params.topicIds.map(id => validId(id, "topic id"));
      return atomic(() => {
        const active = sql.all`SELECT id FROM lib_space_topics
          WHERE spaceId=${space.id} AND areaId=${areaId} AND deleted=0
          ORDER BY sortOrder ASC, updatedAt ASC, id ASC`;
        const activeSet = new Set(active.map(r => r.id));
        const ordered = [];
        for (const id of ids) if (activeSet.has(id) && !ordered.includes(id)) ordered.push(id);
        for (const row of active) if (!ordered.includes(row.id)) ordered.push(row.id);
        ordered.forEach((id, index) => {
          sql.run`UPDATE lib_space_topics SET sortOrder=${index}, manualOrder=1, updatedAt=${nowIso}
            WHERE spaceId=${space.id} AND id=${id}`;
        });
        bumpRevision(space.id, nowIso);
        return read(space, context);
      });
    }

    if (action === "supplement") {
      const incomingAreas = Array.isArray(params.areas) ? params.areas : [];
      const incomingTopics = Array.isArray(params.topics) ? params.topics : [];
      const summary = {
        addedAreas: 0,
        updatedAreas: 0,
        preservedAreas: 0,
        addedTopics: 0,
        updatedTopics: 0,
        preservedTopics: 0,
      };
      return atomic(() => {
        for (const item of incomingAreas) {
          const areaId = item?.id ? validId(item.id, "area id") : randomUUID();
          const category = validCategory(item?.category);
          const title = validTitle(item?.title);
          const description = validDescription(item?.description);
          const existing = sql.get`SELECT * FROM lib_space_topic_areas WHERE spaceId=${space.id} AND id=${areaId}`;
          if (existing) {
            if (existing.deleted) {
              summary.preservedAreas++;
              continue;
            }
            const nextTitle = existing.manualTitle ? existing.title : title;
            const nextDescription = existing.manualDescription ? existing.description : description;
            if (existing.manualTitle || existing.manualDescription || existing.manualOrder) {
              summary.preservedAreas++;
            }
            if (nextTitle !== existing.title || nextDescription !== existing.description) {
              sql.run`UPDATE lib_space_topic_areas SET title=${nextTitle}, description=${nextDescription}, updatedAt=${nowIso}
                WHERE spaceId=${space.id} AND id=${areaId}`;
              summary.updatedAreas++;
            }
          } else {
            const sortOrder = nextAreaOrder(space.id, category);
            sql.run`INSERT INTO lib_space_topic_areas(spaceId, id, category, title, description, sortOrder, origin, manualTitle, manualDescription, manualOrder, deleted, updatedAt)
              VALUES (${space.id}, ${areaId}, ${category}, ${title}, ${description}, ${sortOrder}, 'caretaker', 0, 0, 0, 0, ${nowIso})`;
            summary.addedAreas++;
          }
        }

        for (const item of incomingTopics) {
          const areaId = validId(item?.areaId, "areaId");
          const title = validTitle(item?.title);
          const description = validDescription(item?.description);
          const target = resolveAllowedTarget(space.id, allowedMap, item?.targetSpaceId, item?.targetPath, item?.targetItemId);
          const area = sql.get`SELECT * FROM lib_space_topic_areas WHERE spaceId=${space.id} AND id=${areaId}`;
          if (!area || area.deleted) {
            summary.preservedTopics++;
            continue;
          }
          const category = area.category;
          let existing = item?.id
            ? sql.get`SELECT * FROM lib_space_topics WHERE spaceId=${space.id} AND id=${validId(item.id, "topic id")}`
            : null;
          if (!existing && target.targetItemId) {
            existing = sql.get`SELECT * FROM lib_space_topics
              WHERE spaceId=${space.id} AND areaId=${areaId} AND targetSpaceId=${target.targetSpaceId} AND targetItemId=${target.targetItemId}
              LIMIT 1`;
          }
          if (!existing) {
            existing = sql.get`SELECT * FROM lib_space_topics
              WHERE spaceId=${space.id} AND areaId=${areaId} AND targetSpaceId=${target.targetSpaceId} AND targetPath=${target.targetPath}
              LIMIT 1`;
          }
          if (existing) {
            if (existing.deleted) {
              summary.preservedTopics++;
              continue;
            }
            const nextTitle = existing.manualTitle ? existing.title : title;
            const nextDescription = existing.manualDescription ? existing.description : description;
            const nextAreaId = existing.manualPlacement ? existing.areaId : areaId;
            const nextCategory = existing.manualPlacement ? existing.category : category;
            if (existing.manualTitle || existing.manualDescription || existing.manualPlacement || existing.manualOrder) {
              summary.preservedTopics++;
            }
            if (
              nextTitle !== existing.title ||
              nextDescription !== existing.description ||
              nextAreaId !== existing.areaId ||
              nextCategory !== existing.category ||
              target.targetPath !== existing.targetPath ||
              target.targetItemId !== existing.targetItemId
            ) {
              sql.run`UPDATE lib_space_topics
                SET areaId=${nextAreaId}, category=${nextCategory}, title=${nextTitle}, description=${nextDescription},
                    targetItemId=${target.targetItemId}, targetPath=${target.targetPath}, updatedAt=${nowIso}
                WHERE spaceId=${space.id} AND id=${existing.id}`;
              summary.updatedTopics++;
            }
          } else {
            const topicId = item?.id ? validId(item.id, "topic id") : randomUUID();
            const sortOrder = nextTopicOrder(space.id, areaId);
            sql.run`INSERT INTO lib_space_topics(spaceId, id, areaId, category, title, description, targetSpaceId, targetItemId, targetPath, sortOrder, origin, manualTitle, manualDescription, manualPlacement, manualOrder, deleted, updatedAt)
              VALUES (${space.id}, ${topicId}, ${areaId}, ${category}, ${title}, ${description}, ${target.targetSpaceId}, ${target.targetItemId}, ${target.targetPath}, ${sortOrder}, 'caretaker', 0, 0, 0, 0, 0, ${nowIso})`;
            summary.addedTopics++;
          }
        }
        bumpRevision(space.id, nowIso);
        return { ...read(space, context), summary };
      });
    }

    fail(400, "Unknown topic index action.");
  }

  return { read, edit };
}

// All assignable documents in a Space and its projects, descending into subfolders without reading contents.
export async function listAssignableTopicDocuments({
  space,
  projects,
  spaceFiles,
  listRemote,
  documentType,
  projectDocument,
  items,
  signal,
  timeoutMs = 8000,
}) {
  const sources = [space, ...projects];
  const documents = [];
  let partial = false;
  if (spaceFiles?.enabled) {
    const scope = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    const deadline = Date.now() + timeoutMs;
    const timedOut = () => scope.aborted || Date.now() >= deadline;
    let localDirs = 0;
    const walkSource = async source => {
      const { storageHostId, storageRootId } = spaceFiles.effectiveBinding(source);
      const isLocal = spaceFiles.isLocalHost(storageHostId);
      const visited = new Set();
      const walkDir = async dirPath => {
        signal?.throwIfAborted();
        if (timedOut()) {
          partial = true;
          return;
        }
        if (visited.has(dirPath)) return;
        visited.add(dirPath);
        if (isLocal && localDirs++ > 0) {
          await yieldTurn();
          signal?.throwIfAborted();
          if (timedOut()) {
            partial = true;
            return;
          }
        }
        let entries;
        try {
          ({ entries = [] } = isLocal
            ? spaceFiles.list(source, dirPath)
            : await listRemote(storageHostId, { id: source.id, name: source.name, folderName: source.folderName, storageRootId }, dirPath, scope));
        } catch (error) {
          signal?.throwIfAborted();
          if (dirPath !== "" || error?.status !== 404) partial = true;
          return;
        }
        const subdirs = [];
        for (const entry of entries) {
          if (entry.kind === "file" && !entry.conflict && documentType(entry.name)) {
            documents.push({
              spaceId: source.id,
              projectName: source.id === space.id ? null : source.name,
              path: entry.path ?? (dirPath ? `${dirPath}/${entry.name}` : entry.name),
              name: entry.name,
              itemId: entry.itemId ?? null,
              revisionId: entry.revisionId ?? null,
              updatedAt: entry.mtimeMs ? new Date(entry.mtimeMs).toISOString() : null,
            });
          } else if (entry.kind === "directory" && !entry.conflict) {
            const nextPath = entry.path ?? (dirPath ? `${dirPath}/${entry.name}` : entry.name);
            if (nextPath) subdirs.push(nextPath);
          }
        }
        for (const sub of subdirs) {
          signal?.throwIfAborted();
          if (timedOut()) {
            partial = true;
            return;
          }
          await walkDir(sub);
        }
      };
      await walkDir("");
    };
    const queue = [...sources];
    const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
      while (queue.length) {
        if (timedOut()) {
          partial = true;
          return;
        }
        await walkSource(queue.shift());
      }
    });
    await Promise.all(workers);
  } else if (items) {
    for (const source of sources) {
      for (const item of items(source.id)) {
        if (item.spaceId === source.id && projectDocument(item)) {
          documents.push({
            spaceId: source.id,
            projectName: source.id === space.id ? null : source.name,
            path: item.name,
            name: item.name,
            itemId: item.id,
            revisionId: item.revisionId ?? null,
            updatedAt: item.createdAt ?? null,
          });
        }
      }
    }
  }
  return {
    partial,
    documents: documents.sort((a, b) =>
      (a.projectName ?? "").localeCompare(b.projectName ?? "") || a.path.localeCompare(b.path)),
  };
}
