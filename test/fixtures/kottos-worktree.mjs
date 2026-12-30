// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readTestPackage } from "../../kottos/package.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

/** Fills the empty directory wt with the sources of the unpacked package, ready to edit and pass to --overlay. */
export function makeOverlayWorktree(wt, pkgDir) {
  const releaseMeta = existsSync(join(pkgDir, "release.json"))
    ? JSON.parse(readFileSync(join(pkgDir, "release.json"), "utf8"))
    : null;
  const releaseCommit = releaseMeta?.commit ?? readTestPackage(pkgDir)?.revision;
  let exportedFromGit = false;
  const gitRef = typeof releaseCommit === "string" && /^[0-9a-f]{40}$/.test(releaseCommit)
    ? releaseCommit
    : "HEAD";
  const hasCommit = spawnSync("git", ["-C", repoRoot, "cat-file", "-e", `${gitRef}^{commit}`], { encoding: "utf8" });
  if (hasCommit.status === 0) {
    const archive = spawnSync("git", ["-C", repoRoot, "archive", "--format=tar", gitRef], { maxBuffer: 256 * 1024 * 1024 });
    assert.equal(archive.status, 0, archive.stderr?.toString());
    const untar = spawnSync("tar", ["-xf", "-", "-C", wt], { input: archive.stdout });
    assert.equal(untar.status, 0, untar.stderr?.toString());
    exportedFromGit = true;
  }
  if (!exportedFromGit) {
    const inputsText = readFileSync(join(pkgDir, "inputs.sha256"), "utf8");
    for (const line of inputsText.split(/\r?\n/)) {
      const match = /^[0-9a-f]{64} [ *](.+)$/.exec(line);
      if (!match) continue;
      const src = join(repoRoot, match[1]);
      if (!existsSync(src)) continue;
      const dst = join(wt, match[1]);
      mkdirSync(dirname(dst), { recursive: true });
      cpSync(src, dst);
    }
    for (const extra of [
      "overlay/src/zen/urlbar/NostrekaTetAvatar.sys.mjs",
      "overlay/src/zen/tabs/nostreka-tet.css",
    ]) {
      if (existsSync(join(repoRoot, extra))) {
        mkdirSync(dirname(join(wt, extra)), { recursive: true });
        cpSync(join(repoRoot, extra), join(wt, extra));
      }
    }
  }
  // Link client/node_modules from the repo so esbuild can bundle without copying hundreds of MB.
  const nodeModules = join(repoRoot, "client/node_modules");
  assert.equal(existsSync(nodeModules), true, "Expected client/node_modules to be installed for E2E overlay test.");
  symlinkSync(nodeModules, join(wt, "client/node_modules"));
  return wt;
}
