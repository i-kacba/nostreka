// SPDX-License-Identifier: MPL-2.0
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { MAX_FILE_BYTES, parseLibraryTree } from "../shared/library-parser.mjs";

// Match the Git source's preflight limits in shared/library-parser.mjs.
const MAX_FILES = 512;
const MAX_BYTES = 2 * 1024 * 1024;
const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

class ManagedError extends Error {
  constructor(code, digest) {
    super(code);
    this.code = code;
    if (digest) this.digest = digest;
  }
}

function checkTrust(stat, path) {
  if (stat.uid !== 0 && stat.uid !== process.geteuid()) throw new ManagedError("unsafe_owner");
  if (stat.isSymbolicLink()) return; // Link modes are ignored on POSIX.
  if ((path === "/tmp" || path === "/private/tmp") && stat.uid === 0 && (stat.mode & 0o1000)) return;
  if (stat.mode & 0o022) throw new ManagedError("unsafe_permissions");
}

// Check both sides of each installer link. realpath alone would skip the
// directories containing the selectors, including the active revision link.
async function resolveGeneration(root) {
  let path = "/";
  let links = 0;
  const pending = root.split("/");
  while (pending.length) {
    const part = pending.shift();
    if (!part || part === ".") continue;
    if (part === "..") {
      path = dirname(path);
      continue;
    }
    const next = join(path, part);
    const stat = await fs.lstat(next);
    checkTrust(stat, next);
    if (stat.isSymbolicLink()) {
      if (++links > 40) throw new ManagedError("invalid_root");
      const target = await fs.readlink(next, "buffer");
      const text = target.toString();
      if (!isUtf8(target)) throw new ManagedError("invalid_root");
      if (isAbsolute(text)) path = "/";
      pending.unshift(...text.split("/"));
    } else {
      if (!stat.isDirectory()) throw new ManagedError("invalid_root");
      path = next;
    }
  }
  if (["/", "/tmp", "/private/tmp"].includes(path)) throw new ManagedError("invalid_root");
  const stat = await fs.lstat(path);
  checkTrust(stat, path);
  if (!stat.isDirectory()) throw new ManagedError("concurrent_swap");
  return { path, stat };
}

function unchanged(before, after) {
  if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeMs !== after.ctimeMs) {
    throw new ManagedError("concurrent_swap");
  }
}

async function withDirectory(path, stat, visit) {
  const dir = await fs.open(path, constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    unchanged(stat, await dir.stat());
    // Linux supports descriptor-relative traversal via procfs. On macOS
    // use the resolved immutable path and verify the identity on each open.
    const result = await visit(process.platform === "linux" ? "/proc/self/fd/" + dir.fd : path);
    unchanged(stat, await dir.stat());
    return result;
  } finally {
    await dir.close();
  }
}

async function inventory(root) {
  let count = 0;
  let bytes = 0;
  let directories = 0;
  async function walk(path, prefix) {
    const children = [];
    for await (const item of await fs.opendir(path, { encoding: "buffer" })) {
      const name = item.name.toString();
      if (!isUtf8(item.name) || name.includes("\\")) throw new ManagedError("invalid_entry");
      const relPath = prefix ? prefix + "/" + name : name;
      const child = join(path, name);
      const stat = await fs.lstat(child);
      checkTrust(stat);
      if (!stat.isDirectory() && !stat.isFile()) throw new ManagedError("unsafe_file_type");
      if (!prefix) {
        if (name !== "rules" && name !== "skills") throw new ManagedError("invalid_root");
        if (!stat.isDirectory()) throw new ManagedError("incomplete_tree");
      }
      if (stat.isDirectory()) {
        if (++directories > 2 * MAX_FILES || relPath.length > 800) throw new ManagedError("limit_exceeded");
        if (prefix === "rules") throw new ManagedError("invalid_entry");
        const nested = await withDirectory(child, stat, dir => walk(dir, relPath));
        if (prefix && !nested.length) throw new ManagedError("invalid_entry");
        children.push({ name, stat, nested });
      } else {
        if ((stat.mode & 0o111) || stat.nlink !== 1) throw new ManagedError("unsafe_file_type");
        bytes += stat.size;
        if (++count > MAX_FILES || bytes > MAX_BYTES || stat.size > MAX_FILE_BYTES) {
          throw new ManagedError("limit_exceeded");
        }
        if (name === ".gitkeep" || name === ".DS_Store") continue;
        children.push({ name, relPath, stat });
      }
    }
    return children;
  }
  const tree = await walk(root, "");
  if (tree.length !== 2) throw new ManagedError("incomplete_tree");
  if (count && tree.every(dir => !dir.nested.length)) throw new ManagedError("invalid_entry");
  return tree;
}

