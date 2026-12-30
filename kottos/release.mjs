// SPDX-License-Identifier: MPL-2.0
// Fetches and verifies a signed Nostreka AI release and its Linux amd64 OCI image
// for local Kottos test environments, reusing the manifest verification in ai-release.mjs.
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { provenance } from "../ai-release.mjs";

const execFileAsync = promisify(execFile);

export const DEFAULT_LATEST_URL =
  "https://raw.githubusercontent.com/nostreka/nostreka/browser-updates/updates/ai/latest.json";
export const OCI_ASSET_NAME = "nostreka-ai-linux-amd64.oci.tar.gz";
export const MANIFEST_FILE_NAME = "nostreka-ai.json";
export const METADATA_FILE_NAME = "verified-release.json";

const APPLICATION = "opt/nostreka-ai/";
const REQUIRED_SOURCES = ["seszat", "tasks"];
const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const DIGEST_SHA256 = /^sha256:([0-9a-f]{64})$/;
const TAG_PATTERN = /^ai-v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/;
const SAFE_TAR_MEMBER = /^(?:\.\/)?(?:oci-layout|index\.json|blobs\/sha256\/[0-9a-f]{64})$/;

const OCI_INDEX_MEDIA_TYPES = new Set([
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
]);
const OCI_MANIFEST_MEDIA_TYPES = new Set([
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
]);

export class ReleaseVerificationError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "ReleaseVerificationError";
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function defaultPublicKeyPath() {
  return fileURLToPath(new URL("../updates/nostreka-ai.pub.pem", import.meta.url));
}

export async function sha256File(filePath, signal) {
  if (signal?.aborted) throw new ReleaseVerificationError("aborted", "Verification aborted.");
  const hash = createHash("sha256");
  const stream = createReadStream(filePath);
  const onAbort = () => stream.destroy(new ReleaseVerificationError("aborted", "Verification aborted."));
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for await (const chunk of stream) hash.update(chunk);
    return hash.digest("hex");
  } catch (err) {
    if (err instanceof ReleaseVerificationError) throw err;
    if (signal?.aborted) throw new ReleaseVerificationError("aborted", "Verification aborted.");
    throw err;
  } finally {
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

function sha256Buffer(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function parseJsonStrict(text, code, label) {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new ReleaseVerificationError(code, `Invalid JSON in ${label}: ${err.message}`);
  }
}

/**
 * Validates a signed Nostreka AI manifest envelope using ai-release.mjs provenance()
 * and enforces the stricter Kottos requirements:
 * - non-null 40-char hex commit
 * - OCI Linux amd64 asset digest present in assets
 * - matching source archive entry for the commit
 * - required pinned sources (seszat, tasks) with non-null 40-char hex commits
 * - optional expectedCommit match
 */
export function verifyReleaseManifest(envelope, { expectedTag = null, expectedCommit = null, publicKeyPem }) {
  if (!isPlainObject(envelope)) {
    throw new ReleaseVerificationError("invalid_manifest", "Manifest envelope must be a JSON object.");
  }
  if (expectedCommit !== null && !HEX40.test(expectedCommit)) {
    throw new ReleaseVerificationError(
      "invalid_expected_commit",
      `Expected commit must be a 40-character lowercase hex SHA, got: ${expectedCommit}`,
    );
  }

  let info;
  try {
    info = provenance(envelope, expectedTag, publicKeyPem);
  } catch (err) {
    throw new ReleaseVerificationError(
      "manifest_signature_invalid",
      `Signed Nostreka AI manifest failed ai-release.mjs verification: ${err.message}`,
    );
  }

  if (typeof info.commit !== "string" || !HEX40.test(info.commit)) {
    throw new ReleaseVerificationError(
      "missing_source_commit",
      `Release ${info.tag} does not declare a 40-character source commit.`,
    );
  }

  if (expectedCommit !== null && info.commit !== expectedCommit) {
    throw new ReleaseVerificationError(
      "commit_mismatch",
      `Manifest commit ${info.commit} does not match expected commit ${expectedCommit}.`,
      { expected: expectedCommit, actual: info.commit },
    );
  }

  if (!isPlainObject(info.assets) || !HEX64.test(info.assets[OCI_ASSET_NAME] ?? "")) {
    throw new ReleaseVerificationError(
      "missing_oci_asset",
      `Release ${info.tag} does not declare a SHA-256 digest for ${OCI_ASSET_NAME}.`,
    );
  }

  const expectedSourceArchive = `nostreka-ai-${info.commit}-source.tar`;
  if (!HEX64.test(info.assets[expectedSourceArchive] ?? "")) {
    throw new ReleaseVerificationError(
      "missing_source_archive_asset",
      `Release ${info.tag} does not declare a SHA-256 digest for ${expectedSourceArchive}.`,
    );
  }

  for (const sourceName of REQUIRED_SOURCES) {
    const entry = info.sources?.[sourceName];
    if (!isPlainObject(entry)) {
      throw new ReleaseVerificationError(
        "missing_source_provenance",
        `Release ${info.tag} is missing required source provenance for "${sourceName}".`,
      );
    }
    if (typeof entry.commit !== "string" || !HEX40.test(entry.commit)) {
      throw new ReleaseVerificationError(
        "missing_source_commit",
        `Release ${info.tag} source "${sourceName}" is missing a 40-character commit SHA.`,
      );
    }
  }

  return info;
}

function normalizeTarMember(name) {
  return name.replace(/^\.\//, "");
}

async function listTarMembers(archivePath, signal) {
  const { stdout } = await execFileAsync("tar", ["-tzf", archivePath], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    signal,
  });
  const members = new Map();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const normalized = normalizeTarMember(line);
    if (members.has(normalized)) {
      throw new ReleaseVerificationError(
        "oci_duplicate_member",
        `OCI archive contains duplicate entry "${normalized}".`,
      );
    }
    members.set(normalized, line);
  }
  return members;
}

