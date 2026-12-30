// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAgentFilesBackend, handleAgentFilesHttp } from "../build/seszat/shared/agent-files.mjs";
import { encryptedChannel } from "../build/seszat/shared/channel.mjs";
import { linkKeys, linkRoute } from "../build/seszat/shared/link-keys.mjs";
import { serveStorage, storageClient } from "../build/seszat/shared/storage-protocol.mjs";
import { runFilesCli } from "../build/seszat/storage/files-cli.mjs";
import { createStorageStore } from "../build/seszat/storage/store.mjs";

const HOUR = 3_600_000, GIB = 1024 ** 3;
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const digest = value => createHash("sha256").update(value).digest("base64url");
const place = { id: "link", folderName: "link", storageRootId: "link" };
const refused = status => error => error.status === status;

function setup(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-links-"));
  const root = join(dir, "root"), clock = { now: Date.now() };
  fs.mkdirSync(join(root, "Space", "inbox"), { recursive: true });
  fs.writeFileSync(join(root, "Space", "photo.jpg"), randomBytes(200_000));
  fs.writeFileSync(join(root, "Space", "secret.txt"), "secret");
  fs.writeFileSync(join(root, "Space", "inbox", "cv.pdf"), "first");
  const store = createStorageStore({ home: join(dir, "home"), hostId: "storage", now: () => clock.now,
    storageRoots: [{ id: "files", path: root }] });
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true }); });
  const space = { id: "space", name: "Space", folderName: "Space", storageHostId: "storage", storageRootId: "files" };
  store.registerSpace(space);
  const { links } = store.spaceFiles;
  links.connected("https://connect.example");
  return { store, space, links, clock, dir: join(root, "Space") };
}

// Both ends derive the channel from the address alone, as the page and the operator do.
async function visit(t, links, { id, url }) {
  const keys = await linkKeys(new URL(url).hash.slice(1));
  assert.equal(keys.id, id);
  const host = {}, device = {};
  const start = (link, peer, side) => new Promise(resolve => {
    Object.assign(link, { id: 1, nonce: randomBytes(32).toString("base64url"), alive: () => !link.closed, useRelay() {},
      signal: message => queueMicrotask(() => peer.signaled(message)), forward: packet => peer.receive(packet),
      stop(code) { if (!link.closed) { link.closed = true; link.finish(code); } } });
    t.after(() => link.stop());
    link.channel = encryptedChannel(linkRoute(keys, side), link, { Peer: null, onopen: resolve });
  });
  const both = Promise.all([start(host, device, "host"), start(device, host, "device")]);
  host.connected(device.nonce);
  device.connected(host.nonce);
  await both;
  host.relayed(true);
  device.relayed(true);
  const { actions, files } = links.guest(id);
  serveStorage(host.channel, files, { hostId: "link", actions, current: () => !!links.find(id) });
  return storageClient(device.channel);
}
const bytesOf = async ({ stream }) => Buffer.from(await new Response(stream).arrayBuffer());

// A guest used to need a whole conversation. A link must not open anything beside its one file.
test("a download link gives exactly one file", async t => {
  const { links, space, dir } = setup(t);
  const link = await links.create(space, { path: "photo.jpg" });
  const guest = await visit(t, links, link);
  const { name, size, expires, ...rest } = await guest.stat(place, "secret.txt");
  assert.deepEqual([name, size, expires, Object.keys(rest).sort()], ["photo.jpg", 200_000, link.expires, ["kind", "mime", "revisionId"]]);
  for (const path of ["secret.txt", "../secret.txt", ""]) {
    const opened = await guest.readStream({ ...space }, path, {});
    assert.equal(opened.path, "photo.jpg");
    assert.deepEqual(await bytesOf(opened), fs.readFileSync(join(dir, "photo.jpg")));
  }
  for (const [action, params] of [["list", { path: "" }], ["hello", {}], ["hostLoad", {}], ["links", {}], ["createLink", { path: "secret.txt" }],
    ["write", { path: "photo.jpg", text: "x" }], ["uploadStart", { path: "x", size: 1 }], ["remove", { path: "photo.jpg" }]]) {
    await assert.rejects(guest.call(action, { space: action === "hello" || action === "hostLoad" ? undefined : space, ...params }), refused(403), action);
  }
  assert.equal(links.list(space).links[0].files, 3);
});

