// SPDX-License-Identifier: MPL-2.0
// Tests for N06a web UI overlay packaging, layer validation, private-file exclusion,
// hash registration, and clean-vs-overlaid comparison.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  buildWebOverlay,
  inspectWorktreeChanges,
  isPrivatePath,
  isSupportedOverlayFile,
  OVERLAY_MANIFEST_FILE,
  verifyOverlayBundle,
} from "../kottos/overlay.mjs";
import { readTestPackage } from "../kottos/package.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const nostrekaScript = fileURLToPath(new URL("../kottos/nostreka.mjs", import.meta.url));
const overlayScript = fileURLToPath(new URL("../kottos/overlay.mjs", import.meta.url));
const packageRoot = process.env.NOSTREKA_AI_PACKAGE;
const e2eOptions = { skip: !packageRoot && "Set NOSTREKA_AI_PACKAGE to an unpacked package.", timeout: 180_000 };

function makeTempDir(t, prefix = "kottos-n06a-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256Text(text) {
  return createHash("sha256").update(text).digest("hex");
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function writeFiles(baseDir, entries) {
  for (const [rel, content] of Object.entries(entries)) {
    const full = join(baseDir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

function writeInputsFile(pkgDir, sourceDir, relPaths) {
  const lines = relPaths.sort().map(rel => `${sha256File(join(sourceDir, rel))}  ${rel}`);
  writeFileSync(join(pkgDir, "inputs.sha256"), lines.join("\n") + "\n");
}

function processesForData(data) {
  return readdirSync("/proc").filter(pid => {
    try {
      return /^\d+$/.test(pid) && readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes("HOME=" + data);
    } catch {
      return false;
    }
  });
}

async function assertNoProcesses(data) {
  for (let i = 0; i < 100 && processesForData(data).length; i++) await delay(100);
  assert.deepEqual(processesForData(data), []);
}

test("classifies supported web UI files vs files requiring a full build", () => {
  for (const supported of [
    "client/view/app.js",
    "client/view/view.css",
    "client/view/space-page.js",
    "client/view/preview.html",
    "client/t3/ComposerFrame.jsx",
    "client/t3/timelineRows.js",
    "client/browser-page.mjs",
    "client/link-page.mjs",
    "web/page/index.html",
    "web/page/web.css",
    "web/page/portal.js",
    "overlay/src/zen/images/tet-small.svg",
    "overlay/nostreka/nostreka.svg",
    "overlay/src/zen/urlbar/NostrekaTetAvatar.sys.mjs",
    "overlay/src/zen/tabs/nostreka-tet.css",
  ]) {
    assert.equal(isSupportedOverlayFile(supported), true, `expected supported: ${supported}`);
  }

  for (const unsupported of [
    "host/src/main.rs",
    "host/Cargo.toml",
    "tet/main.mjs",
    "shared/seszat.mjs",
    "storage/files-cli.mjs",
    "browser/worker.mjs",
    "connect/owner.mjs",
    "web/main.mjs",
    "web/host.mjs",
    "client/workspace.mjs",
    "client/pages.mjs",
    "client/space-download.mjs",
    "client/t3/commandLabel.mjs",
    "client/package.json",
    "client/package-lock.json",
    "client/build-view.js",
    "client/remote-tabs.sha256",
    "client/view/index.html",
    "client/view/bridge.js",
    "client/view/file.html",
    "client/view/file.js",
    "client/view/file.css",
    "overlay/src/zen/urlbar/NostrekaConnect.sys.mjs",
    "defaults/policy.md",
    "build-seszat.sh",
  ]) {
    assert.equal(isSupportedOverlayFile(unsupported), false, `expected unsupported: ${unsupported}`);
  }
});

test("detects private and secret file paths", () => {
  for (const priv of [
    ".env",
    ".env.local",
    "web/page/.env",
    "web/page/api-secret.js",
    "web/page/api-key.js",
    "web/page/api_key.js",
    "web/page/key.js",
    "web/page/local.js",
    "web/page/session_token.js",
    "web/page/private.pem",
    "web/page/dev.local.css",
    "client/view/.DS_Store",
    "id_ed25519",
  ]) {
    assert.equal(isPrivatePath(priv), true, `expected private: ${priv}`);
  }

  for (const pub of [
    "web/page/index.html",
    "web/page/web.css",
    "web/page/web.js",
    "client/view/app.js",
    "client/view/space-page.js",
  ]) {
    assert.equal(isPrivatePath(pub), false, `expected public: ${pub}`);
  }
});

test("inspectWorktreeChanges allows web UI edits and rejects changes outside the web UI layer", t => {
  const worktree = makeTempDir(t, "kottos-n06a-wt-");
  const pkg = makeTempDir(t, "kottos-n06a-pkg-");
  const baseline = {
    "host/src/main.rs": "fn main() {}\n",
    "tet/main.mjs": "export const tet = 1;\n",
    "shared/seszat.mjs": "export const shared = 1;\n",
    "web/main.mjs": "export const webMain = 1;\n",
    "web/page/index.html": "<!doctype html>\n",
    "web/page/web.css": "body { color: black; }\n",
    "client/view/app.js": "export const app = 1;\n",
    "client/view/view.css": ".root { display: block; }\n",
    "client/view/file.js": "// desktop-only\n",
    "client/t3/commandLabel.mjs": "export const label = 1;\n",
    "client/t3/ComposerFrame.jsx": "export const Frame = () => null;\n",
    "client/package.json": "{\"name\":\"nostreka-conversation\"}\n",
  };
  writeFiles(worktree, baseline);
  writeInputsFile(pkg, worktree, Object.keys(baseline));

  // Unmodified worktree passes with no changed web files.
  assert.deepEqual(inspectWorktreeChanges(worktree, pkg).changedWebFiles, []);

  // Private files in worktree are ignored.
  writeFiles(worktree, {
    ".env": "SECRET_KEY=top-secret\n",
    "web/page/.env": "WEB_SECRET=top-secret\n",
    "tet/.local.mjs": "export const ignored = true;\n",
  });
  assert.deepEqual(inspectWorktreeChanges(worktree, pkg).changedWebFiles, []);

  // Supported web UI changes pass and are reported.
  writeFileSync(join(worktree, "web/page/web.css"), "body { color: green; }\n");
  writeFileSync(join(worktree, "client/view/view.css"), ".root { display: flex; }\n");
  writeFileSync(join(worktree, "client/t3/ComposerFrame.jsx"), "export const Frame = () => 1;\n");
  assert.deepEqual(inspectWorktreeChanges(worktree, pkg).changedWebFiles, [
    "client/t3/ComposerFrame.jsx",
    "client/view/view.css",
    "web/page/web.css",
  ]);

  // Any unsupported change (host, tet, shared, web/main.mjs, desktop-only file.js, client/t3/*.mjs, package.json) fails.
  for (const [rel, modified] of [
    ["host/src/main.rs", "fn main() { println!(\"changed\"); }\n"],
    ["tet/main.mjs", "export const tet = 2;\n"],
    ["shared/seszat.mjs", "export const shared = 2;\n"],
    ["web/main.mjs", "export const webMain = 2;\n"],
    ["client/view/file.js", "// desktop-only changed\n"],
    ["client/t3/commandLabel.mjs", "export const label = 2;\n"],
    ["client/package.json", "{\"name\":\"nostreka-conversation\",\"version\":\"2\"}\n"],
  ]) {
    const original = readFileSync(join(worktree, rel), "utf8");
    writeFileSync(join(worktree, rel), modified);
    assert.throws(
      () => inspectWorktreeChanges(worktree, pkg),
      err => err.code === "full_build_required" && /full build/i.test(err.message) && err.files.includes(rel),
      `expected full_build_required for ${rel}`,
    );
    writeFileSync(join(worktree, rel), original);
  }

  // Newly added file in unsupported runtime directory also triggers full_build_required.
  writeFileSync(join(worktree, "tet/new-feature.mjs"), "export const added = true;\n");
  assert.throws(
    () => inspectWorktreeChanges(worktree, pkg),
    err => err.code === "full_build_required" && err.files.includes("tet/new-feature.mjs"),
  );
  rmSync(join(worktree, "tet/new-feature.mjs"));
});

test("buildWebOverlay refuses non-empty unrelated --out and preserves existing files", async t => {
  const worktree = makeTempDir(t, "kottos-n06a-outguard-wt-");
  const pkg = makeTempDir(t, "kottos-n06a-outguard-pkg-");
  const precious = makeTempDir(t, "kottos-n06a-precious-");
  const files = {
    "client/view/app.js": "export const app = 1;\n",
    "client/view/view.css": "body {}\n",
    "web/page/index.html": "<!doctype html>\n",
  };
  writeFiles(worktree, files);
  writeInputsFile(pkg, worktree, Object.keys(files));
  writeFiles(pkg, { "client/view/gecko.html": "<!doctype html>\n" });
  writeFileSync(join(precious, "work.txt"), "do not delete\n");

  await assert.rejects(
    buildWebOverlay({ source: worktree, root: pkg, out: precious }),
    err => err.code === "invalid_output" && /not empty/i.test(err.message),
  );
  assert.equal(readFileSync(join(precious, "work.txt"), "utf8"), "do not delete\n");

  // Also refuse targeting the worktree itself.
  await assert.rejects(
    buildWebOverlay({ source: worktree, root: pkg, out: worktree }),
    err => err.code === "invalid_output",
  );
  assert.equal(existsSync(join(worktree, "client/view/app.js")), true);
});

test("buildWebOverlay fails cleanly on missing dependencies or aborted signal", async t => {
  const worktree = makeTempDir(t, "kottos-n06a-nodeps-");
  const pkg = makeTempDir(t, "kottos-n06a-pkg-");
  const out = join(makeTempDir(t, "kottos-n06a-out-"), "bundle");
  const files = {
    "client/view/app.js": "export const app = 1;\n",
    "client/view/view.css": "body {}\n",
    "web/page/index.html": "<!doctype html>\n",
  };
  writeFiles(worktree, files);
  writeInputsFile(pkg, worktree, Object.keys(files));
  writeFiles(pkg, { "client/view/gecko.html": "<!doctype html>\n" });

  await assert.rejects(
    buildWebOverlay({ source: worktree, root: pkg, out }),
    err => err.code === "missing_dependencies" && /client\/node_modules/.test(err.message),
  );
  assert.equal(existsSync(out), false);

  const aborted = new AbortController();
  aborted.abort(new Error("Interrupted by SIGINT."));
  await assert.rejects(
    buildWebOverlay({ source: worktree, root: pkg, out, signal: aborted.signal }),
    /Interrupted by SIGINT/,
  );
  assert.equal(existsSync(out), false);
});

test("verifyOverlayBundle detects tampering and release mismatches", t => {
  const bundle = makeTempDir(t, "kottos-n06a-bundle-");
  const pkg = makeTempDir(t, "kottos-n06a-pkg-");
  writeFiles(pkg, { "inputs.sha256": `${sha256Text("a")}  web/page/index.html\n` });
  const inputsSha = sha256File(join(pkg, "inputs.sha256"));

  const viewBytes = Buffer.from("console.log('ok');\n");
  const pageBytes = Buffer.from("<!doctype html>\n");
  writeFiles(bundle, {
    "client/view/app.js": viewBytes,
    "web/page/index.html": pageBytes,
  });
  const files = {
    "client/view/app.js": { sha256: sha256Bytes(viewBytes), size: viewBytes.length },
    "web/page/index.html": { sha256: sha256Bytes(pageBytes), size: pageBytes.length },
  };
  const bundleSha = createHash("sha256")
    .update(`client/view/app.js\0${viewBytes.length}\0${files["client/view/app.js"].sha256}\n`)
    .update(`web/page/index.html\0${pageBytes.length}\0${files["web/page/index.html"].sha256}\n`)
    .digest("hex");

  writeFileSync(
    join(bundle, OVERLAY_MANIFEST_FILE),
    JSON.stringify({
      version: 1,
      kind: "nostreka-web-overlay",
      sha256: bundleSha,
      base_release: { build: null, commit: null },
      base_inputs_sha256: inputsSha,
      changed_files: [],
      files,
    }, null, 2),
  );

  assert.equal(verifyOverlayBundle(bundle, pkg).sha256, bundleSha);

  // Tamper with a served file -> rejected.
  writeFileSync(join(bundle, "web/page/index.html"), "<!doctype html><!-- tampered -->\n");
  assert.throws(() => verifyOverlayBundle(bundle, pkg), err => err.code === "invalid_bundle");

  // Restore file, tamper with package inputs.sha256 -> release_mismatch.
  writeFileSync(join(bundle, "web/page/index.html"), pageBytes);
  writeFileSync(join(pkg, "inputs.sha256"), `${sha256Text("different")}  web/page/index.html\n`);
  assert.throws(() => verifyOverlayBundle(bundle, pkg), err => err.code === "release_mismatch");
});

function sha256Bytes(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

// Prepares a disposable worktree copy matching NOSTREKA_AI_PACKAGE's base revision.
function makeOverlayWorktree(t, pkgDir = packageRoot) {
  const wt = makeTempDir(t, "kottos-n06a-e2e-wt-");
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

function launchNostreka(t, data, extraArgs = [], extraEnv = {}) {
  const child = spawn(
    process.execPath,
    [nostrekaScript, "run", "--data", data, "--package", packageRoot, ...extraArgs],
    { env: { PATH: process.env.PATH, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] },
  );
  child.log = "";
  child.stderr.on("data", chunk => { child.log += chunk; });
  child.done = once(child, "exit");
  t.after(async () => {
    child.kill("SIGTERM");
    await child.done;
  });
  return child;
}

async function openInstance(t, data, extraArgs = [], extraEnv = {}) {
  const child = launchNostreka(t, data, extraArgs, extraEnv);
  const [line] = await Promise.race([
    once(child.stdout, "data"),
    child.done.then(() => assert.fail(child.log)),
  ]);
  return { ...JSON.parse(line.toString()), child };
}

test("compares clean release vs local web UI overlay, excludes private files, preserves release, and rejects non-UI edits", e2eOptions, async t => {
  const wt = makeOverlayWorktree(t);

  // Skip only if the unpacked package was built from a different revision than the current checkout.
  try {
    inspectWorktreeChanges(wt, packageRoot);
  } catch (error) {
    if (error.code === "full_build_required") {
      t.skip(`NOSTREKA_AI_PACKAGE inputs differ from current checkout (${error.files.slice(0, 3).join(", ")})`);
      return;
    }
    throw error;
  }

  // Record original release hashes to prove the release package stays untouched.
  const originalWebCssHash = sha256File(join(packageRoot, "web/page/web.css"));
  const originalViewCssHash = sha256File(join(packageRoot, "client/view/view.css"));
  const originalInputsHash = sha256File(join(packageRoot, "inputs.sha256"));

  const webCssMarker = "/* kottos-n06a-web-css-marker */";
  const viewCssMarker = "/* kottos-n06a-view-css-marker */";
  writeFileSync(join(wt, "web/page/web.css"), readFileSync(join(wt, "web/page/web.css"), "utf8") + "\n" + webCssMarker + "\n");
  writeFileSync(join(wt, "client/view/view.css"), readFileSync(join(wt, "client/view/view.css"), "utf8") + "\n.kottos-n06a-marker { content: 'kottos-n06a-view-css-marker'; }\n");

  // Place private files, an escaping symlink, and an in-worktree symlink to .env to confirm exclusion.
  const outsideFile = join(makeTempDir(t, "kottos-n06a-outside-"), "escape.js");
  writeFileSync(outsideFile, "console.log('escaped');\n");
  writeFiles(wt, {
    ".env": "TOP_SECRET=should-never-ship\n",
    "web/page/.env": "WEB_SECRET=should-never-ship\n",
    "web/page/my-secret.js": "console.log('secret');\n",
    "web/page/api-key.js": "export const apiKey = 'should-never-ship';\n",
    "web/page/local.js": "export const localOnly = true;\n",
    "web/page/private-notes.txt": "private text\n",
  });
  symlinkSync(outsideFile, join(wt, "web/page/escape.js"));
  symlinkSync(join(wt, ".env"), join(wt, "web/page/config.js"));

  // 1. Start clean release (A) and overlaid worktree (B) side-by-side.
  const dataClean = makeTempDir(t, "kottos-n06a-clean-");
  const dataOverlay = makeTempDir(t, "kottos-n06a-overlay-");
  const artifactsDir = makeTempDir(t, "kottos-n06a-artifacts-");
  const [clean, overlaid] = await Promise.all([
    openInstance(t, dataClean),
    openInstance(t, dataOverlay, ["--overlay", wt], { KOTTOS_ARTIFACTS: artifactsDir }),
  ]);

  assert.equal(clean.overlay, undefined);
  assert.match(overlaid.overlay?.sha256 ?? "", /^[0-9a-f]{64}$/);
  assert.deepEqual(overlaid.overlay.changed_files, ["client/view/view.css", "web/page/web.css"]);

  // Verify overlay-manifest.json was recorded in KOTTOS_ARTIFACTS with matching hash and unverified_files.
  const artifactManifest = JSON.parse(readFileSync(join(artifactsDir, OVERLAY_MANIFEST_FILE), "utf8"));
  assert.equal(artifactManifest.sha256, overlaid.overlay.sha256);
  assert.ok(overlaid.overlay.unverified_files.includes("overlay/src/zen/tabs/nostreka-tet.css"));
  assert.ok(overlaid.overlay.unverified_files.includes("overlay/src/zen/urlbar/NostrekaTetAvatar.sys.mjs"));
  assert.deepEqual(artifactManifest.unverified_files, overlaid.overlay.unverified_files);

  // 2. Compare served web assets between clean release and overlaid instance.
  const [cleanWebCss, overlaidWebCss, cleanViewCss, overlaidViewCss] = await Promise.all([
    fetch(`${clean.origin}/web.css`).then(r => r.text()),
    fetch(`${overlaid.origin}/web.css`).then(r => r.text()),
    fetch(`${clean.origin}/view.css`).then(r => r.text()),
    fetch(`${overlaid.origin}/view.css`).then(r => r.text()),
  ]);
  assert.equal(cleanWebCss.includes(webCssMarker), false);
  assert.equal(overlaidWebCss.includes(webCssMarker), true);
  assert.equal(cleanViewCss.includes("kottos-n06a-view-css-marker"), false);
  assert.equal(overlaidViewCss.includes("kottos-n06a-view-css-marker"), true);

  // 3. Confirm private files, escaping symlinks, and symlinks to .env inside the worktree are excluded.
  for (const forbidden of ["/.env", "/my-secret.js", "/api-key.js", "/local.js", "/private-notes.txt", "/escape.js", "/config.js"]) {
    const res = await fetch(`${overlaid.origin}${forbidden}`);
    assert.equal(res.status, 404, `expected 404 for ${forbidden}`);
  }
  assert.equal(existsSync(join(overlaid.overlay.bundle, "web/page/.env")), false);
  assert.equal(existsSync(join(overlaid.overlay.bundle, "web/page/my-secret.js")), false);
  assert.equal(existsSync(join(overlaid.overlay.bundle, "web/page/api-key.js")), false);
  assert.equal(existsSync(join(overlaid.overlay.bundle, "web/page/local.js")), false);
  assert.equal(existsSync(join(overlaid.overlay.bundle, "web/page/private-notes.txt")), false);
  assert.equal(existsSync(join(overlaid.overlay.bundle, "web/page/escape.js")), false);
  assert.equal(existsSync(join(overlaid.overlay.bundle, "web/page/config.js")), false);

  // 4. Confirm the original unpacked release package was never modified.
  assert.equal(sha256File(join(packageRoot, "web/page/web.css")), originalWebCssHash);
  assert.equal(sha256File(join(packageRoot, "client/view/view.css")), originalViewCssHash);
  assert.equal(sha256File(join(packageRoot, "inputs.sha256")), originalInputsHash);

  // 5. Standalone overlay CLI builds, rebuilds in place, verifies, and tracks unverified_files like nostreka-tet.css.
  const standaloneOut = join(makeTempDir(t, "kottos-n06a-cli-"), "bundle");
  const buildRes = spawnSync(
    process.execPath,
    [overlayScript, "build", "--source", wt, "--package", packageRoot, "--out", standaloneOut],
    { encoding: "utf8" },
  );
  assert.equal(buildRes.status, 0, buildRes.stderr);
  const built = JSON.parse(buildRes.stdout);
  assert.equal(built.sha256, overlaid.overlay.sha256);
  assert.ok(built.unverified_files.includes("overlay/src/zen/tabs/nostreka-tet.css"));

  // Editing nostreka-tet.css (outside inputs.sha256) updates view.css, changes sha256, and stays listed in unverified_files.
  const tetCssPath = join(wt, "overlay/src/zen/tabs/nostreka-tet.css");
  writeFileSync(tetCssPath, readFileSync(tetCssPath, "utf8") + "\n.kottos-n06a-tet-css { opacity: 0.99; }\n");
  const rebuildRes = spawnSync(
    process.execPath,
    [overlayScript, "build", "--source", wt, "--package", packageRoot, "--out", standaloneOut],
    { encoding: "utf8" },
  );
  assert.equal(rebuildRes.status, 0, rebuildRes.stderr);
  const rebuilt = JSON.parse(rebuildRes.stdout);
  assert.notEqual(rebuilt.sha256, built.sha256);
  assert.ok(rebuilt.unverified_files.includes("overlay/src/zen/tabs/nostreka-tet.css"));
  assert.match(readFileSync(join(standaloneOut, "client/view/view.css"), "utf8"), /kottos-n06a-tet-css/);

  const verifyRes = spawnSync(
    process.execPath,
    [overlayScript, "verify", "--bundle", standaloneOut, "--package", packageRoot],
    { encoding: "utf8" },
  );
  assert.equal(verifyRes.status, 0, verifyRes.stderr);
  assert.equal(JSON.parse(verifyRes.stdout).sha256, rebuilt.sha256);

  // 6. Stop both copies and confirm clean teardown.
  clean.child.kill("SIGTERM");
  overlaid.child.kill("SIGTERM");
  await Promise.all([clean.child.done, overlaid.child.done]);
  await Promise.all([assertNoProcesses(dataClean), assertNoProcesses(dataOverlay)]);

  // 7. Modifying a file outside the web UI layer must fail with full_build_required and leave data clean.
  writeFileSync(join(wt, "tet/main.mjs"), readFileSync(join(wt, "tet/main.mjs"), "utf8") + "\n// non-ui change\n");
  const dataRejected = makeTempDir(t, "kottos-n06a-rejected-");
  const rejected = spawnSync(
    process.execPath,
    [nostrekaScript, "run", "--data", dataRejected, "--package", packageRoot, "--overlay", wt],
    { encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /requires a full build/i);
  assert.match(rejected.stderr, /tet\/main\.mjs/);
  assert.deepEqual(readdirSync(dataRejected), []);
});