async function readTarMember(archivePath, members, normalizedPath, signal) {
  const exactMember = members.get(normalizedPath);
  if (!exactMember) {
    throw new ReleaseVerificationError(
      "oci_missing_member",
      `OCI archive is missing required entry "${normalizedPath}".`,
    );
  }
  if (!SAFE_TAR_MEMBER.test(exactMember)) {
    throw new ReleaseVerificationError(
      "oci_unsafe_member",
      `Refusing to extract unexpected OCI archive member "${exactMember}".`,
    );
  }
  const { stdout } = await execFileAsync("tar", ["-xOzf", archivePath, "--", exactMember], {
    encoding: "buffer",
    maxBuffer: 16 * 1024 * 1024,
    signal,
  });
  return stdout;
}

function verifyBlobDigestAndSize(buffer, descriptor, label) {
  const match = DIGEST_SHA256.exec(descriptor?.digest ?? "");
  if (!match) {
    throw new ReleaseVerificationError("oci_invalid_digest", `Invalid ${label} digest: ${descriptor?.digest}`);
  }
  if (!Number.isSafeInteger(descriptor?.size) || descriptor.size <= 0) {
    throw new ReleaseVerificationError("oci_invalid_size", `Invalid ${label} size: ${descriptor?.size}`);
  }
  if (buffer.length !== descriptor.size) {
    throw new ReleaseVerificationError(
      "oci_blob_size_mismatch",
      `${label} size mismatch: expected ${descriptor.size} bytes, got ${buffer.length}.`,
    );
  }
  const actualHex = sha256Buffer(buffer);
  if (actualHex !== match[1]) {
    throw new ReleaseVerificationError(
      "oci_blob_digest_mismatch",
      `${label} digest mismatch: expected sha256:${match[1]}, got sha256:${actualHex}.`,
      { expected: `sha256:${match[1]}`, actual: `sha256:${actualHex}` },
    );
  }
  return { digest: `sha256:${actualHex}`, hex: actualHex };
}

function checkIndexAnnotations(descriptor, expectedCommit) {
  const annotations = descriptor?.annotations;
  if (!isPlainObject(annotations)) return;
  const refName = annotations["org.opencontainers.image.ref.name"];
  const imageName = annotations["io.containerd.image.name"];
  if (typeof refName === "string" && refName.length > 0) {
    const ok = refName === expectedCommit || refName.endsWith(`nostreka-ai:${expectedCommit}`);
    if (!ok) {
      throw new ReleaseVerificationError(
        "oci_ref_commit_mismatch",
        `OCI index ref annotation "${refName}" does not match commit ${expectedCommit}.`,
        { expected: expectedCommit, actual: refName },
      );
    }
  }
  if (typeof imageName === "string" && imageName.length > 0) {
    if (!imageName.endsWith(`nostreka-ai:${expectedCommit}`)) {
      throw new ReleaseVerificationError(
        "oci_image_name_commit_mismatch",
        `OCI index image name annotation "${imageName}" does not match commit ${expectedCommit}.`,
        { expected: expectedCommit, actual: imageName },
      );
    }
  }
}

