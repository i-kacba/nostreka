// SPDX-License-Identifier: MPL-2.0
// Links that let anyone who has them download one Space file or add files to one
// Space folder. The computer that keeps the files owns the list, the deadlines
// and the withdrawals. Connect only introduces a guest to it.
import { createHash, randomBytes } from "node:crypto";
import { linkKeys } from "../shared/link-keys.mjs";

const HOUR = 60 * 60 * 1000, DAY = 24 * HOUR, GIB = 1024 ** 3;
export const linkLimits = { minMs: HOUR, maxMs: 30 * DAY, defaultMs: 7 * DAY, fileBytes: 2 * GIB, totalBytes: 10 * GIB };
const MAX_LINKS = 200;
const MAX_OPEN_UPLOADS = 20;
// A full disk would stop everything else on this computer.
const KEEP_FREE_BYTES = GIB;

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const digest = value => createHash("sha256").update(value).digest("base64url");

export function createFileLinks(db, files, { now, onChange }) {
  const sql = db.createTagStore();
  db.exec(`
    CREATE TABLE IF NOT EXISTS lib_file_links (
      id TEXT PRIMARY KEY,
      seed TEXT NOT NULL,
      token TEXT NOT NULL,
      secret TEXT NOT NULL,
      spaceId TEXT NOT NULL REFERENCES lib_spaces(id) ON DELETE CASCADE,
      path TEXT NOT NULL,
      receive INTEGER NOT NULL,
      createdAt INTEGER NOT NULL,
      expires INTEGER NOT NULL,
      files INTEGER NOT NULL DEFAULT 0,
      bytes INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS lib_file_link_uploads (
      uploadId TEXT PRIMARY KEY REFERENCES lib_space_uploads(uploadId) ON DELETE CASCADE,
      linkId TEXT NOT NULL REFERENCES lib_file_links(id) ON DELETE CASCADE,
      size INTEGER NOT NULL,
      done INTEGER NOT NULL DEFAULT 0
    );
  `);
  const listeners = new Set();
  // Set while this computer is connected: where its links open.
  let origin = null;
  const changed = () => { for (const listener of listeners) listener(); };
  const live = id => sql.get`SELECT * FROM lib_file_links WHERE id=${id} AND expires>${now()}`;
  const space = link => sql.get`SELECT * FROM lib_spaces WHERE id=${link.spaceId}`;
  const shown = link => ({ id: link.id, path: link.path, receive: !!link.receive, createdAt: link.createdAt,
    expires: link.expires, files: link.files, bytes: link.bytes, url: origin && `${origin}/link#${link.seed}` });

  function list(owner) {
    sql.run`DELETE FROM lib_file_links WHERE expires<=${now()}`;
    return { links: sql.all`SELECT * FROM lib_file_links WHERE spaceId=${owner.id} ORDER BY createdAt DESC`.map(shown),
      limits: linkLimits, online: !!origin };
  }

  async function create(owner, { path = "", receive = false, expires = now() + linkLimits.defaultMs }) {
    if (!origin) fail(503, "Links need a computer connected to an up-to-date Nostreka Connect.");
    if (typeof receive !== "boolean") fail(400, "Choose a file to share or a folder for new files.");
    // Leave room for the clock of the device that chose the time.
    const left = expires - now(), slack = 5 * 60 * 1000;
    if (!Number.isSafeInteger(expires) || left < linkLimits.minMs - slack || left > linkLimits.maxMs + slack)
      fail(400, "A link can last from one hour to 30 days.");
    const target = files.stat(owner, path);
    if (target.kind !== (receive ? "directory" : "file")) fail(400, "Choose a file to share or a folder for new files.");
    const seed = randomBytes(32).toString("base64url");
    const { id, token, secret } = await linkKeys(seed);
    sql.run`DELETE FROM lib_file_links WHERE expires<=${now()}`;
    if (sql.get`SELECT count(*) AS n FROM lib_file_links`.n >= MAX_LINKS) fail(409, "Too many links. Withdraw one first.");
    sql.run`INSERT INTO lib_file_links(id, seed, token, secret, spaceId, path, receive, createdAt, expires)
      VALUES (${id}, ${seed}, ${token}, ${secret}, ${owner.id}, ${target.path}, ${Number(receive)}, ${now()}, ${expires})`;
    changed();
    return shown(live(id));
  }

  async function withdraw(owner, id) {
    if (typeof id !== "string") fail(400, "Choose a link.");
    const uploads = sql.all`SELECT u.uploadId FROM lib_file_link_uploads u JOIN lib_file_links l ON l.id=u.linkId
      WHERE l.id=${id} AND l.spaceId=${owner.id} AND u.done=0`;
    sql.run`DELETE FROM lib_file_links WHERE id=${id} AND spaceId=${owner.id}`;
    changed();
    for (const { uploadId } of uploads) await files.abortUpload(owner, uploadId).catch(() => {});
    return { withdrawn: true };
  }

  // The same file operations a paired device uses, narrowed to what the link is
  // for. A guest's own path and Space are ignored and never answered.
  function guest(id) {
    const current = () => live(id) ?? fail(403, "This link has ended.");
    const own = uploadId => {
      const link = current();
      if (!sql.get`SELECT 1 FROM lib_file_link_uploads WHERE uploadId=${String(uploadId)} AND linkId=${id}`) fail(404, "Upload not found.");
      return space(link);
    };
    const seen = ({ uploadId, offset, expectedSize, status }) => ({ uploadId, offset, expectedSize, status });
    const { receive } = current();
    if (!receive) return { actions: ["stat", "read"], files: { enabled: true,
      stat() {
        const link = current();
        const { name, kind, size, mime, revisionId } = files.stat(space(link), link.path);
        return { name, kind, size, mime, revisionId, expires: link.expires };
      },
      read: () => fail(400, "Read the file as a stream."),
      openRange(_space, _path, options) {
        const link = current();
        const opened = files.openRange(space(link), link.path, options);
        // Counted once per download, by its last part.
        if (opened.end + 1 >= opened.totalSize) sql.run`UPDATE lib_file_links SET files=files+1 WHERE id=${id}`;
        return { ...opened, path: opened.name };
      },
    } };
    const pending = () => sql.get`SELECT count(*) AS n, coalesce(sum(size),0) AS bytes FROM lib_file_link_uploads WHERE linkId=${id} AND done=0`;
    return { actions: ["stat", "uploadStart", "uploadStatus", "uploadChunk", "uploadCommit", "uploadAbort"], files: { enabled: true,
      stat() {
        const link = current();
        return { kind: "directory", expires: link.expires, fileBytes: linkLimits.fileBytes,
          left: Math.max(0, linkLimits.totalBytes - link.bytes - pending().bytes) };
      },
      startUpload(_space, { path: name, size }) {
        const link = current(), waiting = pending();
        if (typeof name !== "string" || !name || !Number.isSafeInteger(size) || size < 0) fail(400, "Invalid upload request.");
        if (size > linkLimits.fileBytes) fail(413, "This file is too large.");
        if (link.bytes + waiting.bytes + size > linkLimits.totalBytes) fail(413, "This link has no room for this file.");
        if (waiting.n >= MAX_OPEN_UPLOADS) fail(429, "Too many uploads at once. Try again shortly.");
        const owner = space(link);
        const { availableBytes } = files.rootCapacity(files.effectiveBinding(owner).storageRootId);
        if (!(availableBytes - waiting.bytes - size > KEEP_FREE_BYTES)) fail(413, "There is no room for this file on the computer.");
        const upload = files.startUpload(owner, { path: files.freePath(owner, link.path, name), size });
        sql.run`INSERT INTO lib_file_link_uploads(uploadId, linkId, size) VALUES (${upload.uploadId}, ${id}, ${size})`;
        return seen(upload);
      },
      uploadStatus: (_space, uploadId) => seen(files.uploadStatus(own(uploadId), uploadId)),
      async appendUploadChunk(_space, uploadId, offset, data, options) {
        const { offset: next } = await files.appendUploadChunk(own(uploadId), uploadId, offset, data, options);
        return { uploadId, offset: next };
      },
      async commitUpload(_space, uploadId, { sha256 }) {
        const owner = own(uploadId);
        const { name, size } = await files.commitUpload(owner, uploadId, { sha256, keepBoth: true });
        // A guest who missed the answer asks again and gets the same one.
        const { changes } = sql.run`UPDATE lib_file_link_uploads SET done=1 WHERE uploadId=${uploadId} AND done=0`;
        if (changes) {
          sql.run`UPDATE lib_file_links SET files=files+1, bytes=bytes+${size} WHERE id=${id}`;
          // The folder watcher finds the file already indexed and stays silent.
          onChange();
        }
        return { name, size };
      },
      abortUpload: async (_space, uploadId) => files.abortUpload(own(uploadId), uploadId),
    } };
  }

  // The files of a deleted Space stay on disk, but nobody could withdraw its links any more.
  function forget(spaceId) {
    sql.run`DELETE FROM lib_file_links WHERE spaceId=${spaceId}`;
    changed();
  }

  return {
    list, create, withdraw, forget, guest,
    // The operator serves these to guests and hears about every change.
    find: id => live(id),
    announced: () => sql.all`SELECT id, token, expires FROM lib_file_links WHERE expires>${now()}`
      .map(({ id, token, expires }) => ({ id, auth: digest(token), expires })),
    connected(value) { origin = value; },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
