// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { attachControl } from "../shared/control.mjs";
import { startDirectTcpListener } from "../shared/direct-tcp.mjs";
import { keepTraffic } from "../shared/traffic.mjs";
import { linkRoute } from "../shared/link-keys.mjs";
import { connectRoute } from "../shared/transport.mjs";
import { binding, checkOperator, requireBinding } from "./pair.mjs";

async function verifyOwnerBlock(block, saved) {
  const { instance, owner, target, publicKey, signature } = block ?? {};
  if (instance !== saved.credentials.instance || owner !== saved.managerId || owner === target ||
      typeof target !== "string" || !/^[\w-]{43}$/.test(target) ||
      typeof publicKey !== "string" || publicKey.length !== 87 ||
      typeof signature !== "string" || signature.length !== 86 ||
      createHash("sha256").update(publicKey).digest("base64url") !== owner) return false;
  const raw = Buffer.from(publicKey, "base64url"), bytes = Buffer.from(signature, "base64url");
  if (raw.toString("base64url") !== publicKey || bytes.toString("base64url") !== signature) return false;
  try {
    const key = await crypto.subtle.importKey("raw", raw, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const message = Buffer.from(JSON.stringify(["nostreka/owner-block/1", instance, owner, target]));
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, bytes, message);
  } catch { return false; }
}