/**
 * Verifies an OCI .tar.gz archive on disk against expected archive SHA-256 and commit:
 * - archive SHA-256 matches the signed manifest asset digest
 * - oci-layout version is 1.0.0
 * - index.json resolves to a valid linux/amd64 OCI image manifest
 * - manifest blob & config blob match their declared digests and sizes
 * - all layer blobs exist in the archive
 * - image config reports os=linux, architecture=amd64, and
 *   org.opencontainers.image.revision === expectedCommit
 */
export async function verifyOciArchive(archivePath, { expectedArchiveSha256, expectedCommit, signal } = {}) {
  if (!HEX64.test(expectedArchiveSha256 ?? "")) {
    throw new ReleaseVerificationError(
      "invalid_expected_digest",
      `Expected archive SHA-256 must be 64 hex chars, got: ${expectedArchiveSha256}`,
    );
  }
  if (!HEX40.test(expectedCommit ?? "")) {
    throw new ReleaseVerificationError(
      "invalid_expected_commit",
      `Expected commit must be 40 hex chars, got: ${expectedCommit}`,
    );
  }

  const actualArchiveSha256 = await sha256File(archivePath, signal);
  if (actualArchiveSha256 !== expectedArchiveSha256) {
    throw new ReleaseVerificationError(
      "oci_archive_digest_mismatch",
      `OCI archive SHA-256 mismatch: expected ${expectedArchiveSha256}, got ${actualArchiveSha256}.`,
      { expected: expectedArchiveSha256, actual: actualArchiveSha256 },
    );
  }

  let members;
  try {
    members = await listTarMembers(archivePath, signal);
  } catch (err) {
    if (signal?.aborted) throw new ReleaseVerificationError("aborted", "Verification aborted.");
    throw new ReleaseVerificationError("oci_archive_unreadable", `Could not list OCI archive: ${err.message}`);
  }

  const layoutBuf = await readTarMember(archivePath, members, "oci-layout", signal);
  const layout = parseJsonStrict(layoutBuf.toString("utf8"), "oci_invalid_layout", "oci-layout");
  if (!isPlainObject(layout) || layout.imageLayoutVersion !== "1.0.0") {
    throw new ReleaseVerificationError(
      "oci_invalid_layout",
      `Unsupported OCI layout version: ${layout?.imageLayoutVersion ?? "missing"} (expected 1.0.0).`,
    );
  }

  const indexBuf = await readTarMember(archivePath, members, "index.json", signal);
  const index = parseJsonStrict(indexBuf.toString("utf8"), "oci_invalid_index", "index.json");
  if (!isPlainObject(index) || !Array.isArray(index.manifests) || index.manifests.length === 0) {
    throw new ReleaseVerificationError("oci_invalid_index", "OCI index.json contains no manifests.");
  }

  // Pick a matching linux/amd64 descriptor if platforms are annotated, otherwise the first manifest.
  let manifestDesc =
    index.manifests.find((m) => m?.platform?.os === "linux" && m?.platform?.architecture === "amd64") ??
    index.manifests[0];
  checkIndexAnnotations(manifestDesc, expectedCommit);

  const firstDigestMatch = DIGEST_SHA256.exec(manifestDesc?.digest ?? "");
  if (!firstDigestMatch) {
    throw new ReleaseVerificationError("oci_invalid_digest", `Invalid OCI manifest digest: ${manifestDesc?.digest}`);
  }
  let manifestBuf = await readTarMember(archivePath, members, `blobs/sha256/${firstDigestMatch[1]}`, signal);
  let verifiedManifest = verifyBlobDigestAndSize(manifestBuf, manifestDesc, "OCI manifest");
  let manifestJson = parseJsonStrict(manifestBuf.toString("utf8"), "oci_invalid_manifest", "OCI manifest blob");

  // Support nested OCI image index (e.g., multi-platform buildx export).
  if (
    isPlainObject(manifestJson) &&
    Array.isArray(manifestJson.manifests) &&
    (!manifestJson.mediaType || OCI_INDEX_MEDIA_TYPES.has(manifestJson.mediaType))
  ) {
    const nestedDesc =
      manifestJson.manifests.find((m) => m?.platform?.os === "linux" && m?.platform?.architecture === "amd64") ??
      (manifestJson.manifests.length === 1 ? manifestJson.manifests[0] : null);
    if (!nestedDesc) {
      throw new ReleaseVerificationError(
        "oci_platform_mismatch",
        "OCI image index does not contain a linux/amd64 manifest.",
      );
    }
    checkIndexAnnotations(nestedDesc, expectedCommit);
    const nestedMatch = DIGEST_SHA256.exec(nestedDesc?.digest ?? "");
    if (!nestedMatch) {
      throw new ReleaseVerificationError("oci_invalid_digest", `Invalid nested OCI manifest digest: ${nestedDesc?.digest}`);
    }
    manifestDesc = nestedDesc;
    manifestBuf = await readTarMember(archivePath, members, `blobs/sha256/${nestedMatch[1]}`, signal);
    verifiedManifest = verifyBlobDigestAndSize(manifestBuf, manifestDesc, "OCI image manifest");
    manifestJson = parseJsonStrict(manifestBuf.toString("utf8"), "oci_invalid_manifest", "OCI image manifest blob");
  }

  if (
    !isPlainObject(manifestJson) ||
    (manifestJson.mediaType && !OCI_MANIFEST_MEDIA_TYPES.has(manifestJson.mediaType)) ||
    !isPlainObject(manifestJson.config) ||
    !Array.isArray(manifestJson.layers) ||
    manifestJson.layers.length === 0
  ) {
    throw new ReleaseVerificationError("oci_invalid_manifest", "OCI manifest blob is missing config or layers.");
  }

  const configDigestMatch = DIGEST_SHA256.exec(manifestJson.config.digest ?? "");
  if (!configDigestMatch) {
    throw new ReleaseVerificationError(
      "oci_invalid_digest",
      `Invalid OCI config digest: ${manifestJson.config.digest}`,
    );
  }
  const configBuf = await readTarMember(archivePath, members, `blobs/sha256/${configDigestMatch[1]}`, signal);
  const verifiedConfig = verifyBlobDigestAndSize(configBuf, manifestJson.config, "OCI config");
  const configJson = parseJsonStrict(configBuf.toString("utf8"), "oci_invalid_config", "OCI config blob");

  if (configJson.os !== "linux" || configJson.architecture !== "amd64") {
    throw new ReleaseVerificationError(
      "oci_platform_mismatch",
      `OCI image platform mismatch: expected linux/amd64, got ${configJson.os ?? "unknown"}/${configJson.architecture ?? "unknown"}.`,
      { expected: "linux/amd64", actual: `${configJson.os ?? "unknown"}/${configJson.architecture ?? "unknown"}` },
    );
  }

  const imageRevision = configJson?.config?.Labels?.["org.opencontainers.image.revision"] ?? null;
  if (typeof imageRevision !== "string" || !HEX40.test(imageRevision)) {
    throw new ReleaseVerificationError(
      "oci_missing_revision_label",
      "OCI image config is missing a valid org.opencontainers.image.revision label.",
    );
  }
  if (imageRevision !== expectedCommit) {
    throw new ReleaseVerificationError(
      "oci_commit_mismatch",
      `OCI image revision ${imageRevision} does not match manifest commit ${expectedCommit}.`,
      { expected: expectedCommit, actual: imageRevision },
    );
  }

  const layers = [];
  for (const layer of manifestJson.layers) {
    const layerMatch = DIGEST_SHA256.exec(layer?.digest ?? "");
    if (!layerMatch || !Number.isSafeInteger(layer?.size) || layer.size <= 0) {
      throw new ReleaseVerificationError("oci_invalid_layer", `Invalid OCI layer descriptor: ${JSON.stringify(layer)}`);
    }
    const blobPath = `blobs/sha256/${layerMatch[1]}`;
    if (!members.has(blobPath)) {
      throw new ReleaseVerificationError("oci_missing_layer", `OCI archive is missing layer blob "${blobPath}".`);
    }
    layers.push(`sha256:${layerMatch[1]}`);
  }

  return {
    asset: OCI_ASSET_NAME,
    archive_sha256: actualArchiveSha256,
    archive_digest: `sha256:${actualArchiveSha256}`,
    manifest_digest: verifiedManifest.digest,
    config_digest: verifiedConfig.digest,
    image_revision: imageRevision,
    layers,
  };
}

