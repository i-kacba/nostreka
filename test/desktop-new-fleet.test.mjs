// SPDX-License-Identifier: MPL-2.0
// CONNECT_SRC=/path/to/connect node --test test/desktop-new-fleet.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { constants as vmConstants, runInNewContext } from "node:vm";
import { agree, describe, movable } from "../connect/move.mjs";
import { Connect, fleetHosts, phraseKind } from "../overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";

const real = { skip: !process.env.CONNECT_SRC, timeout: 60_000 };
const oldPhrase = "an old passphrase of this Fleet";
const newPhrase = "acorn blend crisp daisy elbow frost";

function desktopSync(store, options = {}) {
  const source = readFileSync(new URL("../overlay/src/zen/urlbar/NostrekaSync.sys.mjs", import.meta.url), "utf8");
  const timers = [];
  const sync = runInNewContext(source.slice(source.indexOf("export const statusTopic")).replaceAll("export const", "const") + "\nsync", {
    Connect, fleetHosts, phraseKind, AbortController, AbortSignal, URL, structuredClone,
    hasProtectedSidebar: () => false, checkSidebar() {}, collections: [], managed: false,
    usingConnect: false, canSwitch: false, chooseAfterRestart() {},
    ensureClient() {}, draftOperators: () => [], host: { enabled: false, ready: false },
    allHosts: () => [], withdrawHost: async () => {},
    connectRoutes: async () => true, broker: async () => {},
    localOperator: async () => null, localOperators: async () => [],
    localMove: async () => [], agreeLocalMove: async () => {}, completeLocalMove: async () => {},
    moveLocalHosts: async () => [],
    PathUtils: { profileDir: "/profile", join: (...parts) => parts.join("/") },
    Ci: {}, Cc: { "@mozilla.org/widget/useridleservice;1": { getService() {} } },
    Services: { appinfo: { OS: "Linux" }, io: { offline: false }, obs: { addObserver() {}, removeObserver() {}, notifyObservers() {} } },
    canonicalJSON: JSON.stringify,
    readLocal: structuredClone, protectLocal: structuredClone,
    setTimeout(fn, delay) {
      if (delay > 0 && delay <= 1000) return globalThis.setTimeout(fn, delay);
      const id = timers.push({ fn, delay });
      return id;
    },
    clearTimeout(id) { globalThis.clearTimeout(id); },
    IOUtils: {
      async getChildren() { return []; },
      async exists(path) { return store.has(path); },
      async setPermissions() {},
      async readJSON(path) {
        if (!store.has(path)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return structuredClone(store.get(path));
      },
      async writeJSON(path, data) { store.set(path, structuredClone(data)); },
      async remove(path) { store.delete(path); },
    },
    ...options,
  });
  return sync.init({ addEventListener() {} }).then(() => sync);
}

async function setup(t) {
  const { start } = await import(pathToFileURL(join(process.env.CONNECT_SRC, "test/server.mjs")));
  const srv = await start(t);
  const identify = async id => {
    const response = await fetch(srv.origin + "/v1/identify", {
      method: "POST", body: JSON.stringify({ id }),
      headers: { Origin: srv.origin, Authorization: "Bearer " + srv.token(), "Content-Type": "application/json" },
    });
    assert.ok(response.ok, "identify " + response.status);
  };
  const enroll = async (name, options) => {
    const client = await Connect.begin(srv.origin, name, undefined, options);
    await identify(client.id);
    return client;
  };
  const owner = await enroll("Setup");
  await owner.start(null);
  const hosts = [];
  for (const [name, services] of [["Draugr", ["host", "tet"]], ["Hephaistos", ["host", "tools"]]]) {
    const host = await enroll(name, { operator: true, services });
    await owner.status();
    await owner.trustOperator(host.id);
    hosts.push({ client: host, pin: { id: host.id, name, services } });
  }
  await owner.createFleetVault(oldPhrase, hosts.map(h => h.pin));
  await owner.unlockFleet(oldPhrase, undefined, { installed: true });
  const mac = await owner.successor();
  await owner.adopt(mac);
  owner.moveFleet(mac);
  await mac.finishHandOver();
  await mac.status();

  // Write real operator binding files on disk for both hosts so connect/move.mjs can run for real.
  const makeHostHome = async host => {
    const home = mkdtempSync(join(tmpdir(), `desktop-nf-${host.pin.name}-`));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const secrets = join(home, "userdata/secrets");
    mkdirSync(secrets, { recursive: true, mode: 0o700 });
    const st = await host.client.status();
    const saved = {
      environmentId: "env-" + host.pin.name,
      managerId: st.devices.find(d => d.id === host.pin.id).approvedBy,
      accountId: st.accountId,
      hostOnly: false,
      credentials: host.client.credentials(),
    };
    const file = join(secrets, "connect.json");
    writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
    return { home, file, saved };
  };
  const draugrDisk = await makeHostHome(hosts[0]);
  const hephaistosDisk = await makeHostHome(hosts[1]);

  // Add a second installed browser on Hephaistos.
  const hepBrowser = await enroll("Hephaistos");
  await hepBrowser.unlockFleet(oldPhrase, undefined, { installed: true });
  await hepBrowser.allowFleet({ recipient: hepBrowser.id });
  await hepBrowser.status();

  return { srv, identify, enroll, hosts, mac, hepBrowser, draugrDisk, hephaistosDisk };
}

function localHostBridge(home) {
  return {
    localOperators: async () => {
      const { waiting } = await movable([home]);
      return waiting.map(w => w.client.id);
    },
    localMove: async () => (await movable([home])).waiting.map(describe),
    agreeLocalMove: async move => agree((await movable([home])).waiting, move),
    completeLocalMove: async () => { await movable([home]); },
  };
}

test("blockableDevices shows private names when unlocked and hides names when locked or pending", real, async t => {
  const { srv, identify, enroll, mac, hosts } = await setup(t);
  const store = new Map([["/profile/nostreka-connect-device.json", {
    value: { credentials: mac.credentials(), local: { active: true, paused: true, issued: {}, items: {} } },
  }]]);
  const sync = await desktopSync(store);
  await sync.refresh();

  // Locked connected desktop: must show kind + shortId + lastUsed/online, NO private names.
  const lockedList = await sync.blockableDevices();
  assert.ok(lockedList.length >= 2);
  for (const d of lockedList) {
    assert.equal(d.locked, true);
    assert.equal(d.name, null);
    assert.ok(d.shortId && d.shortId.length === 6);
    assert.ok(["host", "browser", "mobile", "session", "storage", "browser-host"].includes(d.kind));
  }
  assert.ok(lockedList.some(d => d.id === hosts[0].pin.id && d.isHost === true));

  // Unlocked desktop: shows private names.
  await sync.unlockFleet(oldPhrase, false);
  const unlockedList = await sync.blockableDevices();
  assert.ok(unlockedList.some(d => d.name === "Draugr" && d.locked === false && d.isHost === true));
  assert.ok(unlockedList.some(d => d.name === "Hephaistos" && d.locked === false && d.isHost === true));

  // Pending device (just signed in): summary: 1 returns devices without private names.
  const pendingStore = new Map();
  const pendingSync = await desktopSync(pendingStore);
  const signIn = await pendingSync.begin(srv.origin, "NewLaptop");
  await identify(signIn.id);
  assert.equal((await pendingSync.check()).status, "pending");
  const pendingList = await pendingSync.blockableDevices();
  assert.ok(pendingList.length >= 2);
  for (const d of pendingList) {
    assert.equal(d.locked, true);
    assert.equal(d.name, null);
    assert.ok(d.shortId);
  }
  assert.ok(enroll);
});

test("desktop starts a new Fleet, keeps old profile on write failure, persists across restart, and moves this computer without typing", real, async t => {
  const { identify, mac, draugrDisk, hosts } = await setup(t);
  const store = new Map([["/profile/nostreka-connect-device.json", {
    value: { credentials: mac.credentials(), local: { active: true, paused: true, issued: {}, items: { tab1: { url: "https://example.com" } } } },
  }]]);
  const bridge = localHostBridge(draugrDisk.home);

  let sync = await desktopSync(store, { ...bridge, localOperators: async () => [hosts[0].pin.id] });
  await sync.unlockFleet(oldPhrase, true);
  assert.equal(sync.identity.id, mac.id);

  // Start sign-in for a new Fleet and simulate browser close/restart before completing sign-in.
  const { signIn } = await sync.beginFreshFleet(true);
  assert.ok(signIn?.id);
  sync = await desktopSync(store, { ...bridge, localOperators: async () => [hosts[0].pin.id] });
  await sync.refresh();
  assert.equal(sync.freshSignIn?.id, signIn.id);
  assert.equal(sync.freshSignInLeak, true);

  // Complete sign-in on Connect.
  await identify(signIn.id);
  assert.equal((await sync.checkFreshSignIn()).status, "pending");

  // If saving the new profile fails, the old profile credential stays intact on disk and in memory.
  let failNextWrite = false;
  const flakyStore = new Map(store);
  flakyStore.set = (k, v) => {
    if (failNextWrite && k === "/profile/nostreka-connect-device.json") {
      failNextWrite = false;
      throw new Error("Disk full");
    }
    return Map.prototype.set.call(flakyStore, k, v);
  };
  // Regression: NostrekaHost.localOperators() returns undefined when local AI is not installed.
  const flakySync = await desktopSync(flakyStore, { ...bridge, localOperators: async () => undefined });
  await flakySync.unlockFleet(oldPhrase, true);
  failNextWrite = true;
  await assert.rejects(flakySync.startNewFleet(newPhrase, "words", { remember: true, leak: true }), /Disk full/);
  assert.equal(flakySync.identity.id, mac.id);
  assert.equal(flakyStore.get("/profile/nostreka-connect-device.json").value.credentials.publicKey, mac.credentials().publicKey);

  // Now start the new Fleet cleanly on a fresh sign-in.
  await sync.cancelFreshFleet();
  const second = await sync.beginFreshFleet(true);
  await identify(second.signIn.id);
  assert.equal((await sync.checkFreshSignIn()).status, "pending");
  const { code } = await sync.startNewFleet(newPhrase, "words", { remember: true, leak: true });
  assert.match(code, /^\d{6}$/);
  assert.notEqual(sync.identity.id, mac.id);
  // Browser sync starts off in the new Fleet and never carries old synced items.
  assert.equal(sync.tabs, false);
  assert.equal(sync.freshMove.knownHosts.length, 2);
  assert.equal(sync.freshMove.knownHosts.find(h => h.hostIds.includes(hosts[0].pin.id)).here, true);
  assert.equal(sync.freshMove.knownHosts.find(h => h.hostIds.includes(hosts[1].pin.id)).here, false);
  assert.ok(sync.freshMove.oldCredentials);

  // Simulate closing the browser midway and reopening it later ("Dokończ").
  sync = await desktopSync(store, bridge);
  await sync.refresh();
  assert.ok(sync.fleet, "auto-unlock opens the new Fleet after restart");
  assert.equal(sync.freshMove.knownHosts.length, 2);
  assert.equal(sync.moveCode, null);

  // Reopen the move code with the new passphrase and click "Ten komputer -> Przenieś" without typing.
  const reopenedCode = await sync.showMoveCode(newPhrase);
  assert.match(reopenedCode, /^\d{6}$/);
  const { moved } = await sync.moveThisComputer();
  assert.deepEqual(Array.from(moved, m => m.id), [hosts[0].pin.id]);
  assert.equal(sync.freshMove.oldCredentials, undefined);
  assert.ok(sync.freshMove.moved[hosts[0].pin.id]);

  // Verify Draugr's connect.json on disk now points to the new Fleet owner.
  const afterDisk = JSON.parse(readFileSync(draugrDisk.file, "utf8"));
  assert.notEqual(afterDisk.managerId, draugrDisk.saved.managerId);
  assert.equal(afterDisk.managerId, sync.fleet.owner);

  await sync.finishFreshMove();
  assert.equal(sync.freshMove, null);
});

test("replaced computer detects replacement, counts wrong codes, moves local host + browser, and handles 426 old Nostreka AI", real, async t => {
  const { enroll, hepBrowser, hephaistosDisk, hosts } = await setup(t);
  const newDevice = await (await enroll("Phone")).startNewFleet(newPhrase, "words", { session: "mobile" });
  const firstCode = await newDevice.showMoveCode(newPhrase);

  const hepStore = new Map([["/profile/nostreka-connect-device.json", {
    value: { credentials: hepBrowser.credentials(), local: { active: true, paused: true, issued: {}, items: {} } },
  }]]);
  const bridge = localHostBridge(hephaistosDisk.home);

  // First check old local Nostreka AI (426).
  const oldAiSync = await desktopSync(hepStore, {
    localMove: async () => { throw Object.assign(new Error("Old broker"), { status: 502 }); },
  });
  await oldAiSync.refresh();
  assert.equal(oldAiSync.replacement?.restored, false);
  assert.ok(oldAiSync.oldFleets.length >= 1);
  await assert.rejects(oldAiSync.moveToNewFleet(firstCode, "Hephaistos"), { status: 426 });

  // Dismissing replacement persists across restart.
  await oldAiSync.dismissReplacement();
  let sync = await desktopSync(hepStore, bridge);
  await sync.refresh();
  assert.equal(sync.replacementDismissed, true);

  // Run checkMoves on the phone side while Hephaistos tries 3 wrong codes then the rotated code.
  let stopPhone = false;
  let currentCode = firstCode;
  const phoneLoop = (async () => {
    while (!stopPhone) {
      const res = await newDevice.checkMoves().catch(() => ({ code: currentCode, moved: [] }));
      currentCode = res.code;
      await new Promise(r => setTimeout(r, 150));
    }
  })();
  try {
    const wrong = firstCode === "111111" ? "222222" : "111111";
    for (let i = 0; i < 3; i++) {
      await assert.rejects(sync.moveToNewFleet(wrong, "Hephaistos"), { code: "wrong-code" });
    }
    // Wait until phone rotates code.
    while (currentCode === firstCode) await new Promise(r => setTimeout(r, 150));
    assert.match(currentCode, /^\d{6}$/);

    // Now move with the new code.
    const moved = await sync.moveToNewFleet(currentCode, "Hephaistos");
    assert.equal(moved.name, "Hephaistos");
  } finally {
    stopPhone = true;
    await phoneLoop;
  }

  // Verify Hephaistos's browser switched to the new Fleet, sync is off, movedDone is persisted, and disk operator moved.
  assert.notEqual(sync.identity.id, hepBrowser.id);
  assert.equal(sync.replacement, null);
  assert.equal(sync.tabs, false);
  assert.equal(sync.movedDone?.name, "Hephaistos");
  assert.ok(sync.fleet.hosts.some(h => h.id === hosts[1].pin.id));
  const afterDisk = JSON.parse(readFileSync(hephaistosDisk.file, "utf8"));
  assert.equal(afterDisk.managerId, sync.fleet.owner);

  // Reload from disk and verify movedDone survives restart and clears on dismiss.
  sync = await desktopSync(hepStore, bridge);
  await sync.refresh();
  assert.equal(sync.movedDone?.name, "Hephaistos");
  await sync.dismissMovedDone();
  assert.equal(sync.movedDone, null);
});

test("restoreFleet works from an old Fleet device (To nie ja), from a new Fleet device, and from a pending device", real, async t => {
  const { srv, identify, enroll, mac, hosts } = await setup(t);
  const phone = await (await enroll("Phone")).startNewFleet(newPhrase, "words", { session: "mobile" });
  // Move Draugr into the new Fleet.
  const moveCode = await phone.showMoveCode(newPhrase);
  let stopPhone = false;
  const loop = (async () => {
    while (!stopPhone) {
      await phone.checkMoves().catch(() => {});
      await new Promise(r => setTimeout(r, 150));
    }
  })();
  try {
    await hosts[0].client.moveComputer(moveCode, {
      hosts: [hosts[0].pin],
      agree: move => hosts[0].client.agreeToMove(move),
    });
  } finally {
    stopPhone = true;
    await loop;
  }

  // 1. Old Fleet device ("To nie ja") sees replacement, rejects wrong phrase, restores with oldPhrase, keeps its own ID.
  const macStore = new Map([["/profile/nostreka-connect-device.json", {
    value: { credentials: mac.credentials(), local: { active: true, paused: true, issued: {}, items: {} } },
  }]]);
  const macSync = await desktopSync(macStore);
  await macSync.refresh();
  assert.equal(macSync.replacement?.restored, false);
  assert.equal(await macSync.oldFleetPhraseKind(), "own");
  await assert.rejects(macSync.restoreFleet(newPhrase), { status: 403 });
  const res1 = await macSync.restoreFleet(oldPhrase);
  assert.equal(res1.movedCount, 0);
  assert.equal(macSync.identity.id, mac.id);
  assert.equal(macSync.replacement, null);
  assert.ok(macSync.fleet);

  // 2. Start another new Fleet (with 6 words), then restore from a new desktop in that Fleet.
  const newerPending = await enroll("NewDesktop");
  let savedCreds;
  const newerClient = await newerPending.startNewFleet(newPhrase, "words", {
    installed: true,
    save: next => { savedCreds = next.credentials(); },
  });
  const newStore = new Map([["/profile/nostreka-connect-device.json", {
    value: { credentials: savedCreds, local: { active: true, paused: true, issued: {}, items: {} } },
  }]]);
  const newSync = await desktopSync(newStore);
  await newSync.unlockFleet(newPhrase, true);
  assert.ok(newSync.oldFleets.length >= 1);
  const beforeId = newSync.identity.id;
  await newSync.restoreFleet(oldPhrase);
  assert.notEqual(newSync.identity.id, beforeId);
  assert.ok(newSync.fleet);
  assert.equal(newSync.fleet.owner, macSync.fleet.owner);

  // 3. Pending device can also see oldFleets and restore with the old passphrase.
  await newerClient.status(); // newerClient now sees replacement.restored === true
  const freshAgain = await enroll("FreshAgain");
  await freshAgain.startNewFleet(newPhrase, "words", { session: "mobile" });
  const pendingStore = new Map();
  const pendingSync = await desktopSync(pendingStore);
  const signIn = await pendingSync.begin(srv.origin, "PendingDesktop");
  await identify(signIn.id);
  assert.equal((await pendingSync.check()).status, "pending");
  assert.ok(pendingSync.oldFleets.length >= 1);
  await pendingSync.restoreFleet(oldPhrase);
  assert.equal(pendingSync.connected, true);
  assert.ok(pendingSync.fleet);
});

test("client/main.mjs returns 426 when local Nostreka AI lacks connect/move.mjs and openSettingsLink supports password and freshSignIn", async t => {
  const root = mkdtempSync(join(tmpdir(), "old-ai-root-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mainSrc = readFileSync(new URL("../client/main.mjs", import.meta.url), "utf8");
  const start = mainSrc.indexOf("async function command(");
  const end = mainSrc.indexOf("const input = createInterface(");
  const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
  const command = runInNewContext(mainSrc.slice(start, end) + "\ncommand", {
    managed: false, localService: undefined, panels: new Map(),
    pathToFileURL, join, dirname: p => join(p, ".."), fail,
  }, { importModuleDynamically: vmConstants.USE_MAIN_CONTEXT_DEFAULT_LOADER });
  await assert.rejects(command("localMove", { root, personalHome: root }), { status: 426 });
  assert.equal((await command("localMove", {})).length, 0);

  // Check Nostreka.sys.mjs openSettingsLink supports password and freshSignIn.
  const src = readFileSync(new URL("../overlay/src/zen/urlbar/Nostreka.sys.mjs", import.meta.url), "utf8");
  assert.match(src, /kind === "password"[\s\S]*\/login#password/);
  assert.match(src, /kind === "freshSignIn"[\s\S]*sync\.freshSignIn/);
});

test("after 9 wrong guesses checkMoves returns code: null until nextMoveCode is called, and pendingMove finishes after restart", real, async t => {
  const { enroll, hepBrowser, hephaistosDisk, hosts } = await setup(t);
  const phone = await (await enroll("Phone")).startNewFleet(newPhrase, "words", { session: "mobile" });
  let code = await phone.showMoveCode(newPhrase);
  let stopPhone = false;
  let lastCode = code;
  const loop = (async () => {
    while (!stopPhone) {
      const r = await phone.checkMoves().catch(() => ({ code: lastCode, moved: [] }));
      lastCode = r.code;
      await new Promise(r => setTimeout(r, 120));
    }
  })();
  try {
    // 9 wrong guesses exhaust the code and yield code: null.
    for (let i = 0; i < 9; i++) {
      const bad = lastCode === "111111" ? "222222" : "111111";
      await assert.rejects(hosts[1].client.moveComputer(bad, { hosts: [hosts[1].pin], agree() {} }), { code: "wrong-code" });
    }
    while (lastCode !== null) await new Promise(r => setTimeout(r, 120));
    assert.equal(lastCode, null);

    // Calling nextMoveCode() restores a fresh 6-digit code.
    code = phone.nextMoveCode();
    lastCode = code;
    assert.match(code, /^\d{6}$/);

    // Simulate a crash right after moveComputer (persisted pendingMove) before completeLocalMove / joinMovedFleet.
    const bridge = localHostBridge(hephaistosDisk.home);
    const joining = await Connect.begin(hepBrowser.origin, "Hephaistos");
    const access = await hepBrowser.moveComputer(code, {
      hosts: await bridge.localMove(),
      browser: { id: joining.id, name: "Hephaistos", system: "Linux" },
      agree: move => bridge.agreeLocalMove(move),
    });
    const hepStore = new Map([["/profile/nostreka-connect-device.json", {
      value: {
        credentials: hepBrowser.credentials(),
        local: {
          active: true, paused: true, issued: {}, items: {},
          pendingMove: { joining: joining.credentials(), access, computerName: "Hephaistos" },
        },
      },
    }]]);
    // On restart, sync's #sync tick finishes pendingMove automatically without another code.
    let tick;
    const sync = await desktopSync(hepStore, {
      ...bridge,
      setTimeout(fn, delay) { if (delay === 0) tick = fn; else if (delay <= 1000) return globalThis.setTimeout(fn, delay); },
    });
    assert.ok(tick);
    await tick();
    assert.equal(sync.identity.id, joining.id);
    assert.equal(sync.movedDone?.name, "Hephaistos");
    assert.ok(sync.fleet.hosts.some(h => h.id === hosts[1].pin.id));
    assert.equal(JSON.parse(readFileSync(hephaistosDisk.file, "utf8")).managerId, sync.fleet.owner);
  } finally {
    stopPhone = true;
    await loop;
  }
});

test("areDevicesBlocked confirms block only after Connect reports blocked or gone, and failed polls never count as blocked", real, async t => {
  const { srv, identify, mac, hosts, hepBrowser } = await setup(t);
  const store = new Map([["/profile/nostreka-connect-device.json", {
    value: { credentials: mac.credentials(), local: { active: true, paused: true, issued: {}, items: {} } },
  }]]);
  const sync = await desktopSync(store);
  await sync.refresh();

  // Pending device (unconnected, uses summary: 1).
  const pendingStore = new Map();
  const pendingSync = await desktopSync(pendingStore);
  const signIn = await pendingSync.begin(srv.origin, "NewLaptop");
  await identify(signIn.id);
  await pendingSync.check();

  const targetId = hepBrowser.id;
  // Before block: false for locked connected, unlocked connected, and pending.
  assert.equal(await sync.areDevicesBlocked([targetId]), false);
  assert.equal(await pendingSync.areDevicesBlocked([targetId]), false);
  await sync.unlockFleet(oldPhrase, false);
  assert.equal(await sync.areDevicesBlocked([targetId]), false);

  // Failed poll (aborted / network failure) rejects and NEVER returns true.
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(sync.areDevicesBlocked([targetId], aborted.signal));
  await assert.rejects(pendingSync.areDevicesBlocked([targetId], aborted.signal));

  // Block the device via Connect's /v1/block (simulating the user confirming on /login#block=<id>).
  const res = await fetch(srv.origin + "/v1/block", {
    method: "POST",
    headers: { Origin: srv.origin, Authorization: "Bearer " + srv.token(), "Content-Type": "application/json" },
    body: JSON.stringify({ id: targetId }),
  });
  assert.equal(res.status, 204);

  // Now Connect confirms blocked: true for unlocked, locked, and pending clients.
  assert.equal(await sync.areDevicesBlocked([targetId]), true);
  assert.equal(await pendingSync.areDevicesBlocked([targetId]), true);
  await sync.lockFleet();
  assert.equal(await sync.areDevicesBlocked([targetId]), true);

  // Multi-ID target (one blocked, one still active): stays false until all IDs are blocked.
  assert.equal(await sync.areDevicesBlocked([targetId, hosts[0].pin.id]), false);
  const res2 = await fetch(srv.origin + "/v1/block", {
    method: "POST",
    headers: { Origin: srv.origin, Authorization: "Bearer " + srv.token(), "Content-Type": "application/json" },
    body: JSON.stringify({ id: hosts[0].pin.id }),
  });
  assert.equal(res2.status, 204);
  assert.equal(await sync.areDevicesBlocked([targetId, hosts[0].pin.id]), true);
});
