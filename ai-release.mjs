// SPDX-License-Identifier: MPL-2.0
// The signing job receives two finished, tested archives. Only the public key
// and build number go into the application. Neither comes from the download.
import { createHash, createPublicKey, sign, verify } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, writeFileSync, createReadStream, createWriteStream } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const repo = "https://github.com/nostreka/nostreka/releases/download/";
const latestUrl = "https://raw.githubusercontent.com/nostreka/nostreka/browser-updates/updates/ai/latest.json";
const platforms = ["linux-x64", "darwin-arm64"];
const manifest = "nostreka-ai.json";
const tagPattern = /^ai-v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/;
const hex40 = /^[0-9a-f]{40}$/;
const hex64 = /^[0-9a-f]{64}$/;
const semver = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const assetName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const repoName = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const sourceKey = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const archive = platform => "nostreka-ai-" + platform + ".tar.gz";
const read = path => JSON.parse(readFileSync(path, "utf8"));
const isPlainObject = value => Boolean(value) && typeof value === "object" && !Array.isArray(value);

function check(ok) {
  if (!ok) throw new Error("Invalid Nostreka AI release, key, build number or signature.");
}

function parsePublicKey(path) {
  const pem = readFileSync(path, "utf8");
  check(pem.startsWith("-----BEGIN PUBLIC KEY-----"));
  const key = createPublicKey(pem);
  check(key.asymmetricKeyType === "ed25519");
  return key.export({ type: "spki", format: "pem" });
}

function release() {
  const build = Number(process.env.NOSTREKA_AI_BUILD);
  check(Number.isSafeInteger(build) && build > 0);
  return { build, key: parsePublicKey(process.env.NOSTREKA_AI_UPDATE_KEY) };
}

function parseSha256Sums(path, expectedNames) {
  const sums = new Map();
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const match = /^([0-9a-f]{64})  (\S+)$/.exec(line);
    check(Boolean(match) && assetName.test(match[2]) && !sums.has(match[2]));
    sums.set(match[2], match[1]);
  }
  const expected = [...expectedNames].sort();
  const actual = [...sums.keys()].sort();
  check(actual.length === expected.length && actual.every((name, i) => name === expected[i]));
  return Object.fromEntries(actual.map(name => [name, sums.get(name)]));
}

export function pinnedSources(root = fileURLToPath(new URL(".", import.meta.url))) {
  const script = readFileSync(join(root, "build-seszat.sh"), "utf8");
  const readVar = (name, pattern) => {
    const match = new RegExp(`^${name}=(.+)$`, "m").exec(script);
    check(Boolean(match) && pattern.test(match[1]));
    return match[1];
  };
  const seszatVersion = readVar("release", semver);
  const seszatCommit = readVar("release_commit", hex40);
  const tasksVersion = readVar("tasks_release", semver);
  const tasksCommit = readVar("tasks_commit", hex40);
  return {
    seszat: {
      repository: "nostreka/seszat",
      version: seszatVersion,
      commit: seszatCommit,
      sha256: parseSha256Sums(join(root, "seszat/SHA256SUMS"), [
        `seszat-${seszatVersion}-source.tar.gz`,
        `seszat-contracts-${seszatVersion}.tgz`,
        `seszat-sdk-${seszatVersion}.tgz`,
        `seszat-server-${seszatVersion}.tgz`,
      ]),
    },
    tasks: {
      repository: "nostreka/tasks",
      version: tasksVersion,
      commit: tasksCommit,
      sha256: parseSha256Sums(join(root, "tasks/SHA256SUMS"), [
        "ntsk-darwin-arm64.tar.gz",
        "ntsk-linux-x64.tar.gz",
        "tasks-source.tar.gz",
      ]),
    },
  };
}

function validateAssets(assets, sha256) {
  check(isPlainObject(assets));
  const entries = Object.entries(assets);
  check(entries.length >= platforms.length);
  for (const [name, sum] of entries) {
    check(assetName.test(name) && !name.includes("..") && hex64.test(sum));
  }
  for (const platform of platforms) {
    check(assets[archive(platform)] === sha256[platform]);
  }
}

function validateSources(sources) {
  check(isPlainObject(sources));
  for (const [name, entry] of Object.entries(sources)) {
    check(sourceKey.test(name) && isPlainObject(entry));
    check(typeof entry.repository === "string" && repoName.test(entry.repository));
    check(typeof entry.version === "string" && entry.version.length > 0 && entry.version.length <= 128 && !/\s/.test(entry.version));
    check(entry.commit === null || (typeof entry.commit === "string" && hex40.test(entry.commit)));
    check(isPlainObject(entry.sha256));
    const files = Object.entries(entry.sha256);
    check(files.length > 0);
    for (const [file, sum] of files) {
      check(assetName.test(file) && !file.includes("..") && hex64.test(sum));
    }
  }
}

