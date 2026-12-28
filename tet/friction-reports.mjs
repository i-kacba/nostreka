// SPDX-License-Identifier: MPL-2.0
// Durable friction reports per Space (Stage A): quiet capture, idempotent retries,
// resumption collapsing, obvious-repeat grouping within an access scope, read-only
// linking to existing tasks, and live visibility checks on every operation.
import { createHash, randomUUID } from "node:crypto";
import { fail, liveRef } from "../shared/seszat.mjs";
import { heldProjects, sees } from "../shared/spaces.mjs";

const MAX_SYMPTOM = 300;
const MAX_IMPACT = 300;
const MAX_LOCATION = 240;
const REQUEST_ID_RE = /^[A-Za-z0-9_.:-]{8,128}$/;
const TASK_UID_RE = /^[a-z0-9]{26}$/i;
const TASK_REF_RE = /^[a-z0-9]+$/i;
const ALLOWED_RECORD_KEYS = new Set([
  "symptom", "impact", "location", "space", "task", "requestId",
  // Authenticated host/caller context fields forwarded by the bridge.
  "environmentId", "threadId", "parentThreadId", "hostName",
]);

function shortText(value, field, max, required) {
  if (value === undefined || value === null) {
    if (required) fail(400, `Enter a short ${field}.`);
    return null;
  }
  if (typeof value !== "string" || value.includes("\0")) fail(400, `Invalid ${field}.`);
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (!trimmed) {
    if (required) fail(400, `Enter a short ${field}.`);
    return null;
  }
  if (trimmed.length > max) fail(400, `Keep ${field} under ${max} characters.`);
  return trimmed;
}

const fold = text => text
  .normalize("NFD")
  .toLowerCase()
  .replace(/\p{M}/gu, "")
  .replaceAll("ł", "l")
  .replace(/[\p{P}\p{S}]+/gu, " ")
  .replace(/\s+/g, " ")
  .trim();

const normalizeLocation = loc => (loc
  ? loc.trim().toLowerCase().replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "")
  : "");

const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("base64url");

// Two reports can only group when they share the same access boundary.
function accessBoundary(space) {
  const holderId = space.parentId ?? space.id;
  if (space.seesOthers && space.visibleToOthers) return `open:${holderId}`;
  return `restricted:${holderId}:${Number(Boolean(space.seesOthers))}:${Number(Boolean(space.visibleToOthers))}`;
}

function groupIdOf(spaceId, projectId, boundary, fingerprint) {
  return "grp-" + hash([spaceId, projectId ?? "", boundary, fingerprint]).slice(0, 16);
}

function parseTaskInput(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (TASK_UID_RE.test(trimmed)) return { uid: trimmed };
    const at = trimmed.lastIndexOf("#");
    if (at > 0 && TASK_REF_RE.test(trimmed.slice(at + 1))) {
      return { project: trimmed.slice(0, at), ref: trimmed.slice(at + 1) };
    }
    fail(400, "Invalid task reference.");
  }
  if (typeof raw !== "object" || Array.isArray(raw)) fail(400, "Invalid task reference.");
  if (typeof raw.uid === "string" && TASK_UID_RE.test(raw.uid.trim())) return { uid: raw.uid.trim() };
  if (typeof raw.project === "string" && raw.project.trim() && typeof raw.ref === "string" && TASK_REF_RE.test(raw.ref.trim())) {
    return { project: raw.project.trim(), ref: raw.ref.trim() };
  }
  fail(400, "Invalid task reference.");
}