async function downloadToFile(
  url,
  destPath,
  { fetchImpl = globalThis.fetch, allowInsecureHttp = false, timeoutMs = 600_000, signal } = {},
) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const effectiveSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  let response;
  try {
    response = await fetchImpl(url, { signal: effectiveSignal });
  } catch (err) {
    if (signal?.aborted) throw new ReleaseVerificationError("aborted", "Download aborted.");
    throw new ReleaseVerificationError("download_failed", `Failed to fetch ${url}: ${err.message}`);
  }
  const finalUrl = response.url || url;
  if (!response.ok) {
    throw new ReleaseVerificationError(
      "download_failed",
      `HTTP ${response.status} while downloading ${url}.`,
    );
  }
  if (!allowInsecureHttp && !finalUrl.startsWith("https://")) {
    throw new ReleaseVerificationError(
      "insecure_download_url",
      `Refusing non-HTTPS download URL: ${finalUrl}`,
    );
  }
  if (!response.body) {
    throw new ReleaseVerificationError("download_failed", `Empty response body for ${url}.`);
  }
  try {
    await pipeline(response.body, createWriteStream(destPath, { flags: "wx", mode: 0o600 }), {
      signal: effectiveSignal,
    });
  } catch (err) {
    if (signal?.aborted) throw new ReleaseVerificationError("aborted", "Download aborted.");
    throw new ReleaseVerificationError("download_failed", `Failed to write ${destPath}: ${err.message}`);
  }
}