// The folder belongs to somebody else: a guest must neither see it nor replace a file in it.
test("an upload link adds files without showing or replacing any", async t => {
  const { links, space, dir, store } = setup(t);
  // Search on the Tet home learns about a new file only from this.
  let heard = 0;
  store.subscribe(() => heard++);
  const link = await links.create(space, { path: "inbox", receive: true });
  const guest = await visit(t, links, link);
  assert.deepEqual(await guest.stat(place, "cv.pdf"), { kind: "directory", expires: link.expires, fileBytes: 2 * GIB, left: 10 * GIB });
  const body = randomBytes(300_000);
  const send = async (path, bytes = body) => {
    const { uploadId, ...started } = await guest.uploadStart(place, { path, size: bytes.length });
    assert.deepEqual(started, { offset: 0, expectedSize: bytes.length, status: "open" });
    await guest.uploadChunk(place, uploadId, 0, bytes);
    return () => guest.uploadCommit(place, uploadId, sha256(bytes));
  };
  // Both start while the name is free, so the second finds it taken only at the end.
  const finish = [await send("new.bin"), await send("new.bin")];
  assert.deepEqual([(await finish[0]()).name, (await finish[1]()).name], ["new.bin", "new-2.bin"]);
  assert.equal(heard, 2);
  assert.equal((await finish[1]()).name, "new-2.bin");
  assert.equal(heard, 2);
  assert.equal((await (await send("CV.pdf"))()).name, "CV-2.pdf");
  assert.equal((await (await send("../../secret.txt"))()).name, "secret.txt");
  assert.equal(fs.readFileSync(join(dir, "inbox", "cv.pdf"), "utf8"), "first");
  assert.equal(fs.readFileSync(join(dir, "secret.txt"), "utf8"), "secret");
  assert.deepEqual(fs.readdirSync(join(dir, "inbox")).sort(), ["CV-2.pdf", "cv.pdf", "new-2.bin", "new.bin", "secret.txt"]);
  for (const name of ["new.bin", "new-2.bin"]) assert.deepEqual(fs.readFileSync(join(dir, "inbox", name)), body);
  for (const [action, params] of [["read", { path: "cv.pdf", stream: true }], ["list", { path: "inbox" }], ["mkdir", { path: "x" }],
    ["write", { path: "inbox/cv.pdf", text: "x" }]]) await assert.rejects(guest.call(action, { space, ...params }), refused(403), action);
  const [{ files, bytes }] = links.list(space).links;
  assert.deepEqual([files, bytes], [4, 4 * body.length]);
});

// One guest must not fill the disk or touch another link's upload.
test("uploads stay within the limits of their own link", async t => {
  const { links, space, store } = setup(t);
  const [mine, other] = [await links.create(space, { path: "inbox", receive: true }), await links.create(space, { path: "", receive: true })];
  const guest = links.guest(mine.id).files;
  assert.throws(() => guest.startUpload(null, { path: "big", size: 2 * GIB + 1 }), refused(413));
  assert.throws(() => guest.startUpload(null, { path: "big" }), refused(400));
  const { uploadId } = guest.startUpload(null, { path: "a", size: 4 });
  const stranger = links.guest(other.id).files;
  assert.throws(() => stranger.uploadStatus(null, uploadId), refused(404));
  await assert.rejects(stranger.abortUpload(null, uploadId), refused(404));
  await assert.rejects(guest.appendUploadChunk(null, uploadId, 0, Buffer.from("12345")), refused(413));
  const { rootCapacity } = store.spaceFiles;
  const free = rootCapacity("files").availableBytes;
  if (free < 10 * GIB) return;
  for (let i = 0; i < 4; i++) guest.startUpload(null, { path: "b" + i, size: 2 * GIB });
  assert.throws(() => guest.startUpload(null, { path: "c", size: 2 * GIB }), refused(413));
});