function canonicalSources(sources) {
  return JSON.stringify(
    Object.fromEntries(
      Object.keys(sources).sort().map(name => {
        const entry = sources[name];
        const sha256 = Object.fromEntries(Object.keys(entry.sha256).sort().map(file => [file, entry.sha256[file]]));
        return [name, { repository: entry.repository, version: entry.version, commit: entry.commit, sha256 }];
      }),
    ),
  );
}

function canonicalMap(map) {
  return JSON.stringify(Object.fromEntries(Object.keys(map).sort().map(name => [name, map[name]])));
}

function releaseAssets(commit) {
  return [
    `nostreka-ai-${commit}-source.tar`,
    "nostreka-ai-darwin-arm64.tar.gz",
    "nostreka-ai-linux-amd64.oci.tar.gz",
    "nostreka-ai-linux-x64.tar.gz",
    "system-packages.tsv",
    "system-sources.tar",
  ].sort();
}

// The engine's migration list starts with 1, InitialSchema, and each entry names
// its ID, its name and its loader. The engine records the IDs it applied in
// effect_sql_migrations. The last ID of the bundled list is this build's head.
export function migrationHead(dist) {
  const entry = /\[(\d+),\s*(["'`])\w+\2,[^[\]]*\]/g;
  const list = /\[\s*\[1,\s*(["'`])InitialSchema\1,[^[\]]*\](?:\s*,\s*\[\d+,\s*(["'`])\w+\2,[^[\]]*\])*\s*\]/g;
  const found = new Set();
  for (const name of readdirSync(dist)) {
    if (name.endsWith(".mjs")) {
      for (const match of readFileSync(join(dist, name), "utf8").matchAll(list)) found.add(match[0]);
    }
  }
  check(found.size === 1);
  const ids = [...[...found][0].matchAll(entry)].map(match => Number(match[1]));
  check(ids.every((id, i) => Number.isSafeInteger(id) && (i === 0 || id > ids[i - 1])));
  return ids.at(-1);
}

async function digest(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export function validate({ payload, signature }, tag, key) {
  const message = Buffer.from(payload, "base64");
  const signed = Buffer.from(signature, "base64");
  check(message.toString("base64") === payload && signed.toString("base64") === signature &&
    createPublicKey(key).asymmetricKeyType === "ed25519" && verify(null, message, key, signed));
  const data = JSON.parse(message);
  check(isPlainObject(data) && data.origin === repo && Number.isSafeInteger(data.build) && data.build > 0);
  if (tag === null) {
    check(typeof data.tag === "string" && data.tag.length <= 128 && tagPattern.test(data.tag));
  } else {
    check(data.tag === tag);
  }
  check(isPlainObject(data.sha256));
  for (const platform of platforms) check(hex64.test(data.sha256[platform]));
  if (data.commit !== undefined) {
    check(data.commit === null || (typeof data.commit === "string" && hex40.test(data.commit)));
  }
  if (data.assets !== undefined) validateAssets(data.assets, data.sha256);
  if (data.sources !== undefined) validateSources(data.sources);
  return data;
}

export function provenance(envelope, tag, key) {
  const data = validate(envelope, tag, key);
  const sources = {};
  if (data.sources) {
    for (const [name, entry] of Object.entries(data.sources)) {
      sources[name] = {
        repository: entry.repository,
        version: entry.version,
        commit: entry.commit ?? null,
        sha256: { ...entry.sha256 },
      };
    }
  }
  return {
    origin: data.origin,
    tag: data.tag,
    build: data.build,
    commit: data.commit ?? null,
    sha256: { ...data.sha256 },
    assets: data.assets ? { ...data.assets } : null,
    sources,
  };
}

async function downloadUrl(url, dest) {
  const response = await fetch(url, { signal: AbortSignal.timeout(600000) });
  check(response.ok && response.url.startsWith("https://"));
  await pipeline(response.body, createWriteStream(dest, { flags: "wx", mode: 0o600 }));
}

export async function main(command, arg1, arg2, arg3, arg4) {
  if (command === "stage") {
    // Every package checks its engine's head. Signed releases record it with source provenance.
    const head = migrationHead(join(arg1, "node_modules/@seszat/server/dist"));
    let config = null;
    if (process.env.NOSTREKA_AI_BUILD || process.env.NOSTREKA_AI_UPDATE_KEY) {
      const commit = process.env.NOSTREKA_REVISION;
      check(typeof commit === "string" && hex40.test(commit));
      config = {
        ...release(),
        migrationHead: head,
        commit,
        sources: pinnedSources(),
      };
    }
    writeFileSync(join(arg1, "release.json"), JSON.stringify(config));
    return;
  }
  if (command === "inspect") {
    const manifestPath = arg1;
    check(typeof manifestPath === "string" && manifestPath.length > 0);
    const tag = arg2 ?? null;
    const root = fileURLToPath(new URL(".", import.meta.url));
    let keyPath = process.env.NOSTREKA_AI_UPDATE_KEY;
    if (!keyPath) {
      for (const candidate of [join(root, "updates/nostreka-ai.pub.pem"), join(root, "nostreka-ai.pub.pem")]) {
        try {
          parsePublicKey(candidate);
          keyPath = candidate;
          break;
        } catch {}
      }
    }
    check(Boolean(keyPath));
    const key = parsePublicKey(keyPath);
    console.log(JSON.stringify(provenance(read(manifestPath), tag, key), null, 2));
    return;
  }
  if (command === "fetch") {
    const dir = arg1;
    check(typeof dir === "string" && dir.length > 0);
    const minBuild = arg2 === undefined ? 0 : Number(arg2);
    check(Number.isSafeInteger(minBuild) && minBuild >= 0);
    const root = fileURLToPath(new URL(".", import.meta.url));
    const key = parsePublicKey(join(root, "nostreka-ai.pub.pem"));
    const platform = readFileSync(join(root, "platform"), "utf8");
    check(platforms.includes(platform));
    const file = join(dir, manifest);
    await downloadUrl(latestUrl, file);
    const next = validate(read(file), null, key);
    if (minBuild > 0 && next.build <= minBuild) {
      console.log("up-to-date");
      return;
    }
    const pkg = archive(platform);
    await downloadUrl(repo + next.tag + "/" + pkg, join(dir, pkg));
    check(await digest(join(dir, pkg)) === next.sha256[platform]);
    console.log(next.build);
    return;
  }
  const tag = arg1;
  const dir = arg2;
  const file = join(dir, manifest);
  if (command === "download") {
    const root = fileURLToPath(new URL(".", import.meta.url));
    const current = read(join(root, "release.json"));
    check(current?.key && Number.isSafeInteger(current.build) && current.build > 0);
    const platform = readFileSync(join(root, "platform"), "utf8");
    check(platforms.includes(platform));
    let next;
    if (tag === "--latest") {
      // Optional: the highest build already held and builds never to download again.
      const held = arg3 === undefined ? 0 : Number(arg3);
      const skip = (arg4 ?? "").split(",").filter(Boolean).map(Number);
      check(Number.isSafeInteger(held) && held >= 0 && skip.every(Number.isSafeInteger));
      await downloadUrl(latestUrl, file);
      next = validate(read(file), null, current.key);
      if (next.build <= Math.max(current.build, held) || skip.includes(next.build)) {
        console.log("up-to-date");
        return;
      }
    } else {
      check(typeof tag === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(tag));
      await downloadUrl(repo + tag + "/" + manifest, file);
      next = validate(read(file), tag, current.key);
      check(next.build > current.build);
    }
    const pkg = archive(platform);
    await downloadUrl(repo + next.tag + "/" + pkg, join(dir, pkg));
    check(await digest(join(dir, pkg)) === next.sha256[platform]);
    console.log(next.build);
    return;
  }

  check(typeof tag === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(tag));
  check(command === "sign" || command === "verify");
  const { build, key } = release();
  const commit = process.env.NOSTREKA_AI_COMMIT || process.env.NOSTREKA_REVISION;
  check(typeof commit === "string" && hex40.test(commit));
  const sources = pinnedSources();
  const expectedSources = canonicalSources(sources);
  const sha256 = {};
  for (const platform of platforms) {
    const path = join(dir, archive(platform));
    const extract = name => execFileSync("/usr/bin/tar", ["-xOzf", path, "nostreka-ai/" + name], { encoding: "utf8" });
    const packaged = JSON.parse(extract("release.json"));
    check(packaged.build === build && packaged.key === key && extract("platform") === platform &&
      Number.isSafeInteger(packaged.migrationHead) && packaged.migrationHead > 0 &&
      packaged.commit === commit && isPlainObject(packaged.sources));
    validateSources(packaged.sources);
    check(canonicalSources(packaged.sources) === expectedSources);
    sha256[platform] = await digest(path);
  }
  const assets = {};
  for (const name of releaseAssets(commit)) {
    assets[name] = await digest(join(dir, name));
  }
  for (const platform of platforms) check(assets[archive(platform)] === sha256[platform]);
  const bytes = Buffer.from(JSON.stringify({ origin: repo, tag, build, commit, sha256, assets, sources }));
  const envelope = command === "sign" ? {
    payload: bytes.toString("base64"),
    signature: sign(null, bytes, readFileSync(process.env.NOSTREKA_AI_SIGNING_KEY)).toString("base64"),
  } : read(file);
  const signed = validate(envelope, tag, key);
  check(signed.build === build && signed.commit === commit &&
    platforms.every(p => signed.sha256[p] === sha256[p]) &&
    signed.assets !== undefined && canonicalMap(signed.assets) === canonicalMap(assets) &&
    signed.sources !== undefined && canonicalSources(signed.sources) === expectedSources);
  if (command === "sign") writeFileSync(file, JSON.stringify(envelope) + "\n");
}

const isEntrypoint = (() => {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  main(...process.argv.slice(2)).catch(() => {
    console.error("Could not verify the Nostreka AI release. Check the build, signing keys, tag and archives.");
    process.exitCode = 1;
  });
}