/**
 * Verifies an already-present manifest file and OCI archive file without network access.
 */
export async function verifyLocalRelease({
  manifestPath,
  ociPath,
  expectedTag = null,
  expectedCommit = null,
  keyPath = defaultPublicKeyPath(),
  signal,
}) {
  const publicKeyPem = readFileSync(keyPath, "utf8");
  const envelope = parseJsonStrict(readFileSync(manifestPath, "utf8"), "invalid_manifest", manifestPath);
  const info = verifyReleaseManifest(envelope, { expectedTag, expectedCommit, publicKeyPem });
  const oci = await verifyOciArchive(ociPath, {
    expectedArchiveSha256: info.assets[OCI_ASSET_NAME],
    expectedCommit: info.commit,
    signal,
  });
  return {
    ok: true,
    tag: info.tag,
    build: info.build,
    commit: info.commit,
    origin: info.origin,
    platform: "linux/amd64",
    oci,
    sources: info.sources,
    files: {
      manifest: resolve(manifestPath),
      oci_archive: resolve(ociPath),
    },
  };
}

/**
 * Fetches (or reuses cached verified archive), verifies, and atomically stages
 * a Nostreka AI release into outDir. Cleans up all staging artifacts on error or abort.
 */
export async function prepareRelease({
  outDir,
  tag = null,
  expectedCommit = null,
  keyPath = defaultPublicKeyPath(),
  latestUrl = DEFAULT_LATEST_URL,
  releaseOrigin = null,
  fetchImpl = globalThis.fetch,
  allowInsecureHttp = false,
  signal,
}) {
  if (!outDir || typeof outDir !== "string") {
    throw new ReleaseVerificationError("invalid_arguments", "Output directory (--out) is required.");
  }
  if (tag !== null && !TAG_PATTERN.test(tag)) {
    throw new ReleaseVerificationError("invalid_tag", `Invalid Nostreka AI release tag: ${tag}`);
  }

  const publicKeyPem = readFileSync(keyPath, "utf8");
  const resolvedOut = resolve(outDir);
  mkdirSync(resolvedOut, { recursive: true });
  const stagingDir = mkdtempSync(join(resolvedOut, ".kottos-staging-"));

  try {
    const manifestUrl =
      tag === null
        ? latestUrl
        : `${(releaseOrigin ?? "https://github.com/nostreka/nostreka/releases/download/").replace(/\/?$/, "/")}${tag}/${MANIFEST_FILE_NAME}`;
    const stagedManifestPath = join(stagingDir, MANIFEST_FILE_NAME);
    await downloadToFile(manifestUrl, stagedManifestPath, { fetchImpl, allowInsecureHttp, signal });

    const envelope = parseJsonStrict(
      readFileSync(stagedManifestPath, "utf8"),
      "invalid_manifest",
      stagedManifestPath,
    );
    const info = verifyReleaseManifest(envelope, {
      expectedTag: tag,
      expectedCommit,
      publicKeyPem,
    });

    const finalManifestPath = join(resolvedOut, MANIFEST_FILE_NAME);
    const finalOciPath = join(resolvedOut, OCI_ASSET_NAME);
    const finalMetaPath = join(resolvedOut, METADATA_FILE_NAME);

    // Reuse an already-downloaded OCI archive in outDir if its SHA-256 already matches.
    let reusedArchive = false;
    let ociPathToVerify = join(stagingDir, OCI_ASSET_NAME);
    if (existsSync(finalOciPath)) {
      const existingSha = await sha256File(finalOciPath, signal);
      if (existingSha === info.assets[OCI_ASSET_NAME]) {
        reusedArchive = true;
        ociPathToVerify = finalOciPath;
      }
    }

    if (!reusedArchive) {
      const ociUrl = `${(releaseOrigin ?? info.origin).replace(/\/?$/, "/")}${info.tag}/${OCI_ASSET_NAME}`;
      await downloadToFile(ociUrl, ociPathToVerify, { fetchImpl, allowInsecureHttp, signal });
    }

    const oci = await verifyOciArchive(ociPathToVerify, {
      expectedArchiveSha256: info.assets[OCI_ASSET_NAME],
      expectedCommit: info.commit,
      signal,
    });

    const result = {
      ok: true,
      tag: info.tag,
      build: info.build,
      commit: info.commit,
      origin: info.origin,
      platform: "linux/amd64",
      reused_archive: reusedArchive,
      oci,
      sources: info.sources,
      files: {
        manifest: finalManifestPath,
        oci_archive: finalOciPath,
        metadata: finalMetaPath,
      },
    };

    const stagedMetaPath = join(stagingDir, METADATA_FILE_NAME);
    writeFileSync(stagedMetaPath, JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });

    if (!reusedArchive) {
      renameSync(ociPathToVerify, finalOciPath);
    }
    renameSync(stagedManifestPath, finalManifestPath);
    renameSync(stagedMetaPath, finalMetaPath);

    return result;
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

/**
 * Unpacks the application of a prepared release from its verified OCI image into
 * <releaseDir>/nostreka-ai, replacing an application from another release.
 */
export async function unpackRelease({ releaseDir, keyPath = defaultPublicKeyPath(), signal }) {
  const dir = resolve(releaseDir);
  const archive = join(dir, OCI_ASSET_NAME);
  const stagingDir = mkdtempSync(join(dir, ".kottos-staging-"));
  try {
    const release = await verifyLocalRelease({ manifestPath: join(dir, MANIFEST_FILE_NAME), ociPath: archive, keyPath, signal });
    const image = join(stagingDir, "image");
    const root = join(stagingDir, "root");
    mkdirSync(image);
    mkdirSync(root);
    const tar = args => execFileAsync("tar", args, { signal, maxBuffer: 64 * 1024 * 1024 });
    await tar(["-xzf", archive, "-C", image]);
    for (const digest of release.oci.layers) {
      const hex = digest.slice("sha256:".length);
      const layer = join(image, "blobs", "sha256", hex);
      if (await sha256File(layer, signal) !== hex) {
        throw new ReleaseVerificationError("oci_blob_digest_mismatch", `OCI layer does not match its digest ${digest}.`);
      }
      const members = (await tar(["-tf", layer])).stdout.split("\n").filter(name => name.startsWith(APPLICATION));
      if (!members.length) continue;
      // Deletions in a later layer would need the whole image to be applied.
      if (members.some(name => name.split("/").some(part => part.startsWith(".wh.")))) {
        throw new ReleaseVerificationError("oci_unsupported_layer", "A later image layer removes application files.");
      }
      await tar(["-xf", layer, "--no-same-owner", "-C", root, APPLICATION]);
    }
    const unpacked = join(root, APPLICATION);
    if (!existsSync(join(unpacked, "nostreka-ai"))) {
      throw new ReleaseVerificationError("oci_missing_application", `The image does not contain ${APPLICATION}.`);
    }
    const application = join(dir, "nostreka-ai");
    if (existsSync(application)) renameSync(application, join(stagingDir, "previous"));
    renameSync(unpacked, application);
    return { ok: true, tag: release.tag, build: release.build, commit: release.commit, manifest_digest: release.oci.manifest_digest, application };
  } catch (err) {
    if (signal?.aborted) throw new ReleaseVerificationError("aborted", "Unpacking aborted.");
    throw err;
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

const COMMAND_OPTIONS = {
  prepare: {
    flags: new Set(["latest"]),
    values: new Set(["out", "tag", "expected-commit", "key", "latest-url", "release-origin"]),
  },
  verify: {
    flags: new Set(),
    values: new Set(["manifest", "oci", "tag", "expected-commit", "key"]),
  },
  unpack: {
    flags: new Set(),
    values: new Set(["release", "key"]),
  },
};

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h") {
    return { command, opts: { help: true } };
  }
  const spec = COMMAND_OPTIONS[command];
  if (!spec) {
    throw new ReleaseVerificationError("invalid_arguments", `Unknown command: ${command}`);
  }
  const opts = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg.startsWith("--")) {
      const key = arg.slice(2);
      if (spec.flags.has(key)) {
        opts[key] = true;
      } else if (spec.values.has(key)) {
        const value = rest[i + 1];
        if (value === undefined || value.startsWith("--")) {
          throw new ReleaseVerificationError("invalid_arguments", `Missing value for ${arg}.`);
        }
        opts[key] = value;
        i += 1;
      } else {
        throw new ReleaseVerificationError("invalid_arguments", `Unknown option for ${command}: ${arg}`);
      }
    } else {
      throw new ReleaseVerificationError("invalid_arguments", `Unexpected argument: ${arg}`);
    }
  }
  return { command, opts };
}

