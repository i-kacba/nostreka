<!-- SPDX-License-Identifier: MPL-2.0 -->
# Nostreka Kottos — Test Release Helpers

Local helpers for preparing and verifying official Nostreka AI releases for Kottos test environments. Everything here runs locally with Node.js and `tar`, without private Nostreka infrastructure.

## Fetching and verifying a Nostreka AI release (`kottos/release.mjs`)

`kottos/release.mjs` reuses the Ed25519 manifest verification from [`ai-release.mjs`](../ai-release.mjs) and verifies the Linux `amd64` OCI image archive before staging it for local test runs.

### Commands

Prepare (fetch, verify, and atomically stage) the latest published release:

```sh
node kottos/release.mjs prepare --out /path/to/release-dir --latest
```

Prepare a specific release tag and assert an exact source commit:

```sh
node kottos/release.mjs prepare \
  --out /path/to/release-dir \
  --tag ai-v0.1.0-alpha.151 \
  --expected-commit <40-char-sha>
```

Verify an already-downloaded manifest and OCI archive offline:

```sh
node kottos/release.mjs verify \
  --manifest /path/to/nostreka-ai.json \
  --oci /path/to/nostreka-ai-linux-amd64.oci.tar.gz \
  [--tag ai-v0.1.0-alpha.151] \
  [--expected-commit <40-char-sha>]
```

By default, verification uses [`updates/nostreka-ai.pub.pem`](../updates/nostreka-ai.pub.pem). Pass `--key <pem>` to override it in isolated tests.

### What is verified

A release is accepted only when every check passes:

1. **Signed manifest (`ai-release.mjs`)** — valid Ed25519 signature, origin, tag, build number, and asset/source schema.
2. **Source identifiers** — non-null 40-character `commit` for `nostreka/nostreka`, matching `nostreka-ai-<commit>-source.tar` entry in `assets`, and pinned `seszat` and `tasks` entries in `sources` with 40-character commits and checksums.
3. **OCI archive digest** — SHA-256 of `nostreka-ai-linux-amd64.oci.tar.gz` matches `assets["nostreka-ai-linux-amd64.oci.tar.gz"]` from the signed manifest.
4. **OCI Linux `amd64` layout and commit binding** — `oci-layout` (`1.0.0`), `index.json`, manifest and config blob digests/sizes, presence of all declared layer blobs, `os=linux` + `architecture=amd64`, and `org.opencontainers.image.revision` (plus any index ref/image name annotations) matching the manifest commit.

### Output and cleanup

On success, `prepare` atomically commits `nostreka-ai.json`, `nostreka-ai-linux-amd64.oci.tar.gz`, and `verified-release.json` into `--out` and prints the verified JSON summary to stdout, including exact digests:

- `oci.archive_sha256` / `oci.archive_digest`
- `oci.manifest_digest`
- `oci.config_digest`
- `oci.image_revision`
- `sources.seszat` and `sources.tasks`

On any verification failure or signal (`SIGINT`, `SIGTERM`, `SIGHUP`), staging files under `.kottos-staging-*` are removed and `--out` is left unchanged. Re-running `prepare` against an `--out` directory that already contains the matching verified OCI archive skips re-downloading it while still running full verification.
