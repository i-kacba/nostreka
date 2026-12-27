// SPDX-License-Identifier: MPL-2.0
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fail } from "../shared/seszat.mjs";

// Keep the same value for authorization, connection revisions and redaction until Tet restarts.
const files = new Map();

export function credential(name) {
  const path = process.env[`NOSTREKA_TET_FILE_${name}`];
  if (path === undefined) return process.env[name];
  if (process.env[name] !== undefined || !isAbsolute(path)) {
    fail(400, "Set either a Tet credential or an absolute path to its file.");
  }
  if (files.has(path)) return files.get(path);
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 65536) {
      throw new Error();
    }
    const value = readFileSync(fd, "utf8").replace(/\r?\n$/, "");
    if (!value.trim() || /[\r\n\0]/.test(value)) throw new Error();
    files.set(path, value);
    return value;
  } catch {
    fail(400, "Use a private, readable Tet credential file with a single value.");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
