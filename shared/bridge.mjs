// SPDX-License-Identifier: MPL-2.0
import { lstatSync, readFileSync } from "node:fs";

// The descriptor of this computer's private loopback bridge, while the process that wrote it runs.
export function readPrivateBridgeFile(filePath) {
  try {
    const st = lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return null;
    if ((st.mode & 0o077) !== 0) return null;
    const raw = JSON.parse(readFileSync(filePath, "utf8"));
    const url = typeof raw.url === "string" ? raw.url : "";
    const token = typeof raw.token === "string" ? raw.token : "";
    const pid = typeof raw.pid === "number" && Number.isInteger(raw.pid) && raw.pid > 1 ? raw.pid : 0;
    if (!/^http:\/\/127\.0\.0\.1:\d{1,5}\/tasks$/.test(url) || !/^[a-zA-Z0-9_-]{32,128}$/.test(token) || !pid) {
      return null;
    }
    process.kill(pid, 0);
    return { origin: url.slice(0, -"/tasks".length), token, preferencesToken: raw.preferencesToken };
  } catch {
    return null;
  }
}