// A directory can withdraw authority, never restore it. Record withdrawals
// before acknowledging retire or opening a channel, including after a crash.
function history(file, operator, contact) {
  const db = new DatabaseSync(file + ".fleet.sqlite", { timeout: 1000 });
  db.exec("CREATE TABLE IF NOT EXISTS routes (id TEXT PRIMARY KEY, operator TEXT, retired INTEGER);" +
    "CREATE TABLE IF NOT EXISTS blocked (id TEXT PRIMARY KEY);" +
    "CREATE TABLE IF NOT EXISTS grants (id TEXT PRIMARY KEY, operator TEXT, envelope TEXT NOT NULL);" +
    "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  // The offline merger needs a verified listing for this pairing, even when it
  // has no grants. Keep the existing three-column revocation ledger compatible.
  let scope;
  if (contact) {
    db.exec("CREATE TABLE IF NOT EXISTS contact_scope (operator TEXT PRIMARY KEY, managed INTEGER NOT NULL)");
    scope = db.prepare(`INSERT INTO contact_scope VALUES (?,?) ON CONFLICT(operator) DO UPDATE
      SET managed=excluded.managed WHERE managed<>excluded.managed`);
  }
  const block = db.prepare("INSERT OR IGNORE INTO blocked VALUES (?)");
  const blocked = db.prepare("SELECT 1 FROM blocked WHERE id=?");
  const active = db.prepare("SELECT id FROM routes WHERE operator=? AND retired=0");
  const remember = db.prepare("INSERT OR IGNORE INTO routes VALUES (?,?,0)");
  const retire = db.prepare("INSERT OR REPLACE INTO routes VALUES (?,?,1)");
  const retired = db.prepare("SELECT 1 FROM routes WHERE id=? AND retired=1");
  const saveMeta = db.prepare("INSERT OR REPLACE INTO meta VALUES (?,?)");
  const readMeta = db.prepare("SELECT value FROM meta WHERE key=?");
  const listGrants = db.prepare("SELECT id, envelope FROM grants WHERE operator=?");
  const saveGrant = db.prepare("INSERT OR REPLACE INTO grants VALUES (?,?,?)");
  const deleteGrant = db.prepare("DELETE FROM grants WHERE id=?");
  return {
    close: () => db.close(),
    loadDirectPort() {
      const raw = readMeta.get("direct_port")?.value;
      const port = raw ? Number(raw) : 0;
      return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0;
    },
    saveDirectPort(port) {
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        saveMeta.run("direct_port", String(port));
      }
    },
    confirmed: routes => scope?.run(operator, Number(routes.some(r => r.service === "manage"))),
    block: id => block.run(id),
    blocked: id => !!blocked.get(id),
    revoke: id => retire.run(id, operator),
    retired: id => !!retired.get(id),
    saveGrants(status, wanted, isVaulted) {
      const own = (status.devices ?? []).find(d => d.id === operator);
      const statusMeta = {
        fleet: status.fleet,
        wire: status.wire,
        instance: status.instance,
        salt: status.salt,
        stun: status.stun,
        devices: own ? [own] : [],
        browser: status.browser,
      };
      const rawById = new Map((status.routes ?? []).filter(r => r?.id).map(r => [r.id, r]));
      const kept = new Set(wanted.filter(r => r.web !== true && r.expires === undefined).map(r => r.id));
      db.exec("BEGIN IMMEDIATE");
      try {
        saveMeta.run("status_meta", JSON.stringify(statusMeta));
        saveMeta.run("vaulted", isVaulted ? "1" : "0");
        for (const { id } of listGrants.all(operator)) {
          if (!kept.has(id)) deleteGrant.run(id);
        }
        for (const route of wanted) {
          if (route.web === true || route.expires !== undefined) continue;
          const raw = rawById.get(route.id);
          if (raw) saveGrant.run(route.id, operator, JSON.stringify(raw));
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    loadCachedStatus() {
      if (blocked.get(operator)) return null;
      const metaRow = readMeta.get("status_meta");
      if (!metaRow) return null;
      let status;
      try { status = JSON.parse(metaRow.value); } catch { return null; }
      const isVaulted = readMeta.get("vaulted")?.value === "1";
      const routes = [];
      for (const { id, envelope } of listGrants.all(operator)) {
        if (retired.get(id)) continue;
        try { routes.push(JSON.parse(envelope)); } catch {}
      }
      status.routes = routes;
      return { status, vaulted: isVaulted };
    },
    observe({ devices, routes = [], people = [] }, managerId) {
      const live = new Set();
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const device of devices) if (device.blocked) block.run(device.id);
        for (const route of routes) {
          if (!route || (route.host !== operator && route.device !== operator)) continue;
          if (typeof route.id !== "string" || !/^[\w-]{43}$/.test(route.id)) continue;
          if (route.pending || typeof route.host !== "string" || typeof route.device !== "string" ||
              blocked.get(route.host) || blocked.get(route.device) || retired.get(route.id)) retire.run(route.id, operator);
          else live.add(route.id);
        }
        for (const { home, id } of people) {
          if (home === operator && /^[\w-]{43}$/.test(id)) live.add("person/" + id);
        }
        for (const { id } of active.all(operator)) if (!live.has(id)) retire.run(id, operator);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      if (blocked.get(operator) || blocked.get(managerId)) {
        throw Object.assign(new Error("Blocked operator or owner."), { status: 403 });
      }
      return live;
    },
    // A new edit envelope cannot revive a contact this operator already retired.
    withdrawn: route => !!(retired.get(route.id) || blocked.get(route.host) || blocked.get(route.device) ||
      route.tetRouteId && retired.get(route.tetRouteId)),
    allow(route) {
      if (this.withdrawn(route)) return false;
      if (route.expires !== undefined && (!Number.isSafeInteger(route.expires) || route.expires <= Date.now())) {
        retire.run(route.id, operator);
        return false;
      }
      remember.run(route.id, operator);
      return true;
    },
  };
}

// The engine deletes this row only after it has stopped all work under the
// grant. Leave the withdrawal pending in Fleet while that is still in flight.
function peerRetired(file, id) {
  const path = file + ".peers.sqlite";
  if (!existsSync(path)) return true;
  try {
    using peers = new DatabaseSync(path, { readOnly: true, timeout: 100 });
    return !peers.prepare("SELECT 1 FROM peers WHERE id=?").get(id);
  } catch { return false; }
}

export function operator(saved, client, update, { file, services, select, reconcile, observe, onHint, onStatus, signal, people, peerAvailable, contactOnly, links }) {
  requireBinding(saved);
  const local = history(file, client.id, saved.owner);
  keepTraffic(file + ".traffic.json");
  const expected = JSON.stringify(saved);
  const lifetime = new AbortController();
  const stopped = AbortSignal.any([lifetime.signal, signal]);
  let control, version, dirty = true, task, terminal, retryAt = 0, backoff = 500;
  let peer, stun, vaulted = false;
  const watchers = new Map();
  let generation = 0, requested = [], allowed = [], cached = [], checked = 0, mono = 0, lastSubscribed = "", marked = -Infinity;
  let directListener = null;
  let attemptController = new AbortController();
  // Bound directory freshness by the same 15s as a control lease. Check on
  // every frame, since JavaScript timers can run after queued I/O on wake.
  function authorized() {
    const age = Date.now() - checked;
    return !stopped.aborted && version != null && control?.active &&
      age >= 0 && age < 15000 && performance.now() - mono < 15000;
  }
  function canOpen() {
    return authorized() && control.version === version && !dirty && !retryAt;
  }
  function checkBinding() {
    if (JSON.stringify(binding(file)) !== expected) {
      throw Object.assign(new Error("Binding changed."), { status: 403 });
    }
  }
  function watch(requested) {
    if (!observe) return;
    for (const [service, controller] of watchers) if (!requested.includes(service)) {
      controller.abort();
      watchers.delete(service);
    }
    for (const service of requested) {
      if (watchers.has(service) || !services.includes(service) || stopped.aborted) continue;
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, stopped]);
      watchers.set(service, controller);
      let timer;
      const hint = () => {
        if (timer || signal.aborted) return;
        timer = setTimeout(() => {
          timer = null;
          if (!signal.aborted && authorized()) control.hint(service);
        }, 300);
      };
      void (async () => {
        while (!signal.aborted) {
          try { await observe(service, signal, hint); } catch { /* Recheck the local session before resuming. */ }
          await delay(4000, undefined, { signal }).catch(() => {});
        }
        clearTimeout(timer);
      })();
    }
  }
  // Connect is unavailable, which withdraws nothing. The channels that work without it
  // stay, and the next snapshot applies its withdrawals before anything can connect.
  function suspend() {
    control?.release();
    disconnect();
    update.pause({ removed: true });
    allowed = allowed.filter(r => update.independent(r.id));
  }
  function reset() {
    const old = control;
    disconnect();
    vaulted = false;
    allowed = [];
    update([]);
    old?.close();
  }
  function disconnect() {
    generation++;
    control = null;
    attemptController.abort();
    attemptController = new AbortController();
    task = null;
    requested = [];
    lastSubscribed = "";
    dirty = true;
    version = null;
    checked = 0;
    mono = 0;
    people?.([]);
    watch([]);
  }
  function changed(source) {
    if (source !== control || stopped.aborted) return;
    // A notification says the directory changed, not which grants ended.
    // Keep serving verified routes inside their existing 15-second lease.
    dirty = true;
    retryAt = 0;
    queueMicrotask(() => { void tick()?.catch(() => {}); });
  }
  async function onOwnerBlock(block) {
    if (!vaulted || !await verifyOwnerBlock(block, saved)) return false;
    // The operator may have been reset or closed while WebCrypto was verifying.
    if (stopped.aborted || !vaulted) return false;
    try {
      checkBinding();
      // Discard any snapshot selected before this write, even if its version still matches.
      if (local.block(block.target).changes) dirty = true;
      if (block.target === client.id) {
        // Guest links and people use this operator outside the grant list.
        terminal = Object.assign(new Error("Blocked operator or owner."), { status: 403 });
        reset();
        return true;
      }
      applyWithdrawals();
      watchAllowed();
      return true;
    } catch (error) {
      terminal = error;
      reset();
      return false;
    }
  }
  function revoked(id) {
    if (stopped.aborted) return;
    try {
      local.revoke(id);
      for (const route of allowed) if (route.tetRouteId === id) local.revoke(route.id);
    } catch (error) { terminal = error; reset(); return; }
    allowed = allowed.filter(r => r.id !== id && r.tetRouteId !== id);
    cached = cached.filter(r => r.id !== id && r.tetRouteId !== id);
    const keepIds = new Set(allowed.map(r => r.id));
    update.prune([...allowed, ...cached.filter(r => !keepIds.has(r.id))]);
    watchAllowed();
    if (control && !stopped.aborted) {
      dirty = true;
      queueMicrotask(() => { void tick()?.catch(() => {}); });
    }
  }
  // Anyone with the link may call. Its own list is the authority, checked on every frame.
  async function serveLink(link, offer, source) {
    if (stopped.aborted || source !== control || !offer) return;
    await tick();
    const [{ RTCPeerConnection }, { serveStorage }] = await Promise.all([import("werift"), import("../shared/storage-protocol.mjs")]);
    if (source !== control || !canOpen()) return;
    const current = () => authorized() && !!links.find(link.id);
    connectRoute({ ...linkRoute(link, "host"), origin: client.origin, stun,
      get expires() { return current() ? link.expires : 0; } }, {
      control: source, offer, Peer: RTCPeerConnection,
      onopen(channel) {
        const { actions, files } = links.guest(link.id);
        serveStorage(channel, files, { hostId: "link", actions, current: () => channel.active && current() });
      },
    });
  }
  const unlink = links?.subscribe(() => { if (control?.links) control.announce(links.announced()); });
  async function incoming(id, offer, source) {
    const link = links?.find(id);
    if (link) return serveLink(link, offer, source);
    if (stopped.aborted || source !== control || !offer || local.retired(id)) return;
    if (source.version !== version || !allowed.some(r => r.id === id)) dirty = true;
    await tick();
    if (source !== control || !canOpen() || local.retired(id)) return;
    return update.incoming(id, offer, source);
  }
  function watchAllowed() {
    watch(requested.filter(service => service !== "tools" && allowed.some(r => r.side === "host" && r.service === service &&
      (r.expires === undefined || r.expires > Date.now()))));
  }
  async function refresh() {
    const attempt = generation;
    const attemptSignal = AbortSignal.any([attemptController.signal, stopped]);
    const current = () => attempt === generation && !stopped.aborted;
    let retiring = false;
    while (dirty && current()) {
      dirty = false;
      const start = Date.now(), started = performance.now();
      // Leave room for another poll before the previous snapshot expires.
      const poll = version == null ? attemptSignal : AbortSignal.any([attemptSignal, AbortSignal.timeout(6000)]);
      let status;
      try {
        status = await client.status(poll, { sessionManage: 1 });
      } catch (error) {
        if (!current()) return;
        if (error.status === 401) local.block(client.id);
        const transient = [408, 429, 500, 502, 503, 504].includes(error.status) ||
          (error instanceof TypeError && ["fetch failed", "terminated"].includes(error.message)) ||
          (poll.aborted && (error === poll.reason || error.name === "AbortError"));
        if (transient && authorized()) {
          checkBinding();
          dirty = true;
          retryAt = Date.now() + 500;
          return;
        }
        throw error;
      }
      if (!current()) return;
      if (status.status !== "connected") {
        local.observe({ devices: [], routes: [] }, saved.managerId);
        reset();
        retryAt = Date.now() + 2000;
        return;
      }
      const live = local.observe(status, saved.managerId);
      checkOperator(saved, client, status);
      if (contactOnly && status.contactOnly && !status.contactOnly.includes(client.id)) {
        if (retiring) throw new Error("Connect did not confirm contact-only access.");
        retiring = true;
        await client.retireManagement(attemptSignal);
        if (!current()) return;
        dirty = true;
        continue;
      }
      // A slow or malformed unrelated envelope cannot delay a withdrawal.
      allowed = allowed.filter(r => live.has(r.id) && (!r.tetRouteId || live.has(r.tetRouteId)));
      cached = cached.filter(r => live.has(r.id) && (!r.tetRouteId || live.has(r.tetRouteId)));
      const liveKeepIds = new Set(allowed.map(r => r.id));
      update.prune([...allowed, ...cached.filter(r => !liveKeepIds.has(r.id))]);
      watchAllowed();
      if (dirty) continue;
      stun = status.stun;
      const list = await client.routes(status, saved.managerId);
      const pairs = people && await client.people(status, saved.managerId);
      if (!current()) return;
      const wanted = list.filter(route => route.service === "peer" ? peer : select(route, status)).filter(route => {
        if (contactOnly && route.service === "manage") return false;
        if (!["control", "offline"].includes(route.mode)) throw new Error("Unsupported route.");
        return local.allow(route);
      });
      const wantedIds = new Set(wanted.map(r => r.id));
      allowed = allowed.filter(r => wantedIds.has(r.id));
      cached = cached.filter(r => wantedIds.has(r.id));
      const wantedKeepIds = new Set(allowed.map(r => r.id));
      update.prune([...allowed, ...cached.filter(r => !wantedKeepIds.has(r.id))]);
      watchAllowed();
      if (reconcile) await reconcile(wanted);
      if (!current()) return;
      for (const route of status.routes ?? []) if (route.host === client.id && route.pending) {
        if (route.service === "peer" && !peerRetired(file, route.id)) continue;
        await client.retire(route.id);
        if (!current()) return;
      }
      if (!control) {
        const info = await client.attach(attemptSignal);
        if (!current()) return;
        if (info.instance !== status.instance) throw new Error("Connect installation changed.");
        const next = await attachControl(client.origin, info, {
          services, sessionManage: 1, peer, signal: attemptSignal, onchange: changed, onoffer: incoming, canOpen,
          onhint: id => onHint?.(id),
          onlost(code, source) {
            if (control !== source) return;
            if (code === 4003) reset();
            else suspend();
          },
          onwatch(list, source) {
            if (source !== control) return;
            requested = list;
            watchAllowed();
          },
        });
        if (!current()) return next.close();
        control = next;
        links?.connected(next.links ? client.origin : null);
        if (next.links) next.announce(links?.announced() ?? []);
        if (control.version !== status.version) dirty = true;
      }
      if (!control.active) throw new Error("Connect disconnected.");
      if (dirty) continue;
      checkBinding();
      const age = Date.now() - start;
      if ((version != null && !authorized()) || status.version == null ||
          (status.version === version && control.version !== version) || age < 0 || age >= 15000 ||
          performance.now() - started >= 15000) {
        throw new Error("Stale directory.");
      }
      // HTTP can overtake the matching control event. Do not renew the
      // lease or authorize a new channel until both snapshots agree.
      if (control.version !== status.version) { dirty = true; return; }
      version = status.version;
      checked = start;
      mono = started;
      if (!authorized()) throw new Error("Stale directory.");
      local.confirmed(wanted);
      // The supervisor confirms an update only after such a refresh.
      if (file && started - marked >= 60000) {
        marked = started;
        try { writeFileSync(file + ".connected", "", { mode: 0o600 }); } catch {}
      }
      allowed = wanted;
      cached = wanted.filter(r => r.web !== true && r.expires === undefined);
      retryAt = 0;
      const subscriptions = wanted.filter(r => r.side === "device" && ["storage", "browser"].includes(r.service)).map(r => r.id).sort();
      const subKey = subscriptions.join(",");
      if (subKey !== lastSubscribed) {
        lastSubscribed = subKey;
        control.subscribe(subscriptions);
      }
      // Keep the last confirmed key separation on channels that outlive Connect.
      vaulted = status.devices.find(d => d.id === saved.managerId).vaulted === true;
      try { local.saveGrants(status, wanted, vaulted); } catch {}
      update(wanted, control, { authorized, revoked, onOwnerBlock });
      if (people) {
        const active = pairs.filter(p => local.allow({ id: "person/" + p.id, host: client.id, device: p.peer.id }));
        people(active, client, authorized);
      }
      onStatus?.(status, client.id, wanted);
      watchAllowed();
      backoff = 500;
    }
  }
  function applyWithdrawals() {
    const keptAllowed = allowed.filter(r => !local.withdrawn(r));
    const keptCached = cached.filter(r => !local.withdrawn(r));
    if (keptAllowed.length === allowed.length && keptCached.length === cached.length) return;
    allowed = keptAllowed;
    cached = keptCached;
    const union = [...keptAllowed];
    const ids = new Set(union.map(r => r.id));
    for (const r of keptCached) if (!ids.has(r.id)) union.push(r);
    update.prune(union);
  }
  async function loadCachedGrants() {
    try {
      checkBinding();
      if (local.blocked(client.id) || local.blocked(saved.managerId)) return;
      const snapshot = local.loadCachedStatus();
      if (!snapshot) return;
      const list = await client.routes(snapshot.status, saved.managerId);
      if (stopped.aborted) return;
      cached = list.filter(route =>
        route.web !== true && route.expires === undefined &&
        !(contactOnly && route.service === "manage") &&
        (route.service === "peer" ? peer : select(route, snapshot.status)) &&
        !local.withdrawn(route));
      if (snapshot.vaulted) {
        vaulted = true;
        update.setOwnerBlock?.(onOwnerBlock);
      }
    } catch { /* Missing or unreadable cache simply waits for Connect. */ }
  }
  let directStarting = null;
  async function startDirect(explicitTargets) {
    if (!explicitTargets && directStarting) return directStarting;
    const starting = directStarting;
    const run = (async () => {
      // Two starts at once would each keep a listener, and only the last one would ever be closed.
      await starting?.catch(() => {});
      await loadCachedGrants();
      if (stopped.aborted) return [];
      if (!explicitTargets && (process.env.NOSTREKA_DIRECT_LISTEN === "0" || saved.directDisabled)) return [];
      if (directListener) {
        directListener.close();
        directListener = null;
      }
      const savedPort = explicitTargets ? 0 : local.loadDirectPort();
      const listener = await startDirectTcpListener({
        explicitTargets,
        preferredPort: savedPort,
        grants: () => {
          if (stopped.aborted) return [];
          try { checkBinding(); } catch { return []; }
          if (local.blocked(client.id) || local.blocked(saved.managerId)) return [];
          const source = allowed.length ? allowed : cached;
          return source.filter(r => r.side === "host" && r.web !== true && r.expires === undefined && !local.withdrawn(r));
        },
        attachCheck: (routeId, token) => update.hasAttachToken?.(routeId, token) ?? false,
        onAddressesChanged: addrs => update.setDirectAddresses?.(addrs),
        onIncoming: incoming => {
          if (stopped.aborted) return incoming.transport.close();
          try { checkLocal(); } catch { return incoming.transport.close(); }
          if (local.retired(incoming.route.id)) return incoming.transport.close();
          update.incomingDirect?.(incoming);
        },
      });
      if (stopped.aborted) {
        listener.close();
        return [];
      }
      directListener = listener;
      const addrs = listener.addresses();
      if (!explicitTargets && addrs[0]?.port && addrs[0].port !== savedPort) {
        try { local.saveDirectPort(addrs[0].port); } catch {}
      }
      update.setDirectAddresses?.(addrs);
      return addrs;
    })();
    if (!explicitTargets) directStarting = run;
    try {
      return await run;
    } finally {
      if (directStarting === run) directStarting = null;
    }
  }
  if (process.env.NOSTREKA_DIRECT_LISTEN !== "0" && !saved.directDisabled) {
    void startDirect().catch(() => {});
  }
  // Another process can unpair this computer, block a device or withdraw a grant while Connect is away.
  function checkLocal() {
    try {
      checkBinding();
      applyWithdrawals();
    } catch (error) {
      reset();
      throw error;
    }
  }
  function tick() {
    if (terminal) return Promise.reject(terminal);
    if (stopped.aborted) return;
    try { checkLocal(); } catch (error) { return Promise.reject(error); }
    const available = peerAvailable?.() ? 1 : undefined;
    if (peer !== available) reset();
    else if (version != null && !authorized()) suspend();
    peer = available;
    if (task || Date.now() < retryAt) return task;
    if (Date.now() - checked >= 6000 || performance.now() - mono >= 6000) dirty = true;
    if (!dirty) return;
    const attempt = generation;
    // Connect can take long to answer or never do. That must not delay a local withdrawal.
    const watching = setInterval(() => {
      if (stopped.aborted || attempt !== generation) return;
      try { checkLocal(); } catch { /* The next tick reports it. */ }
    }, 1000);
    const run = refresh().catch(error => {
      if (stopped.aborted || attempt !== generation) return;
      if ([401, 403].includes(error.status)) {
        reset();
        terminal = error;
      } else suspend();
      retryAt = Date.now() + backoff * (0.8 + Math.random() * 0.4);
      backoff = Math.min(30000, backoff * 2);
      throw error;
    }).finally(() => {
      clearInterval(watching);
      if (task === run) task = null;
    });
    task = run;
    return run;
  }
  return {
    // After an error the directory has already dropped what needs Connect. Only 401 and 403 end it.
    tick, reset, startDirect,
    directAddresses: () => directListener?.addresses() ?? [],
    notify(event) {
      return authorized() && !!control?.notify(event);
    },
    guidanceFor(spaceId) {
      if (!authorized()) return;
      const shares = allowed.filter(r => r.side === "host" && r.service === "guidance" &&
        r.guidance?.access === "use" && r.guidance.spaceId === spaceId &&
        r.guidance.homeEnvironmentId === saved.environmentId);
      const syncs = allowed.filter(r => r.side === "host" && r.service === "guidance" &&
        r.guidance?.access === "sync" && r.guidance.spaceId === "personal" &&
        r.guidance.homeEnvironmentId === saved.environmentId);
      const imports = allowed.filter(r => r.side === "host" && r.service === "guidance" &&
        r.guidance?.access === "import" && r.guidance.spaceId === "personal" &&
        r.guidance.homeEnvironmentId === saved.environmentId);
      return {
        host: client.id,
        grants: shares.map(({ id, device, guidance }) => ({ id, device, ...guidance })),
        syncGrants: syncs.map(({ id, device, guidance }) => ({ id, device, ...guidance })),
        importGrants: imports.map(({ id, device, guidance }) => ({ id, device, ...guidance })),
      };
    },
    close() {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      directListener?.close();
      directListener = null;
      unlink?.();
      links?.connected(null);
      reset();
      local.close();
    },
  };
}