// Taking access back has to work at once, also in the middle of a transfer, and leave no partial file.
test("a link ends at its deadline and when it is withdrawn", async t => {
  const { links, space, clock, dir, store } = setup(t);
  for (const expires of [clock.now + 60_000, clock.now + 31 * 24 * HOUR, NaN])
    await assert.rejects(links.create(space, { path: "photo.jpg", expires }), refused(400));
  await assert.rejects(links.create(space, { path: "inbox" }), refused(400));
  await assert.rejects(links.create(space, { path: "photo.jpg", receive: true }), refused(400));
  await assert.rejects(links.create(space, { path: "missing.txt" }), refused(404));
  await assert.rejects(links.create(space, { path: "../root" }), refused(400));

  const short = await links.create(space, { path: "photo.jpg", expires: clock.now + HOUR });
  const long = await links.create(space, { path: "inbox", receive: true });
  const { token } = await linkKeys(new URL(long.url).hash.slice(1));
  assert.deepEqual(links.announced().find(l => l.id === long.id), { id: long.id, auth: digest(token), expires: long.expires });
  assert.ok(!JSON.stringify(links.announced()).includes(token));
  const { files } = links.guest(short.id);
  clock.now += HOUR;
  assert.throws(() => files.openRange(null, "", {}), refused(403));
  assert.deepEqual(links.announced().map(l => l.id), [long.id]);
  assert.deepEqual(links.list(space).links.map(l => l.id), [long.id]);

  let heard = 0;
  links.subscribe(() => heard++);
  const upload = links.guest(long.id).files, { uploadId } = upload.startUpload(null, { path: "half.bin", size: 4 });
  await upload.appendUploadChunk(null, uploadId, 0, Buffer.from("12"));
  await links.withdraw({ ...space, id: "another" }, long.id);
  assert.ok(links.find(long.id));
  await links.withdraw(space, long.id);
  assert.equal(heard, 2);
  assert.throws(() => upload.uploadStatus(null, uploadId), refused(403));
  assert.throws(() => store.spaceFiles.uploadStatus(space, uploadId), refused(404));
  assert.deepEqual(fs.readdirSync(join(dir, "inbox")), ["cv.pdf"]);
  assert.deepEqual(links.announced(), []);

  // Deleting a Space keeps its files on this computer. Its links must not outlive it.
  const orphan = await links.create(space, { path: "photo.jpg" });
  store.spaceFiles.cleanupSpaceBlobs(space.id, { deleteRows: true });
  assert.equal(links.find(orphan.id), undefined);
  assert.equal(heard, 4);

  links.connected(null);
  await assert.rejects(links.create(space, { path: "photo.jpg" }), refused(503));
});

// Agents share files with the person's own reach, and an archived Space takes no new links but lets old ones go.
test("agents create, list and withdraw links from the command line", async t => {
  const { links, space, store, dir } = setup(t);
  let archived = false;
  const backend = createAgentFilesBackend({ localSpaceFiles: store.spaceFiles,
    resolveSpace: async ({ space: name }) => name === "Space" ? { space: { ...space, isLocalHome: true, archived } } : {} });
  const server = createServer((request, response) => void handleAgentFilesHttp(request, response, backend, {}));
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => server.close());
  const env = { NOSTREKA_FILES_SERVER: `http://127.0.0.1:${server.address().port}`, NOSTREKA_FILES_TOKEN: "test" };
  const printed = t.mock.method(console, "log", () => {});
  const run = async (...args) => {
    await runFilesCli(args, env);
    return printed.mock.calls.at(-1).arguments[0];
  };
  const file = JSON.parse(await run("link", "Space", "photo.jpg", "--expires", "2h"));
  assert.ok(Math.abs(file.expires - Date.now() - 2 * HOUR) < 60_000);
  const inbox = JSON.parse(await run("link", "Space", "inbox", "--receive"));
  assert.deepEqual([file.receive, inbox.receive], [false, true]);
  assert.deepEqual(JSON.parse(await run("links", "Space", "--json")).links.map(l => l.id).sort(), [file.id, inbox.id].sort());
  await assert.rejects(run("link", "Space"), /Usage/);
  await assert.rejects(run("link", "Other", "photo.jpg"), /Space not found/);
  archived = true;
  await assert.rejects(run("link", "Space", "photo.jpg"), /Restore this Space/);
  // One ID in 64 begins with a hyphen, like a flag.
  const hyphen = "-" + file.id.slice(1), db = new DatabaseSync(join(dir, "../../home/userdata/secrets/storage/storage.sqlite"));
  db.prepare("UPDATE lib_file_links SET id=? WHERE id=?").run(hyphen, file.id);
  db.close();
  await run("unlink", "Space", hyphen);
  assert.deepEqual(links.list(space).links.map(l => l.id), [inbox.id]);
});
