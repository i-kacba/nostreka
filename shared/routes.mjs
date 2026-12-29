// SPDX-License-Identifier: MPL-2.0
import { connectRoute } from "./transport.mjs";
import { directTcpChannel } from "./channel.mjs";
import { dialDirectAttach, dialDirectOpen } from "./direct-tcp.mjs";

const PATH_RANK = { lan: 4, tailnet: 3, direct: 2, relay: 1 };

// A descriptor is a permission. In v2 an operator listens once on control
// and creates a per-grant channel only when a peer actually calls.
export function routes(open, down, { direct } = {}) {
  const active = new Map();
  let endpoint, authorized, revoked, onOwnerBlock;
  let directAddresses = [];
  const waiting = new Set();
  let connecting = 0;
  function closeSession(entry, session, error = new Error("Service disconnected.")) {
    if (!session.active) return false;
    session.active = false;
    entry.sessions.delete(session);
    const channel = session.channel;
    session.channel = null;
    session.opening?.reject(error);
    session.opening = null;
    channel?.close();
    return true;
  }
  // An open direct channel of an installed device outlives Connect.
  const independent = entry => [...entry.sessions].some(session => session.channel?.independent);
  function detach(entry, removed, error = new Error("Service disconnected.")) {
    clearTimeout(entry.retry);
    waiting.delete(entry);
    entry.retry = null;
    for (const session of [...entry.sessions]) closeSession(entry, session, error);
    if (removed) {
      clearTimeout(entry.expiry);
      active.delete(entry.route.id);
    }
    if (!entry.parked || removed) down(entry.route, removed, error);
  }

  function hasDirectCandidates(route) {
    return route.side === "device" && route.web !== true && route.expires === undefined &&
      (direct?.addressesFor?.(route.host)?.length ?? 0) > 0;
  }

  function outgoing(entry) {
    const { route } = entry;
    if (entry.parked || entry.retry || entry.sessions.size) return;
    if (route.side === "host") return;
    const canConnect = endpoint?.active && route.mode === "control";
    if (!canConnect && !hasDirectCandidates(route)) return;
    if (connecting >= 3) { waiting.add(entry); return; }
    connecting++;
    void dial(entry).catch(() => {}).finally(() => {
      connecting--;
      const next = waiting.values().next().value;
      if (next) { waiting.delete(next); outgoing(next); }
    });
  }

  async function tryDirectOpen(route, candidates) {
    const viewer = route.service === "browser" && route.side === "device";
    const clientHello = { hello: "device", window: 32, bulk: true, ...(viewer && { imageWindow: 64 }) };
    for (const addr of candidates) {
      try {
        const result = await dialDirectOpen(addr, route, clientHello);
        return { addr, result };
      } catch { /* Try next candidate. */ }
    }
    return null;
  }

  async function probeUpgrade(entry) {
    if (!direct || entry.upgrading || entry.route.side !== "device" || entry.route.web === true || entry.route.expires !== undefined) return;
    const session = [...entry.sessions].find(s => s.active && s.channel?.active && s.channel.attachToken);
    if (!session) return;
    const currentRank = PATH_RANK[session.channel.path] ?? 0;
    const candidates = (direct.addressesFor?.(entry.route.host) ?? [])
      .filter(addr => (PATH_RANK[addr.kind] ?? 0) > currentRank);
    if (!candidates.length) return;
    entry.upgrading = true;
    try {
      for (const addr of candidates) {
        if (!session.active || !session.channel?.active) return;
        if ((PATH_RANK[session.channel.path] ?? 0) >= (PATH_RANK[addr.kind] ?? 0)) return;
        const token = session.channel.attachToken;
        if (!token) return;
        try {
          const { transport, addresses } = await dialDirectAttach(addr, entry.route, token);
          if (!session.active || !session.channel?.active || !session.channel.attachTcp(transport, addr.kind)) {
            transport.close();
            continue;
          }
          direct.onWorked?.(entry.route.host, addr);
          if (addresses.length) direct.onLearnedAddresses?.(entry.route.host, addresses);
          return;
        } catch { /* Try next candidate. */ }
      }
    } finally {
      entry.upgrading = false;
    }
  }

  async function dial(entry, offer) {
    const { route } = entry;
    const shared = route.side === "host" && route.web === true;
    if (!shared && entry.sessions.size) return entry.sessions.values().next().value.opening?.promise;
    const canConnect = !!(endpoint?.active && route.mode === "control" && authorized());
    const candidates = !offer && route.side === "device" && route.web !== true && route.expires === undefined
      ? (direct?.addressesFor?.(route.host) ?? [])
      : [];
    if ((!canConnect && !candidates.length) || route.expires <= Date.now()) {
      throw new Error("Service offline.");
    }
    const ready = Promise.withResolvers();
    ready.promise.catch(() => {});
    const session = { channel: null, opening: ready, active: true };
    entry.sessions.add(session);
    const current = () => session.active && active.get(route.id) === entry;
    const passive = route.side === "host";
    function lost(code, reason, retryAt) {
      if (!current()) return;
      direct?.onPathChanged?.(route.id, null);
      const errors = {
        relay_limited: [429, "Relay limit reached. Try a direct connection on another network."],
        upgrade_required: [426, "Update Nostreka here and on the connected computer."],
        expired: [503, "Reconnect to renew access."],
        overloaded: [503, "Connect is busy. Try again shortly."],
        offline: [503, "The selected computer is offline."],
      };
      const [status, message] = Object.hasOwn(errors, reason) ? errors[reason] : [503, "Service disconnected."];
      const error = Object.assign(new Error(message), { status, reason, retryAt });
      if (code === 4003) {
        detach(entry, true, error);
        return revoked?.(route.id);
      }
      if (shared) {
        closeSession(entry, session, error);
        if (!entry.sessions.size) down(entry.route, false);
        return;
      }
      detach(entry, false, error);
      const canRetry = !passive && !entry.parked && reason !== "upgrade_required" &&
        ((endpoint && endpoint.active) || hasDirectCandidates(route));
      if (!canRetry) return;
      entry.retry = setTimeout(() => {
        entry.retry = null;
        outgoing(entry);
      }, Math.max((retryAt || 0) - Date.now(), entry.delay * (0.8 + Math.random() * 0.4)));
      entry.delay = Math.min(8000, entry.delay * 2);
    }
    try {
      // Try direct LAN/tailnet TCP first (immediately beside or without Connect).
      if (candidates.length) {
        const directHit = await tryDirectOpen(route, candidates);
        if (!current()) {
          directHit?.result.transport.close();
          throw new Error("Service disconnected.");
        }
        if (directHit) {
          const { addr, result } = directHit;
          direct?.onWorked?.(route.host, addr);
          if (result.addresses.length) direct?.onLearnedAddresses?.(route.host, result.addresses);
          const channel = session.channel = directTcpChannel(route, {
            encrypt: result.encrypt,
            decrypt: result.decrypt,
            attachToken: result.attachToken,
            peerHello: result.peerHello,
            transport: result.transport,
            kind: addr.kind,
            onpath: path => { if (current()) direct?.onPathChanged?.(route.id, path); },
            onDirectAddresses: addrs => {
              if (!current()) return;
              direct?.onLearnedAddresses?.(route.host, addrs);
              void probeUpgrade(entry);
            },
            async onopen(channel) {
              if (!current() || route.expires <= Date.now()) return channel.close();
              direct?.onPathChanged?.(route.id, channel.path);
              await open(route, channel, () => current() && channel.active !== false);
              if (!current()) return;
              entry.delay = 500;
              ready.resolve();
              session.opening = null;
              void probeUpgrade(entry);
            },
            onclose: lost,
          });
          if (!current()) channel.close();
          return ready.promise;
        }
      }
      if (!canConnect) throw new Error("Service offline.");
      const { RTCPeerConnection } = await import("werift");
      if (!current() || !authorized()) throw new Error("Service disconnected.");
      // Both relay and direct paths check the deadline before processing
      // or sending a frame, including on the device side of a tools grant.
      const guarded = { ...route, get expires() { return authorized() ? route.expires : 0; } };
      const channel = session.channel = connectRoute(guarded, {
        control: endpoint, offer, Peer: RTCPeerConnection, brief: route.brief,
        onpath: path => {
          if (!current()) return;
          direct?.onPathChanged?.(route.id, path);
        },
        onDirectAddresses: addrs => {
          if (!current()) return;
          direct?.onLearnedAddresses?.(route.host, addrs);
          void probeUpgrade(entry);
        },
        async onopen(channel) {
          if (!current() || route.expires <= Date.now() || !authorized()) return channel.close();
          if (route.side === "host" && route.web !== true && route.expires === undefined) {
            channel.onOwnerBlock = block => current() && channel.active && onOwnerBlock?.(block);
          }
          await open(route, channel, () => current() && channel.active !== false);
          if (!current()) return;
          if (route.side === "host" && route.web !== true && route.expires === undefined && channel.acceptsAddresses && directAddresses.length) {
            void channel.send({ type: "direct-addresses", addresses: directAddresses }).catch(() => {});
          }
          entry.delay = 500;
          ready.resolve();
          session.opening = null;
          if (!passive) void probeUpgrade(entry);
        },
        onclose: lost,
      });
      if (!current()) channel.close();
    } catch (error) {
      lost();
      throw error;
    }
    // An operator accepts immediately. Its handler binds after key confirmation.
    if (!passive) return ready.promise;
  }

  function update(list, control, policy = {}) {
    onOwnerBlock = policy.onOwnerBlock;
    const wanted = new Map(list.map(r => [r.id, r]));
    const replaced = endpoint !== control;
    endpoint = control;
    for (const [id, entry] of active) {
      const route = wanted.get(id);
      const kept = route && independent(entry);
      if (!route) detach(entry, true);
      // The other computer may return to Connect later. Its direct channel doesn't wait for that.
      else if (!kept && (replaced || route.mode !== entry.route.mode || route.stun !== entry.route.stun) ||
          route.token !== entry.route.token || route.secret !== entry.route.secret ||
          route.expires !== entry.route.expires ||
          route.service !== entry.route.service || route.device !== entry.route.device ||
          route.host !== entry.route.host || route.side !== entry.route.side ||
          route.web !== entry.route.web || route.desktop !== entry.route.desktop ||
          route.origin !== entry.route.origin ||
          route.sessionManager !== entry.route.sessionManager ||
          route.backupWriter !== entry.route.backupWriter || route.tetRouteId !== entry.route.tetRouteId ||
          route.browser?.scope !== "owner" && route.browser?.generation !== entry.route.browser?.generation ||
          JSON.stringify(route.guidance) !== JSON.stringify(entry.route.guidance)) {
        entry.parked = false;
        detach(entry, false);
        entry.route = route;
      } else if (kept || route.browser?.scope === "owner") {
        // Another default Browser changes only the next hello. The person's open tabs stay connected.
        entry.route = route;
      }
    }
    authorized = policy.authorized ?? (() => true);
    revoked = policy.revoked;
    for (const route of list) {
      let entry = active.get(route.id);
      if (!entry) {
        entry = { route, delay: 500, sessions: new Set() };
        active.set(route.id, entry);
      }
      clearTimeout(entry.expiry);
      if (route.expires !== undefined) {
        function expire() {
          if (active.get(route.id) !== entry) return;
          const left = route.expires - Date.now();
          if (left > 0) entry.expiry = setTimeout(expire, Math.min(2147483647, left));
          else {
            detach(entry, true);
            revoked?.(route.id);
          }
        }
        expire();
      }
      if (active.get(route.id) === entry) outgoing(entry);
    }
  }
  update.setDirectAddresses = addrs => {
    directAddresses = Array.isArray(addrs) ? addrs.slice() : [];
    for (const entry of active.values()) {
      if (entry.route.side !== "host" || entry.route.web === true || entry.route.expires !== undefined) continue;
      for (const session of entry.sessions) {
        if (session.channel?.active && session.channel.acceptsAddresses) {
          void session.channel.send({ type: "direct-addresses", addresses: directAddresses }).catch(() => {});
        }
      }
    }
  };
  update.setOwnerBlock = fn => { onOwnerBlock = fn; };
  update.hasAttachToken = (routeId, token) => {
    const entry = active.get(routeId);
    if (!entry) return false;
    return [...entry.sessions].some(s => s.channel?.active && s.channel.attachToken === token);
  };
  update.incomingDirect = incoming => {
    if (incoming.mode === "attach") {
      const entry = active.get(incoming.route.id);
      const session = entry && [...entry.sessions].find(s => s.channel?.active && s.channel.attachToken === incoming.token);
      if (!session || !session.channel.attachTcp(incoming.transport, incoming.kind)) {
        incoming.transport.close();
      }
      return;
    }
    if (incoming.mode !== "open") return incoming.transport.close();
    const { route } = incoming;
    if (route.side !== "host" || route.web === true || route.expires !== undefined) return incoming.transport.close();
    let entry = active.get(route.id);
    if (!entry) {
      entry = { route, delay: 500, sessions: new Set() };
      active.set(route.id, entry);
    } else {
      entry.route = route;
      if ([...entry.sessions].some(s => s.channel)) detach(entry, false);
    }
    const session = { channel: null, opening: null, active: true };
    entry.sessions.add(session);
    const current = () => session.active && active.get(route.id) === entry;
    const channel = session.channel = directTcpChannel(route, {
      encrypt: incoming.encrypt,
      decrypt: incoming.decrypt,
      attachToken: incoming.attachToken,
      peerHello: incoming.peerHello,
      transport: incoming.transport,
      kind: incoming.kind,
      async onopen(ch) {
        if (!current() || route.expires <= Date.now()) return ch.close();
        ch.onOwnerBlock = block => current() && ch.active && onOwnerBlock?.(block);
        await open(route, ch, () => current() && ch.active !== false);
        if (!current()) return;
        if (directAddresses.length) {
          void ch.send({ type: "direct-addresses", addresses: directAddresses }).catch(() => {});
        }
        entry.delay = 500;
      },
      onclose() {
        if (!current()) return;
        detach(entry, false, new Error("Service disconnected."));
      },
    });
    if (!current()) channel.close();
  };
  update.path = id => {
    const entry = active.get(id);
    if (!entry) return null;
    for (const s of entry.sessions) if (s.channel?.active) return s.channel.path ?? null;
    return null;
  };
  update.probeBetterPaths = hostId => {
    for (const entry of active.values()) {
      if (hostId && entry.route.host !== hostId) continue;
      if (entry.sessions.size) void probeUpgrade(entry);
      else if (!entry.parked) outgoing(entry);
    }
  };
  update.dropDirectTcp = hostId => {
    for (const entry of active.values()) {
      if (entry.route.host !== hostId) continue;
      for (const s of [...entry.sessions]) {
        if (s.channel && (s.channel.path === "lan" || s.channel.path === "tailnet")) {
          s.channel.close();
        }
      }
    }
  };
  update.incoming = async (id, offer, control) => {
    const entry = active.get(id);
    if (!entry || !offer || control !== endpoint || !control.active || entry.route.side !== "host") return;
    if (entry.route.web !== true && [...entry.sessions].some(s => s.channel)) detach(entry, false);
    return dial(entry, offer);
  };
  // Connect is unavailable. That withdraws no grant, so channels that work without it stay.
  update.pause = ({ removed = false, all = false } = {}) => {
    endpoint = null;
    for (const entry of [...active.values()]) {
      if (!all && independent(entry)) continue;
      entry.parked = false;
      detach(entry, removed);
    }
  };
  update.blockDevice = async (block, hosts) => {
    const channels = new Map();
    for (const { route, sessions } of active.values()) {
      if (route.side !== "device" || !hosts.includes(route.host) || channels.has(route.host)) continue;
      const channel = [...sessions].find(s => s.channel?.independent)?.channel;
      if (channel) channels.set(route.host, channel);
    }
    return (await Promise.all([...channels].map(async ([host, channel]) =>
      await channel.blockDevice(block) && host))).filter(Boolean);
  };
  update.independent = id => active.has(id) && independent(active.get(id));
  update.prune = list => {
    const ids = new Set(list.map(r => r.id));
    for (const [id, entry] of active) if (!ids.has(id)) detach(entry, true);
  };
  // A closed channel can open again while Connect reaches the other computer or direct addresses exist.
  update.canPark = id => {
    const entry = active.get(id);
    return !!(entry && ((endpoint && entry.route.mode === "control") || hasDirectCandidates(entry.route)));
  };
  update.park = id => {
    const entry = active.get(id);
    if (update.canPark(id)) {
      entry.parked = true;
      detach(entry, false);
      return true;
    }
    return false;
  };
  update.acquire = async id => {
    const entry = active.get(id);
    if (!entry || entry.route.side !== "device" ||
        (entry.route.mode === "offline" && !independent(entry) && !hasDirectCandidates(entry.route))) {
      throw new Error("Service offline.");
    }
    entry.parked = false;
    waiting.delete(entry);
    clearTimeout(entry.retry);
    entry.retry = null;
    return dial(entry);
  };
  return update;
}