function usage() {
  return [
    "Usage:",
    "  node kottos/release.mjs prepare --out <dir> [--latest | --tag <ai-v...>] [--expected-commit <sha40>] [--key <pem>] [--latest-url <url>]",
    "  node kottos/release.mjs verify --manifest <path> --oci <path> [--tag <ai-v...>] [--expected-commit <sha40>] [--key <pem>]",
    "  node kottos/release.mjs unpack --release <dir> [--key <pem>]",
  ].join("\n");
}

export async function runCli(argv = process.argv.slice(2)) {
  const { command, opts } = parseArgs(argv);
  if (!command || command === "--help" || command === "-h" || opts.help) {
    console.log(usage());
    return 0;
  }

  const controller = new AbortController();
  const onSignal = (sig) => {
    controller.abort(new ReleaseVerificationError("aborted", `Interrupted by ${sig}.`));
  };
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(sig, onSignal);
  }

  try {
    if (command === "prepare") {
      if (opts.tag && opts.latest) {
        throw new ReleaseVerificationError("invalid_arguments", "Use either --latest or --tag, not both.");
      }
      const result = await prepareRelease({
        outDir: opts.out,
        tag: opts.tag ?? null,
        expectedCommit: opts["expected-commit"] ?? null,
        keyPath: opts.key ?? defaultPublicKeyPath(),
        latestUrl: opts["latest-url"] ?? DEFAULT_LATEST_URL,
        releaseOrigin: opts["release-origin"] ?? null,
        signal: controller.signal,
      });
      console.log(JSON.stringify(result, null, 2));
      return 0;
    }

    if (command === "verify") {
      if (!opts.manifest || !opts.oci) {
        throw new ReleaseVerificationError("invalid_arguments", "verify requires --manifest <path> and --oci <path>.");
      }
      const result = await verifyLocalRelease({
        manifestPath: opts.manifest,
        ociPath: opts.oci,
        expectedTag: opts.tag ?? null,
        expectedCommit: opts["expected-commit"] ?? null,
        keyPath: opts.key ?? defaultPublicKeyPath(),
        signal: controller.signal,
      });
      console.log(JSON.stringify(result, null, 2));
      return 0;
    }

    if (command === "unpack") {
      if (!opts.release) {
        throw new ReleaseVerificationError("invalid_arguments", "unpack requires --release <dir>.");
      }
      const result = await unpackRelease({
        releaseDir: opts.release,
        keyPath: opts.key ?? defaultPublicKeyPath(),
        signal: controller.signal,
      });
      console.log(JSON.stringify(result, null, 2));
      return 0;
    }

    throw new ReleaseVerificationError("invalid_arguments", `Unknown command: ${command}`);
  } finally {
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      process.off(sig, onSignal);
    }
  }
}

const isEntrypoint = (() => {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  runCli().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      const code = err instanceof ReleaseVerificationError ? err.code : "unexpected_error";
      console.error(JSON.stringify({ ok: false, error: { code, message: err.message } }, null, 2));
      process.exitCode = 1;
    },
  );
}