async function load(path, tree, files) {
  for (const { name, relPath, stat, nested } of tree) {
    const child = join(path, name);
    if (nested) {
      await withDirectory(child, stat, dir => load(dir, nested, files));
      continue;
    }
    const file = await fs.open(child, constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      unchanged(stat, await file.stat());
      const content = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < stat.size) {
        const { bytesRead } = await file.read(content, offset, stat.size - offset);
        if (!bytesRead) throw new ManagedError("concurrent_swap");
        offset += bytesRead;
      }
      unchanged(stat, await file.stat());
      files.push({ relPath, pathBytes: Buffer.from(relPath), mode: "100644", content });
    } finally {
      await file.close();
    }
  }
}

function parse(files) {
  const hash = createHash("sha256").update("managed-guidance-content.v1\n");
  files.sort((a, b) => Buffer.compare(a.pathBytes, b.pathBytes));
  for (const { pathBytes, content } of files) {
    const length = Buffer.alloc(12);
    length.writeUInt32BE(pathBytes.length);
    length.writeBigUInt64BE(BigInt(content.length), 4);
    hash.update(length.subarray(0, 4)).update(pathBytes).update(length.subarray(4)).update(content);
  }
  const digest = "sha256:" + hash.digest("hex");
  let entries;
  try {
    entries = parseLibraryTree(files, { source: "managed", sourceId: "managed" });
  } catch (error) {
    if (/^Duplicate (rule|skill) name /.test(error.message)) throw new ManagedError("duplicate_key", digest);
    if (/exceeds the \d+-(entry|file) /.test(error.message)) throw new ManagedError("limit_exceeded", digest);
    throw new ManagedError("invalid_entry", digest);
  }
  for (const { hosts, forRoles } of entries) {
    if (!hosts) continue;
    const workOnly = forRoles === "work" || (forRoles.work && !forRoles.tet);
    if (!workOnly || hosts.some(host => !UUID.test(host))) throw new ManagedError("invalid_entry", digest);
  }
  return { digest, entries };
}

async function readGeneration(root) {
  const pinned = await resolveGeneration(root);
  const files = [];
  let failure;
  try {
    await withDirectory(pinned.path, pinned.stat, async dir => {
      const tree = await inventory(dir);
      await load(dir, tree, files);
    });
  } catch (error) {
    failure = error;
  }
  // Retention can remove part of the old revision even during preflight.
  const current = await resolveGeneration(root).catch(error => {
    if (error.code === "ENOENT") throw new ManagedError("concurrent_swap");
    throw error;
  });
  if (current.path !== pinned.path || failure?.code === "ENOENT") throw new ManagedError("concurrent_swap");
  unchanged(pinned.stat, current.stat);
  if (failure) throw failure;
  return parse(files);
}

export async function readManagedTree(root) {
  if (typeof root !== "string" || !isAbsolute(root) || root.includes("\0") || root.split("/").includes("..")) {
    throw new ManagedError("invalid_root");
  }
  for (let attempt = 0; ; attempt++) {
    try {
      return await readGeneration(root);
    } catch (error) {
      if (!attempt && error.code === "concurrent_swap") continue;
      if (error instanceof ManagedError) throw error;
      throw new ManagedError(error.code === "ENOENT" ? "missing_root" : "io_error");
    }
  }
}