export function createFrictionReports(db, { lib, sourceThread, kata = null, findSpace, contact = () => null, now = Date.now }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tet_friction_reports (
      id TEXT PRIMARY KEY,
      spaceId TEXT NOT NULL,
      projectId TEXT,
      scopeKey TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      symptom TEXT NOT NULL,
      impact TEXT NOT NULL,
      location TEXT,
      sourceKind TEXT NOT NULL,
      sourceSpaceId TEXT NOT NULL,
      sourceEnvId TEXT,
      sourceThreadId TEXT,
      sourceRootThreadId TEXT,
      workKey TEXT NOT NULL,
      taskUid TEXT,
      taskProjectId TEXT,
      taskRef TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      seenCount INTEGER NOT NULL DEFAULT 1,
      deletedAt TEXT
    );
    CREATE TABLE IF NOT EXISTS tet_friction_requests (
      sourceKey TEXT NOT NULL,
      requestId TEXT NOT NULL,
      reportId TEXT NOT NULL,
      payloadHash TEXT NOT NULL,
      PRIMARY KEY (sourceKey, requestId)
    );
    CREATE INDEX IF NOT EXISTS tet_friction_reports_space ON tet_friction_reports (spaceId, deletedAt);
    CREATE INDEX IF NOT EXISTS tet_friction_reports_project ON tet_friction_reports (projectId, deletedAt);
    CREATE INDEX IF NOT EXISTS tet_friction_reports_work ON tet_friction_reports (scopeKey, fingerprint, workKey, deletedAt);
  `);
  const sql = db.createTagStore();

  function atomic(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      db.exec("COMMIT");
      return value;
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      throw error;
    }
  }

  function resolveSourceSpace(row, spaceMap) {
    if (row.sourceKind === "thread") {
      if (!row.sourceEnvId || !row.sourceThreadId) return null;
      const currentSpaceId = lib.spaceOf(liveRef(row.sourceEnvId, row.sourceThreadId));
      if (!currentSpaceId) return null;
      return spaceMap.get(currentSpaceId) ?? null;
    }
    if (row.sourceEnvId && row.sourceThreadId) {
      // If the Tet contact thread was explicitly removed, hide the report.
      const current = lib.spaceOf(liveRef(row.sourceEnvId, row.sourceThreadId));
      if (!current) return null;
    }
    return spaceMap.get(row.sourceSpaceId) ?? null;
  }

  function formatSource(row) {
    if (row.sourceKind === "thread") {
      return {
        kind: "thread",
        environmentId: row.sourceEnvId,
        threadId: row.sourceThreadId,
        ...(row.sourceRootThreadId && row.sourceRootThreadId !== row.sourceThreadId && { rootThreadId: row.sourceRootThreadId }),
        link: "t3-thread://v1/" + row.sourceThreadId,
      };
    }
    return {
      kind: "tet",
      spaceId: row.sourceSpaceId,
      ...(row.sourceThreadId && { threadId: row.sourceThreadId }),
    };
  }

  function formatTask(inspected, projectSpace) {
    return {
      uid: inspected.uid,
      project: projectSpace.kataProject,
      projectId: projectSpace.id,
      ref: inspected.ref,
      title: inspected.title,
      link: "nostreka://task/" + inspected.uid,
      stage: inspected.stage,
      ...(inspected.paused && { paused: true }),
      ...(inspected.together && { onlyWithPerson: true }),
    };
  }

  // Record a friction report from an authenticated call context.
  // Never creates or modifies Tasks, never wakes threads, never triggers notifications or models.
  async function record(caller, params = {}, context, signal) {
    if (!params || typeof params !== "object" || Array.isArray(params)) fail(400, "Invalid report.");
    for (const key of Object.keys(params)) {
      if (!ALLOWED_RECORD_KEYS.has(key)) fail(400, `Unsupported report field: ${key}.`);
    }
    const symptom = shortText(params.symptom, "symptom", MAX_SYMPTOM, true);
    const impact = shortText(params.impact, "impact", MAX_IMPACT, true);
    const location = shortText(params.location, "location", MAX_LOCATION, false);
    const requestId = params.requestId === undefined || params.requestId === null ? null : params.requestId;
    if (requestId !== null && (typeof requestId !== "string" || !REQUEST_ID_RE.test(requestId))) {
      fail(400, "Invalid requestId.");
    }

    const target = params.space === undefined || params.space === null || params.space === ""
      ? caller
      : findSpace(caller, params.space);
    if (!sees(caller, target)) fail(403, "Space is not visible from this conversation.");

    const callerHolderId = caller.parentId ?? caller.id;
    const holderId = target.parentId ?? target.id;
    const projectId = target.kataProject ? target.id : null;
    // A report inherits its source's visibility restrictions; a hidden Space cannot write into another Space.
    if (callerHolderId !== holderId && !caller.visibleToOthers) {
      fail(403, "Cannot record a report from a hidden Space into another Space.");
    }

    // Build trusted source identity strictly from the authenticated call context.
    let sourceKind, sourceEnvId = null, sourceThreadId = null, sourceRootThreadId = null, workKey;
    if (context?.kind === "thread") {
      sourceKind = "thread";
      sourceEnvId = context.environmentId;
      sourceThreadId = context.threadId;
      const ref = liveRef(sourceEnvId, sourceThreadId);
      const currentSpace = lib.spaceOf(ref);
      if (!currentSpace) fail(403, "Conversation unavailable.");
      const root = sourceThread(ref);
      sourceRootThreadId = root?.threadId ?? context.parentThreadId ?? sourceThreadId;
      workKey = `thread:${sourceEnvId}:${sourceRootThreadId}`;
    } else {
      sourceKind = "tet";
      const contactRef = contact();
      sourceEnvId = contactRef?.environmentId ?? null;
      sourceThreadId = contactRef?.threadId ?? null;
      sourceRootThreadId = sourceThreadId;
      workKey = `tet:${callerHolderId}:${sourceThreadId ?? "home"}`;
    }

    // Optional read-only task linking (explicit or unambiguous open thread task).
    const parsedTask = parseTaskInput(params.task);
    let linkedTask = null;
    let linkedTaskInfo = null;
    if (parsedTask) {
      if (!kata) fail(503, "Tasks are unavailable.");
      const query = parsedTask.uid
        ? parsedTask.uid
        : { space: findSpace(caller, parsedTask.project, row => Boolean(row.kataProject)), ref: parsedTask.ref };
      const inspected = await kata.inspectIssue(query, signal);
      signal?.throwIfAborted();
      if (!inspected) fail(404, "Task unavailable.");
      const projectSpace = lib.spaces().find(row => row.id === inspected.spaceId && row.kataProject);
      if (!projectSpace || !sees(caller, projectSpace) || !sees(target, projectSpace)) {
        fail(403, "Task is not visible from this conversation.");
      }
      linkedTask = { uid: inspected.uid, projectId: projectSpace.id, ref: inspected.ref };
      linkedTaskInfo = formatTask(inspected, projectSpace);
    } else if (kata && sourceKind === "thread") {
      const visibleProjects = new Set(
        lib.spaces()
          .filter(row => row.kataProject && sees(caller, row) && sees(target, row))
          .map(row => row.id),
      );
      if (visibleProjects.size) {
        const found = await kata.findTaskForThread([sourceThreadId, sourceRootThreadId], visibleProjects, signal).catch(() => null);
        signal?.throwIfAborted();
        if (found) {
          const inspected = await kata.inspectIssue(found.uid, signal).catch(() => null);
          signal?.throwIfAborted();
          const projectSpace = inspected && lib.spaces().find(row => row.id === inspected.spaceId && row.kataProject);
          if (inspected && projectSpace && sees(caller, projectSpace) && sees(target, projectSpace)) {
            linkedTask = { uid: inspected.uid, projectId: projectSpace.id, ref: inspected.ref };
            linkedTaskInfo = formatTask(inspected, projectSpace);
          }
        }
      }
    }

    // Resuming the same task in a new thread counts as the same work, not a second independent observation.
    if (linkedTask) {
      workKey = `task:${linkedTask.uid}`;
    }

    // Re-check visibility after async task lookup in case a Space was hidden or moved meanwhile.
    const liveSpaces = new Map(lib.spaces().map(row => [row.id, row]));
    const liveCaller = liveSpaces.get(caller.id);
    const liveTarget = liveSpaces.get(target.id);
    if (!liveCaller || !liveTarget || !sees(liveCaller, liveTarget)) {
      fail(403, "Space is not visible from this conversation.");
    }
    if (sourceKind === "thread") {
      const liveThreadSpaceId = lib.spaceOf(liveRef(sourceEnvId, sourceThreadId));
      const liveThreadSpace = liveThreadSpaceId && liveSpaces.get(liveThreadSpaceId);
      if (!liveThreadSpace || !sees(liveThreadSpace, liveTarget) || ((liveThreadSpace.parentId ?? liveThreadSpace.id) !== holderId && !liveThreadSpace.visibleToOthers)) {
        fail(403, "Space is not visible from this conversation.");
      }
    }

    const boundary = accessBoundary(liveCaller);
    const scopeKey = JSON.stringify([holderId, projectId ?? "", boundary]);
    const fingerprint = hash([normalizeLocation(location), fold(symptom)]).slice(0, 32);
    const groupId = groupIdOf(holderId, projectId, boundary, fingerprint);
    const payloadHash = hash([holderId, projectId ?? "", symptom, impact, location ?? "", linkedTask?.uid ?? ""]);
    const sourceKey = JSON.stringify([sourceKind, sourceEnvId ?? "", sourceThreadId ?? "", holderId, projectId ?? ""]);
    const ts = new Date(now()).toISOString();

    return atomic(() => {
      // 1. Retry after a lost response: exact idempotency check by (sourceKey, requestId).
      if (requestId) {
        const prior = sql.get`SELECT reportId, payloadHash FROM tet_friction_requests
          WHERE sourceKey=${sourceKey} AND requestId=${requestId}`;
        if (prior) {
          if (prior.payloadHash !== payloadHash) {
            fail(409, "Request ID was already used for a different report.");
          }
          const row = sql.get`SELECT * FROM tet_friction_reports WHERE id=${prior.reportId}`;
          return {
            id: prior.reportId,
            groupId,
            spaceId: holderId,
            ...(projectId && { projectId }),
            deduplication: "retry",
            ...(row?.deletedAt && { deleted: true }),
            seenCount: row?.seenCount ?? 1,
            task: linkedTaskInfo,
          };
        }
      }

      // 2. Resumption of the same work: same scope, same fingerprint, same workKey.
      const resumed = sql.get`SELECT * FROM tet_friction_reports
        WHERE scopeKey=${scopeKey} AND fingerprint=${fingerprint} AND workKey=${workKey} AND deletedAt IS NULL
        ORDER BY createdAt DESC LIMIT 1`;
      if (resumed) {
        const nextSeen = resumed.seenCount + 1;
        const nextTaskUid = resumed.taskUid ?? linkedTask?.uid ?? null;
        const nextTaskProjectId = resumed.taskProjectId ?? linkedTask?.projectId ?? null;
        const nextTaskRef = resumed.taskRef ?? linkedTask?.ref ?? null;
        sql.run`UPDATE tet_friction_reports
          SET updatedAt=${ts}, seenCount=${nextSeen}, taskUid=${nextTaskUid}, taskProjectId=${nextTaskProjectId}, taskRef=${nextTaskRef}
          WHERE id=${resumed.id}`;
        if (requestId) {
          sql.run`INSERT INTO tet_friction_requests (sourceKey, requestId, reportId, payloadHash)
            VALUES (${sourceKey}, ${requestId}, ${resumed.id}, ${payloadHash})`;
        }
        return {
          id: resumed.id,
          groupId,
          spaceId: holderId,
          ...(projectId && { projectId }),
          deduplication: "resumed",
          seenCount: nextSeen,
          task: linkedTaskInfo,
        };
      }

      // 3. New independent observation.
      const id = "fr-" + randomUUID();
      sql.run`INSERT INTO tet_friction_reports (
        id, spaceId, projectId, scopeKey, fingerprint, symptom, impact, location,
        sourceKind, sourceSpaceId, sourceEnvId, sourceThreadId, sourceRootThreadId,
        workKey, taskUid, taskProjectId, taskRef, createdAt, updatedAt, seenCount, deletedAt
      ) VALUES (
        ${id}, ${holderId}, ${projectId}, ${scopeKey}, ${fingerprint}, ${symptom}, ${impact}, ${location},
        ${sourceKind}, ${callerHolderId}, ${sourceEnvId}, ${sourceThreadId}, ${sourceRootThreadId},
        ${workKey}, ${linkedTask?.uid ?? null}, ${linkedTask?.projectId ?? null}, ${linkedTask?.ref ?? null},
        ${ts}, ${ts}, 1, NULL
      )`;
      if (requestId) {
        sql.run`INSERT INTO tet_friction_requests (sourceKey, requestId, reportId, payloadHash)
          VALUES (${sourceKey}, ${requestId}, ${id}, ${payloadHash})`;
      }
      return {
        id,
        groupId,
        spaceId: holderId,
        ...(projectId && { projectId }),
        deduplication: "new",
        seenCount: 1,
        task: linkedTaskInfo,
      };
    });
  }

  function candidateRowsFor(readerSpace, allSpaces) {
    if (readerSpace.kataProject) {
      return sql.all`SELECT * FROM tet_friction_reports WHERE projectId=${readerSpace.id} AND deletedAt IS NULL ORDER BY updatedAt DESC, id ASC`;
    }
    const projects = heldProjects(allSpaces, readerSpace.id, Boolean(readerSpace.archived))
      .filter(p => sees(readerSpace, p))
      .map(p => p.id);
    const direct = sql.all`SELECT * FROM tet_friction_reports
      WHERE spaceId=${readerSpace.id} AND projectId IS NULL AND deletedAt IS NULL
      ORDER BY updatedAt DESC, id ASC`;
    if (!projects.length) return direct;
    const placeholders = projects.map(() => "?").join(",");
    const fromProjects = db.prepare(
      `SELECT * FROM tet_friction_reports WHERE projectId IN (${placeholders}) AND deletedAt IS NULL ORDER BY updatedAt DESC, id ASC`,
    ).all(...projects);
    return [...direct, ...fromProjects];
  }

  // List visible grouped friction reports for `readerSpace`, checking source and task visibility live.
  async function list(readerSpace, signal) {
    const allSpaces = lib.spaces();
    const spaceMap = new Map(allSpaces.map(row => [row.id, row]));
    const reader = spaceMap.get(readerSpace.id);
    if (!reader) fail(404, "Space not found.");

    const rows = candidateRowsFor(reader, allSpaces);
    const visibleRows = [];
    for (const row of rows) {
      // Check target project visibility if project-scoped.
      if (row.projectId) {
        const proj = spaceMap.get(row.projectId);
        if (!proj || !sees(reader, proj)) continue;
      }
      // Check live source visibility (catches moved threads, hidden Spaces, excluded from Tet, removed threads).
      const srcSpace = resolveSourceSpace(row, spaceMap);
      if (!srcSpace || !sees(reader, srcSpace)) continue;
      visibleRows.push({ row, srcSpace });
    }

    // Resolve unique linked tasks read-only and verify their live visibility.
    let tasksUnavailable = false;
    const taskCache = new Map();
    const uniqueTaskUids = [...new Set(visibleRows.map(({ row }) => row.taskUid).filter(Boolean))];
    if (uniqueTaskUids.length) {
      if (!kata) {
        tasksUnavailable = true;
      } else {
        await Promise.all(uniqueTaskUids.map(async uid => {
          try {
            const inspected = await kata.inspectIssue(uid, signal);
            taskCache.set(uid, inspected);
          } catch {
            signal?.throwIfAborted();
            tasksUnavailable = true;
            taskCache.set(uid, null);
          }
        }));
      }
    }
    signal?.throwIfAborted();

    // Re-read spaces after async task lookups in case visibility changed mid-request.
    const latestSpaces = new Map(lib.spaces().map(row => [row.id, row]));
    const latestReader = latestSpaces.get(reader.id);
    if (!latestReader) fail(404, "Space not found.");

    const groupsMap = new Map();
    let totalReports = 0;

    for (const { row } of visibleRows) {
      if (row.projectId) {
        const proj = latestSpaces.get(row.projectId);
        if (!proj || !sees(latestReader, proj)) continue;
      }
      const srcSpace = resolveSourceSpace(row, latestSpaces);
      if (!srcSpace || !sees(latestReader, srcSpace)) continue;

      let task = null;
      if (row.taskUid) {
        const inspected = taskCache.get(row.taskUid);
        const taskProj = inspected && latestSpaces.get(inspected.spaceId);
        if (inspected && taskProj && taskProj.kataProject && sees(latestReader, taskProj)) {
          task = formatTask(inspected, taskProj);
        }
      }

      const effectiveSpaceId = row.projectId
        ? (latestSpaces.get(row.projectId)?.parentId ?? row.spaceId)
        : row.spaceId;
      const boundary = accessBoundary(srcSpace);
      const groupKey = JSON.stringify([effectiveSpaceId, row.projectId ?? "", boundary, row.fingerprint]);
      const groupId = groupIdOf(effectiveSpaceId, row.projectId, boundary, row.fingerprint);

      let group = groupsMap.get(groupKey);
      if (!group) {
        group = {
          id: groupId,
          spaceId: effectiveSpaceId,
          ...(row.projectId && { projectId: row.projectId }),
          symptom: row.symptom,
          impact: row.impact,
          location: row.location ?? null,
          count: 0,
          totalSeen: 0,
          firstSeenAt: row.createdAt,
          lastSeenAt: row.updatedAt,
          tasks: [],
          entries: [],
          _taskUids: new Set(),
        };
        groupsMap.set(groupKey, group);
      }

      totalReports++;
      group.count++;
      group.totalSeen += row.seenCount;
      if (row.createdAt < group.firstSeenAt) group.firstSeenAt = row.createdAt;
      if (row.updatedAt > group.lastSeenAt) {
        group.lastSeenAt = row.updatedAt;
        group.symptom = row.symptom;
        group.impact = row.impact;
        group.location = row.location ?? null;
      }
      if (task && !group._taskUids.has(task.uid)) {
        group._taskUids.add(task.uid);
        group.tasks.push(task);
      }
      group.entries.push({
        id: row.id,
        symptom: row.symptom,
        impact: row.impact,
        location: row.location ?? null,
        source: formatSource(row),
        task,
        seenCount: row.seenCount,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      });
    }

    const groups = [...groupsMap.values()]
      .map(({ _taskUids, ...group }) => {
        group.entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
        return group;
      })
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt) || a.id.localeCompare(b.id));

    return {
      spaceId: latestReader.id,
      groups,
      totalReports,
      ...(tasksUnavailable && { tasksUnavailable: true }),
    };
  }

  // Delete a single report entry owned by the person, preserving the rest of the group and any linked task.
  function remove(readerSpace, reportId) {
    if (typeof reportId !== "string" || !reportId.trim()) fail(400, "Invalid report ID.");
    const id = reportId.trim();
    const allSpaces = lib.spaces();
    const spaceMap = new Map(allSpaces.map(row => [row.id, row]));
    const reader = spaceMap.get(readerSpace.id);
    if (!reader) fail(404, "Space not found.");

    const row = sql.get`SELECT * FROM tet_friction_reports WHERE id=${id} AND deletedAt IS NULL`;
    if (!row) fail(404, "Report not found.");

    // Verify the report belongs to `readerSpace` and its source is visible (never leak invisible IDs).
    let belongs = false;
    if (reader.kataProject) {
      belongs = row.projectId === reader.id;
    } else if (row.projectId) {
      const proj = spaceMap.get(row.projectId);
      belongs = Boolean(proj && proj.parentId === reader.id && sees(reader, proj));
    } else {
      belongs = row.spaceId === reader.id;
    }
    const srcSpace = resolveSourceSpace(row, spaceMap);
    if (!belongs || !srcSpace || !sees(reader, srcSpace)) fail(404, "Report not found.");

    const ts = new Date(now()).toISOString();
    sql.run`UPDATE tet_friction_reports SET deletedAt=${ts} WHERE id=${id} AND deletedAt IS NULL`;
    return { removed: id };
  }

  function purgeSpace(spaceId) {
    sql.run`DELETE FROM tet_friction_reports WHERE spaceId=${spaceId} OR projectId=${spaceId}`;
  }

  return { record, list, remove, purgeSpace };
}
