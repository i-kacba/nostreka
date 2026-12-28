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

// Preserve meaningful technical operators (<, >, =, !=, prefix !, +, -, *, /, %, &, |, ^, ~, ≤, ≥, ≠)
// while stripping only sentence/clause punctuation and sentence-ending exclamation/question marks.
const fold = text => text
  .normalize("NFD")
  .toLowerCase()
  .replace(/\p{M}/gu, "")
  .replaceAll("ł", "l")
  .replace(/[.,;:'"„”«»()[\]{}?]+/gu, " ")
  .replace(/(?<![=<>!])!(?![=\p{L}\p{N}_])/gu, " ")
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
      seenCount INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS tet_friction_requests (
      sourceKey TEXT NOT NULL,
      requestId TEXT NOT NULL,
      reportId TEXT NOT NULL,
      payloadHash TEXT NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (sourceKey, requestId)
    );
    CREATE TABLE IF NOT EXISTS tet_friction_work_keys (
      reportId TEXT NOT NULL,
      workKey TEXT NOT NULL,
      PRIMARY KEY (reportId, workKey)
    );
    CREATE INDEX IF NOT EXISTS tet_friction_reports_space ON tet_friction_reports (spaceId);
    CREATE INDEX IF NOT EXISTS tet_friction_reports_project ON tet_friction_reports (projectId);
    CREATE INDEX IF NOT EXISTS tet_friction_reports_fp ON tet_friction_reports (spaceId, fingerprint);
    CREATE INDEX IF NOT EXISTS tet_friction_requests_report ON tet_friction_requests (reportId);
    CREATE INDEX IF NOT EXISTS tet_friction_work_keys_key ON tet_friction_work_keys (workKey);
  `);
  const sql = db.createTagStore();
  if (!sql.get`SELECT 1 FROM pragma_table_info('tet_friction_requests') WHERE name='deleted'`) {
    db.exec("ALTER TABLE tet_friction_requests ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0");
  }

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

  async function resolveVisibleTask(uid, viewerA, viewerB, signal) {
    if (!uid || !kata) return null;
    const inspected = await kata.inspectIssue(uid, signal).catch(() => null);
    signal?.throwIfAborted();
    if (!inspected) return null;
    const projectSpace = lib.spaces().find(row => row.id === inspected.spaceId && row.kataProject);
    if (!projectSpace || !sees(viewerA, projectSpace) || !sees(viewerB, projectSpace)) return null;
    return formatTask(inspected, projectSpace);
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
    let sourceKind, sourceEnvId = null, sourceThreadId = null, sourceRootThreadId = null, threadWorkKey;
    if (context?.kind === "thread") {
      sourceKind = "thread";
      sourceEnvId = context.environmentId;
      sourceThreadId = context.threadId;
      const ref = liveRef(sourceEnvId, sourceThreadId);
      const currentSpace = lib.spaceOf(ref);
      if (!currentSpace) fail(403, "Conversation unavailable.");
      const root = sourceThread(ref);
      const sourceRootEnvId = root?.environmentId ?? sourceEnvId;
      sourceRootThreadId = root?.threadId ?? context.parentThreadId ?? sourceThreadId;
      threadWorkKey = `thread:${sourceRootEnvId}:${sourceRootThreadId}`;
    } else {
      sourceKind = "tet";
      const contactRef = contact();
      sourceEnvId = contactRef?.environmentId ?? null;
      sourceThreadId = contactRef?.threadId ?? null;
      sourceRootThreadId = sourceThreadId;
      threadWorkKey = `tet:${callerHolderId}:${sourceThreadId ?? "home"}`;
    }

    // For project-scoped targets, key identity on the stable projectId (not holderId) so moving
    // a project between open Spaces preserves retry and resumption identity.
    const targetKey = projectId ? `project:${projectId}` : `space:${holderId}`;
    const parsedTask = parseTaskInput(params.task);
    const explicitTaskKey = parsedTask
      ? (parsedTask.uid ? `uid:${parsedTask.uid}` : `ref:${parsedTask.project.toLowerCase()}#${parsedTask.ref.toLowerCase()}`)
      : "";
    const payloadHash = hash([targetKey, symptom, impact, location ?? "", explicitTaskKey]);
    const sourceKey = JSON.stringify([sourceKind, sourceEnvId ?? "", sourceThreadId ?? "", targetKey]);
    const fingerprint = hash([normalizeLocation(location), fold(symptom)]).slice(0, 32);

    // Check recorded requestId BEFORE requiring explicit task resolution, so a retry after the
    // referenced task/project moved or the report was deleted still resolves as retry/deleted
    // instead of failing with 403.
    if (requestId) {
      const prior = sql.get`SELECT reportId, payloadHash, deleted FROM tet_friction_requests
        WHERE sourceKey=${sourceKey} AND requestId=${requestId}`;
      if (prior) {
        if (prior.payloadHash !== payloadHash) {
          fail(409, "Request ID was already used for a different report.");
        }
        const initialBoundary = accessBoundary(caller);
        const initialGroupId = groupIdOf(holderId, projectId, initialBoundary, fingerprint);
        if (prior.deleted) {
          return {
            id: prior.reportId,
            groupId: initialGroupId,
            spaceId: holderId,
            ...(projectId && { projectId }),
            deduplication: "retry",
            deleted: true,
          };
        }
        const priorRow = sql.get`SELECT * FROM tet_friction_reports WHERE id=${prior.reportId}`;
        const retryTaskInfo = priorRow?.taskUid
          ? await resolveVisibleTask(priorRow.taskUid, caller, target, signal)
          : null;
        const liveSpaces = new Map(lib.spaces().map(row => [row.id, row]));
        const liveCaller = liveSpaces.get(caller.id);
        const liveTarget = liveSpaces.get(target.id);
        if (!liveCaller || !liveTarget || !sees(liveCaller, liveTarget)) {
          fail(403, "Space is not visible from this conversation.");
        }
        const liveHolderId = liveTarget.parentId ?? liveTarget.id;
        const liveBoundary = accessBoundary(liveCaller);
        const liveRow = sql.get`SELECT * FROM tet_friction_reports WHERE id=${prior.reportId}`;
        const rowSrc = liveRow && resolveSourceSpace(liveRow, liveSpaces);
        const rowProjOk = liveRow && (!liveRow.projectId || (liveSpaces.get(liveRow.projectId) && sees(liveCaller, liveSpaces.get(liveRow.projectId)) && sees(liveTarget, liveSpaces.get(liveRow.projectId))));
        if (!liveRow || !rowProjOk || !rowSrc || !sees(liveCaller, rowSrc) || !sees(liveTarget, rowSrc) || accessBoundary(rowSrc) !== liveBoundary) {
          return {
            spaceId: liveHolderId,
            ...(projectId && { projectId }),
            deduplication: "retry",
            unavailable: true,
          };
        }
        const taskOut = retryTaskInfo && liveSpaces.get(retryTaskInfo.projectId)?.kataProject &&
          sees(liveCaller, liveSpaces.get(retryTaskInfo.projectId)) && sees(liveTarget, liveSpaces.get(retryTaskInfo.projectId))
          ? retryTaskInfo
          : null;
        return {
          id: liveRow.id,
          groupId: groupIdOf(liveHolderId, projectId, liveBoundary, fingerprint),
          spaceId: liveHolderId,
          ...(projectId && { projectId }),
          deduplication: "retry",
          seenCount: liveRow.seenCount,
          task: liveRow.taskUid ? taskOut : null,
        };
      }
    }

    // Optional read-only task linking for new requests (explicit or unambiguous open thread task).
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
          const info = await resolveVisibleTask(found.uid, caller, target, signal);
          if (info) {
            linkedTask = { uid: info.uid, projectId: info.projectId, ref: info.ref };
            linkedTaskInfo = info;
          }
        }
      }
    }

    // Re-check visibility after async task lookups in case a Space or thread moved meanwhile.
    const liveSpaces = new Map(lib.spaces().map(row => [row.id, row]));
    const liveCaller = liveSpaces.get(caller.id);
    const liveTarget = liveSpaces.get(target.id);
    if (!liveCaller || !liveTarget || !sees(liveCaller, liveTarget)) {
      fail(403, "Space is not visible from this conversation.");
    }
    const liveHolderId = liveTarget.parentId ?? liveTarget.id;
    if (sourceKind === "thread") {
      const liveThreadSpaceId = lib.spaceOf(liveRef(sourceEnvId, sourceThreadId));
      const liveThreadSpace = liveThreadSpaceId && liveSpaces.get(liveThreadSpaceId);
      if (!liveThreadSpace || !sees(liveThreadSpace, liveTarget) || ((liveThreadSpace.parentId ?? liveThreadSpace.id) !== liveHolderId && !liveThreadSpace.visibleToOthers)) {
        fail(403, "Space is not visible from this conversation.");
      }
    }

    const boundary = accessBoundary(liveCaller);
    const scopeKey = JSON.stringify([targetKey, boundary]);
    const groupId = groupIdOf(liveHolderId, projectId, boundary, fingerprint);
    const ts = new Date(now()).toISOString();

    const isRowVisibleInScope = row => {
      if (!row) return false;
      if (row.projectId) {
        const proj = liveSpaces.get(row.projectId);
        if (!proj || !sees(liveCaller, proj) || !sees(liveTarget, proj)) return false;
      }
      const rowSrc = resolveSourceSpace(row, liveSpaces);
      if (!rowSrc || !sees(liveCaller, rowSrc) || !sees(liveTarget, rowSrc)) return false;
      return accessBoundary(rowSrc) === boundary;
    };

    const verifyTaskStillVisible = taskInfo => {
      if (!taskInfo) return null;
      const proj = liveSpaces.get(taskInfo.projectId);
      return proj && proj.kataProject && sees(liveCaller, proj) && sees(liveTarget, proj) ? taskInfo : null;
    };

    const outcome = atomic(() => {
      // 1. Concurrent retry race check inside the transaction.
      if (requestId) {
        const prior = sql.get`SELECT reportId, payloadHash, deleted FROM tet_friction_requests
          WHERE sourceKey=${sourceKey} AND requestId=${requestId}`;
        if (prior) {
          if (prior.payloadHash !== payloadHash) {
            fail(409, "Request ID was already used for a different report.");
          }
          if (prior.deleted) {
            return {
              result: {
                id: prior.reportId,
                groupId,
                spaceId: liveHolderId,
                ...(projectId && { projectId }),
                deduplication: "retry",
                deleted: true,
              },
            };
          }
          const row = sql.get`SELECT * FROM tet_friction_reports WHERE id=${prior.reportId}`;
          if (!isRowVisibleInScope(row)) {
            return {
              result: {
                spaceId: liveHolderId,
                ...(projectId && { projectId }),
                deduplication: "retry",
                unavailable: true,
              },
            };
          }
          return {
            result: {
              id: row.id,
              groupId,
              spaceId: liveHolderId,
              ...(projectId && { projectId }),
              deduplication: "retry",
              seenCount: row.seenCount,
              task: row.taskUid && linkedTaskInfo?.uid === row.taskUid ? verifyTaskStillVisible(linkedTaskInfo) : null,
            },
            storedTaskUid: row.taskUid && linkedTaskInfo?.uid !== row.taskUid ? row.taskUid : null,
          };
        }
      }

      // 2. Resumption of the same work: match by any recorded thread root workKey OR same linked taskUid,
      //    only among rows whose live source and access scope remain visible to this caller,
      //    and never collapse two different explicitly/distinctly linked tasks into one entry.
      const candidates = projectId
        ? sql.all`SELECT * FROM tet_friction_reports
            WHERE projectId=${projectId} AND fingerprint=${fingerprint}
            ORDER BY createdAt DESC`
        : sql.all`SELECT * FROM tet_friction_reports
            WHERE spaceId=${liveHolderId} AND projectId IS NULL AND fingerprint=${fingerprint}
            ORDER BY createdAt DESC`;
      const resumed = candidates.find(row => {
        if (linkedTask && row.taskUid && row.taskUid !== linkedTask.uid) return false;
        const sameWork = row.workKey === threadWorkKey ||
          Boolean(sql.get`SELECT 1 FROM tet_friction_work_keys WHERE reportId=${row.id} AND workKey=${threadWorkKey}`) ||
          Boolean(linkedTask && row.taskUid === linkedTask.uid);
        return sameWork && isRowVisibleInScope(row);
      });
      if (resumed) {
        const nextSeen = resumed.seenCount + 1;
        const nextTaskUid = resumed.taskUid ?? linkedTask?.uid ?? null;
        const nextTaskProjectId = resumed.taskProjectId ?? linkedTask?.projectId ?? null;
        const nextTaskRef = resumed.taskRef ?? linkedTask?.ref ?? null;
        sql.run`UPDATE tet_friction_reports
          SET spaceId=${liveHolderId}, updatedAt=${ts}, seenCount=${nextSeen}, taskUid=${nextTaskUid}, taskProjectId=${nextTaskProjectId}, taskRef=${nextTaskRef}
          WHERE id=${resumed.id}`;
        sql.run`INSERT OR IGNORE INTO tet_friction_work_keys (reportId, workKey) VALUES (${resumed.id}, ${threadWorkKey})`;
        if (requestId) {
          sql.run`INSERT INTO tet_friction_requests (sourceKey, requestId, reportId, payloadHash, deleted)
            VALUES (${sourceKey}, ${requestId}, ${resumed.id}, ${payloadHash}, 0)`;
        }
        return {
          result: {
            id: resumed.id,
            groupId,
            spaceId: liveHolderId,
            ...(projectId && { projectId }),
            deduplication: "resumed",
            seenCount: nextSeen,
            task: nextTaskUid && linkedTaskInfo?.uid === nextTaskUid ? verifyTaskStillVisible(linkedTaskInfo) : null,
          },
          storedTaskUid: nextTaskUid && linkedTaskInfo?.uid !== nextTaskUid ? nextTaskUid : null,
        };
      }

      // 3. New independent observation.
      const id = "fr-" + randomUUID();
      sql.run`INSERT INTO tet_friction_reports (
        id, spaceId, projectId, scopeKey, fingerprint, symptom, impact, location,
        sourceKind, sourceSpaceId, sourceEnvId, sourceThreadId, sourceRootThreadId,
        workKey, taskUid, taskProjectId, taskRef, createdAt, updatedAt, seenCount
      ) VALUES (
        ${id}, ${liveHolderId}, ${projectId}, ${scopeKey}, ${fingerprint}, ${symptom}, ${impact}, ${location},
        ${sourceKind}, ${callerHolderId}, ${sourceEnvId}, ${sourceThreadId}, ${sourceRootThreadId},
        ${threadWorkKey}, ${linkedTask?.uid ?? null}, ${linkedTask?.projectId ?? null}, ${linkedTask?.ref ?? null},
        ${ts}, ${ts}, 1
      )`;
      sql.run`INSERT OR IGNORE INTO tet_friction_work_keys (reportId, workKey) VALUES (${id}, ${threadWorkKey})`;
      if (requestId) {
        sql.run`INSERT INTO tet_friction_requests (sourceKey, requestId, reportId, payloadHash, deleted)
          VALUES (${sourceKey}, ${requestId}, ${id}, ${payloadHash}, 0)`;
      }
      return {
        result: {
          id,
          groupId,
          spaceId: liveHolderId,
          ...(projectId && { projectId }),
          deduplication: "new",
          seenCount: 1,
          task: verifyTaskStillVisible(linkedTaskInfo),
        },
      };
    });

    if (outcome.storedTaskUid) {
      outcome.result.task = await resolveVisibleTask(outcome.storedTaskUid, liveCaller, liveTarget, signal);
    }
    return outcome.result;
  }

  function candidateRowsFor(readerSpace, allSpaces) {
    if (readerSpace.kataProject) {
      return sql.all`SELECT * FROM tet_friction_reports WHERE projectId=${readerSpace.id} ORDER BY updatedAt DESC, id ASC`;
    }
    const projects = heldProjects(allSpaces, readerSpace.id, Boolean(readerSpace.archived))
      .filter(p => sees(readerSpace, p))
      .map(p => p.id);
    const direct = sql.all`SELECT * FROM tet_friction_reports
      WHERE spaceId=${readerSpace.id} AND projectId IS NULL
      ORDER BY updatedAt DESC, id ASC`;
    if (!projects.length) return direct;
    const placeholders = projects.map(() => "?").join(",");
    const fromProjects = db.prepare(
      `SELECT * FROM tet_friction_reports WHERE projectId IN (${placeholders}) ORDER BY updatedAt DESC, id ASC`,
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

  // Delete a single report entry owned by the person: purge its content and work keys from SQLite,
  // keeping only the minimal request tombstone so late retries do not resurrect it.
  function remove(readerSpace, reportId) {
    if (typeof reportId !== "string" || !reportId.trim()) fail(400, "Invalid report ID.");
    const id = reportId.trim();
    const allSpaces = lib.spaces();
    const spaceMap = new Map(allSpaces.map(row => [row.id, row]));
    const reader = spaceMap.get(readerSpace.id);
    if (!reader) fail(404, "Space not found.");

    const row = sql.get`SELECT * FROM tet_friction_reports WHERE id=${id}`;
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

    atomic(() => {
      sql.run`UPDATE tet_friction_requests SET deleted=1 WHERE reportId=${id}`;
      sql.run`DELETE FROM tet_friction_work_keys WHERE reportId=${id}`;
      sql.run`DELETE FROM tet_friction_reports WHERE id=${id}`;
    });
    return { removed: id };
  }

  function purgeSpace(spaceId) {
    atomic(() => {
      const ids = sql.all`SELECT id FROM tet_friction_reports
        WHERE (projectId IS NULL AND spaceId=${spaceId}) OR projectId=${spaceId}`.map(r => r.id);
      if (!ids.length) return;
      const placeholders = ids.map(() => "?").join(",");
      db.prepare(`DELETE FROM tet_friction_requests WHERE reportId IN (${placeholders})`).run(...ids);
      db.prepare(`DELETE FROM tet_friction_work_keys WHERE reportId IN (${placeholders})`).run(...ids);
      db.prepare(`DELETE FROM tet_friction_reports WHERE id IN (${placeholders})`).run(...ids);
    });
  }

  return { record, list, remove, purgeSpace };
}
