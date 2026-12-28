// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { readManagedTree } from "../tet/managed-reader.mjs";

const active = {
  "rules/shared-guide.md": `---
name: shared-guide
description: "Shared household and workspace conventions."
tet: always
work: skill
---

Follow the shared workspace conventions and ask before making irreversible changes.
`,
  "rules/shared-machine.md": `---
name: shared-machine
for: work
---

Do not stop or reconfigure processes started by other sessions on a shared machine.
`,
  "skills/example-tool/SKILL.md": `---
name: example-tool
description: "Use the configured example tool on approved work environments."
for: work
hosts:
  - 11111111-1111-4111-8111-111111111111
---

Run \`example-tool status\` to verify availability before making changes.
`,
  "skills/example-tool/references/checklist.md": `Check status first, then apply changes.
`,
};
const digest = "sha256:5246968176bda727105a59d8243687be2cfca93cf311e3a9a88ba02731b671bd";

async function sandbox(t) {
  const dir = await fs.mkdtemp("/tmp/managed-reader-");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function generation(root, files = {}) {
  for (const dir of ["rules", "skills"]) await fs.mkdir(join(root, dir), { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    await fs.mkdir(dirname(join(root, path)), { recursive: true });
    await fs.writeFile(join(root, path), content);
  }
  return root;
}

test("canonical managed content and withdrawal match the producer", async t => {
  const root = await generation(await sandbox(t));
  assert.deepEqual(await readManagedTree(root), {
    digest: "sha256:eef184ac387a0fc19fb8070d5a815bd724457d6b7b5bd280fed20d1a04930e91",
    entries: [],
  });
  await generation(root, active);
  const result = await readManagedTree(root);
  assert.equal(result.digest, digest);
  assert.equal(result.entries.length, 3);
  assert.ok(result.entries.every(e => e.source === "managed" && e.sourceId === "managed"));
  assert.equal(result.entries[2].files["references/checklist.md"], active["skills/example-tool/references/checklist.md"]);
  await fs.writeFile(join(root, "rules/.gitkeep"), "");
  assert.equal((await readManagedTree(root)).digest, digest);
});

test("only two genuinely empty directories withdraw the generation", async t => {
  const root = await sandbox(t);
  await assert.rejects(readManagedTree("relative"), { code: "invalid_root" });
  await assert.rejects(readManagedTree(join(root, "absent")), { code: "missing_root" });
  await fs.mkdir(join(root, "rules"));
  await assert.rejects(readManagedTree(root), { code: "incomplete_tree" });
  await generation(root, { "skills/.DS_Store": "" });
  await assert.rejects(readManagedTree(root), { code: "invalid_entry" });
  await fs.mkdir(join(root, "extra"));
  await assert.rejects(readManagedTree(root), { code: "invalid_root" });
});

test("reject a directory owned by a different account", async t => {
  const root = await generation(await sandbox(t));
  const lstat = fs.lstat;
  t.mock.method(fs, "lstat", async path => {
    const stat = await lstat(path);
    if (path === root) stat.uid = process.geteuid() + 1;
    return stat;
  });
  await assert.rejects(readManagedTree(root), { code: "unsafe_owner" });
});

test("reject writable ancestors and selector parents, even outside the resolved path", async t => {
  const dir = await sandbox(t);
  const root = await generation(join(dir, "versions/one"));
  const selector = join(dir, "links/managed");
  await fs.mkdir(dirname(selector));
  await fs.symlink(root, selector);
  for (const path of [dirname(root), dirname(selector), join(root, "rules")]) {
    await fs.chmod(path, 0o777);
    await assert.rejects(readManagedTree(selector), { code: "unsafe_permissions" });
    await fs.chmod(path, 0o700);
  }
});

test("reject payload links, FIFOs, executables and writable files", async t => {
  const root = await generation(await sandbox(t));
  const file = join(root, "rules/example.md");
  await fs.symlink("../skills", file);
  await assert.rejects(readManagedTree(root), { code: "unsafe_file_type" });
  await fs.unlink(file);
  execFileSync("mkfifo", [file]);
  await assert.rejects(readManagedTree(root), { code: "unsafe_file_type" });
  await fs.unlink(file);
  await fs.writeFile(file, "body");
  await fs.chmod(file, 0o755);
  await assert.rejects(readManagedTree(root), { code: "unsafe_file_type" });
  await fs.chmod(file, 0o666);
  await assert.rejects(readManagedTree(root), { code: "unsafe_permissions" });
});

test("reject invalid managed rows with a digest and value-free error", async t => {
  const root = await generation(await sandbox(t), { "rules/a.md": "first" });
  for (const [body, code] of [
    ["---\nname: a\n---\nsecond", "duplicate_key"],
    ["---\nfor: work\nhosts: [alias]\n---\nsecond", "invalid_entry"],
    ["---\ntet: skill\nwork: always\nhosts: [11111111-1111-4111-8111-111111111111]\n---\nsecond", "invalid_entry"],
    [Buffer.from([0xff]), "invalid_entry"],
  ]) {
    await fs.writeFile(join(root, "rules/b.md"), body);
    await assert.rejects(readManagedTree(root), { code, message: code, digest: /^sha256:[a-f0-9]{64}$/ });
  }
});

test("check individual and total bytes and file count before reading any body", async t => {
  const root = await generation(await sandbox(t));
  const open = fs.open;
  let reads = 0;
  t.mock.method(fs, "open", (path, flags) => {
    if (path.endsWith(".md")) reads++;
    return open(path, flags);
  });
  for (const [count, size] of [[1, 65537], [33, 65536], [513, 1]]) {
    for (let i = 0; i < count; i++) await fs.writeFile(join(root, "rules/" + i + ".md"), Buffer.alloc(size));
    await assert.rejects(readManagedTree(root), { code: "limit_exceeded" });
  }
  assert.equal(reads, 0);
});

for (const [swaps, remove] of [[1, false], [1, true], [2, true]]) {
  test(`two-hop selector retries once (swaps=${swaps}, remove=${remove})`, async t => {
    const dir = await sandbox(t);
    const root = join(dir, "managed");
    const selector = join(dir, "active");
    await fs.symlink(join(selector, "payload/managed"), root);
    await fs.symlink("revisions/0", selector);
    for (let i = 0; i <= swaps; i++) {
      await generation(join(dir, "revisions", String(i), "payload/managed"), { "rules/a.md": String(i) });
    }
    const open = fs.open;
    let attempts = 0;
    t.mock.method(fs, "open", async (path, flags) => {
      if (path.endsWith("a.md") && attempts++ < swaps) {
        await fs.symlink("revisions/" + attempts, join(dir, "next"));
        await fs.rename(join(dir, "next"), selector);
        if (remove) await fs.rm(join(dir, "revisions", String(attempts - 1)), { recursive: true });
      }
      return open(path, flags);
    });
    if (swaps === 1) assert.equal((await readManagedTree(root)).entries[0].instructions, "1");
    else await assert.rejects(readManagedTree(root), { code: "concurrent_swap" });
    assert.equal(attempts, 2);
  });
}
