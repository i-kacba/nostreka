// SPDX-License-Identifier: MPL-2.0
//! The channels of an operator's grants, as `routes()` in `shared/routes.mjs`.
//! A descriptor is a permission. An operator listens once on control and
//! creates a per-grant channel only when a peer actually calls; it calls out
//! itself only for grants where it is the device (Tet guidance).

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use futures_util::future::BoxFuture;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::channel::{Channel, ChannelEvent, ChannelRoute};
use super::control::{Control, OpenOptions};
use super::direct_tcp::{DirectAddress, IncomingDirect};
use super::{Route, now_ms};

/// What serves confirmed channels. `open` binds one channel and resolves to
/// false to refuse it; afterwards `events` carries its traffic and its close.
pub trait Service: Send + Sync + 'static {
    fn open(
        &self,
        route: Route,
        channel: Channel,
        events: mpsc::UnboundedReceiver<ChannelEvent>,
        current: Current,
    ) -> BoxFuture<'static, bool>;

    /// The grant's channels went down; `removed` when the grant itself ended.
    fn down(&self, route: &Route, removed: bool);
}

/// `current()`: this session is open and its grant is unchanged.
#[derive(Clone)]
pub struct Current {
    routes: Weak<Inner>,
    id: String,
    serial: u64,
    session: Arc<AtomicBool>,
}

impl Current {
    pub fn get(&self) -> bool {
        self.session.load(Ordering::SeqCst)
            && self.routes.upgrade().is_some_and(|routes| {
                routes.state.lock().unwrap().active.get(&self.id).is_some_and(|entry| entry.serial == self.serial)
            })
    }
}

struct Session {
    active: Arc<AtomicBool>,
    channel: Option<Channel>,
}

struct Entry {
    route: Route,
    serial: u64,
    delay: u64,
    sessions: Vec<Session>,
    retry: Option<tokio::task::JoinHandle<()>>,
    expiry: Option<tokio::task::JoinHandle<()>>,
}

impl Entry {
    fn independent(&self) -> bool {
        self.sessions.iter().any(|s| s.channel.as_ref().is_some_and(Channel::independent))
    }
}

pub type OwnerBlock = Arc<dyn Fn(&Value) -> bool + Send + Sync>;

#[derive(Default)]
struct State {
    active: HashMap<String, Entry>,
    endpoint: Option<Control>,
    authorized: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
    revoked: Option<Arc<dyn Fn(&str) + Send + Sync>>,
    owner_block: Option<OwnerBlock>,
    direct_addresses: Vec<DirectAddress>,
    waiting: Vec<String>,
    connecting: usize,
}

struct Inner {
    service: Arc<dyn Service>,
    state: Mutex<State>,
    serials: AtomicU64,
}

#[derive(Clone)]
pub struct Routes(Arc<Inner>);

impl Routes {
    pub fn new(service: Arc<dyn Service>) -> Self {
        Self(Arc::new(Inner { service, state: Mutex::new(State::default()), serials: AtomicU64::new(0) }))
    }

    fn authorized(&self) -> bool {
        let authorized = self.0.state.lock().unwrap().authorized.clone();
        authorized.is_none_or(|f| f())
    }

    /// `update(list, control, { authorized, revoked, onOwnerBlock })`.
    ///
    /// An open direct channel of an installed device outlives Connect, so a new
    /// control socket or a computer that has not returned to it changes nothing.
    pub fn update(
        &self,
        list: Vec<Route>,
        control: Option<Control>,
        authorized: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
        revoked: Option<Arc<dyn Fn(&str) + Send + Sync>>,
        owner_block: Option<OwnerBlock>,
    ) {
        let mut downs = Vec::new();
        let mut outgoing = Vec::new();
        {
            let mut state = self.0.state.lock().unwrap();
            let replaced = match (&state.endpoint, &control) {
                (Some(a), Some(b)) => !a.same(b),
                (None, None) => false,
                _ => true,
            };
            state.endpoint = control;
            let wanted: HashMap<&str, &Route> = list.iter().map(|r| (r.id.as_str(), r)).collect();
            let ids: Vec<String> = state.active.keys().cloned().collect();
            for id in ids {
                match wanted.get(id.as_str()) {
                    None => downs.extend(self.detach(&mut state, &id, true)),
                    Some(route) => {
                        let entry = state.active.get_mut(&id).unwrap();
                        let changed = if entry.independent() {
                            entry.route.mode = route.mode.clone();
                            entry.route.stun = route.stun.clone();
                            **route != entry.route
                        } else {
                            replaced || **route != entry.route
                        };
                        if changed {
                            downs.extend(self.detach(&mut state, &id, false));
                            state.active.get_mut(&id).unwrap().route = (*route).clone();
                        }
                    }
                }
            }
            state.authorized = authorized;
            state.revoked = revoked;
            state.owner_block = owner_block;
            for route in list {
                if !state.active.contains_key(&route.id) {
                    let serial = self.0.serials.fetch_add(1, Ordering::SeqCst);
                    state.active.insert(
                        route.id.clone(),
                        Entry { route: route.clone(), serial, delay: 500, sessions: Vec::new(), retry: None, expiry: None },
                    );
                }
                let entry = state.active.get_mut(&route.id).unwrap();
                if let Some(expiry) = entry.expiry.take() {
                    expiry.abort();
                }
                if let Some(expires) = route.expires {
                    let routes = self.clone();
                    let id = route.id.clone();
                    let serial = entry.serial;
                    entry.expiry = Some(tokio::spawn(async move {
                        // Recheck the wall clock: a host can sleep or its clock can move.
                        loop {
                            let left = expires - now_ms();
                            if left <= 0 {
                                break;
                            }
                            tokio::time::sleep(Duration::from_millis(left.min(60_000) as u64)).await;
                        }
                        routes.expire(&id, serial);
                    }));
                }
                outgoing.push(route.id.clone());
            }
        }
        self.notify(downs);
        for id in outgoing {
            self.outgoing(&id);
        }
    }

    fn expire(&self, id: &str, serial: u64) {
        let (downs, revoked) = {
            let mut state = self.0.state.lock().unwrap();
            if state.active.get(id).is_none_or(|e| e.serial != serial) {
                return;
            }
            (self.detach(&mut state, id, true), state.revoked.clone())
        };
        self.notify(downs);
        if let Some(revoked) = revoked {
            revoked(id);
        }
    }

    /// `update.prune(list)`.
    pub fn prune(&self, keep: &[Route]) {
        let downs = {
            let mut state = self.0.state.lock().unwrap();
            let ids: Vec<String> =
                state.active.keys().filter(|id| !keep.iter().any(|r| &r.id == *id)).cloned().collect();
            ids.iter().flat_map(|id| self.detach(&mut state, id, true)).collect::<Vec<_>>()
        };
        self.notify(downs);
    }

    /// `update.pause({ removed: true })`: Connect is unavailable, which withdraws no
    /// grant. Returns the grants whose channels work without it.
    pub fn pause(&self) -> Vec<String> {
        let (kept, downs) = {
            let mut state = self.0.state.lock().unwrap();
            state.endpoint = None;
            let (kept, ended): (Vec<_>, Vec<_>) = state
                .active
                .iter()
                .map(|(id, entry)| (id.clone(), entry.independent()))
                .partition(|(_, independent)| *independent);
            let downs = ended.iter().flat_map(|(id, _)| self.detach(&mut state, id, true)).collect::<Vec<_>>();
            (kept.into_iter().map(|(id, _)| id).collect(), downs)
        };
        self.notify(downs);
        kept
    }

    /// Update the host's private direct TCP listener addresses and notify open
    /// installed host-side channels over their encrypted transport.
    pub fn set_direct_addresses(&self, addresses: Vec<DirectAddress>) {
        let channels: Vec<Channel> = {
            let mut state = self.0.state.lock().unwrap();
            if state.direct_addresses == addresses {
                return;
            }
            state.direct_addresses = addresses.clone();
            state
                .active
                .values()
                .filter(|e| e.route.side == "host" && e.route.installed())
                .flat_map(|e| e.sessions.iter().filter_map(|s| s.channel.clone()))
                .collect()
        };
        let msg = json!({ "type": "direct-addresses", "addresses": addresses });
        for channel in channels.into_iter().filter(|ch| ch.active() && ch.accepts_addresses()) {
            let msg = msg.clone();
            tokio::spawn(async move {
                let _ = channel.send(&msg).await;
            });
        }
    }

    pub fn set_owner_block(&self, owner_block: Option<OwnerBlock>) {
        self.0.state.lock().unwrap().owner_block = owner_block;
    }

    pub fn has_attach_token(&self, route_id: &str, token: &str) -> bool {
        self.attachable(route_id, token).is_some()
    }

    /// The live channel of a grant that issued `token`. `Channel::active` checks the
    /// directory lease through `authorized`, which takes the routes lock: release it first.
    fn attachable(&self, route_id: &str, token: &str) -> Option<Channel> {
        let channels: Vec<Channel> = {
            let state = self.0.state.lock().unwrap();
            state.active.get(route_id)?.sessions.iter().filter_map(|s| s.channel.clone()).collect()
        };
        channels.into_iter().find(|ch| ch.active() && ch.attach_token().as_deref() == Some(token))
    }

    /// Accept an authenticated incoming direct TCP connection (either `open` a new
    /// channel without Connect or `attach` to upgrade an existing live channel).
    pub fn incoming_direct(&self, incoming: IncomingDirect) {
        match incoming {
            IncomingDirect::Attach { route, kind, token, stream } => {
                if let Some(channel) = self.attachable(&route.id, &token) {
                    channel.attach_tcp(kind, stream);
                }
            }
            IncomingDirect::Open { route, kind, encrypt, decrypt, attach_token, peer_hello, stream } => {
                if route.side != "host" || !route.installed() {
                    return;
                }
                let (downs, serial, session) = {
                    let mut state = self.0.state.lock().unwrap();
                    let downs = if state.active.contains_key(&route.id) {
                        self.detach(&mut state, &route.id, false)
                    } else {
                        let serial = self.0.serials.fetch_add(1, Ordering::SeqCst);
                        state.active.insert(
                            route.id.clone(),
                            Entry { route: route.clone(), serial, delay: 500, sessions: Vec::new(), retry: None, expiry: None },
                        );
                        Vec::new()
                    };
                    let entry = state.active.get_mut(&route.id).unwrap();
                    entry.route = route.clone();
                    let session = Arc::new(AtomicBool::new(true));
                    entry.sessions.push(Session { active: session.clone(), channel: None });
                    (downs, entry.serial, session)
                };
                self.notify(downs);
                let current = Current {
                    routes: Arc::downgrade(&self.0),
                    id: route.id.clone(),
                    serial,
                    session: session.clone(),
                };
                let (events_tx, events) = mpsc::unbounded_channel();
                let channel = Channel::new_direct_tcp(
                    ChannelRoute {
                        id: route.id.clone(),
                        host: route.host.clone(),
                        device: route.device.clone(),
                        service: route.service.clone(),
                        secret: route.secret.clone(),
                        host_side: true,
                        stun: None,
                        brief: false,
                        direct: false,
                        expires: Arc::new(|| None),
                    },
                    kind,
                    encrypt,
                    decrypt,
                    attach_token,
                    &peer_hello,
                    stream,
                    events_tx,
                );
                let recorded = {
                    let mut state = self.0.state.lock().unwrap();
                    state
                        .active
                        .get_mut(&route.id)
                        .filter(|e| e.serial == serial)
                        .and_then(|entry| entry.sessions.iter_mut().find(|s| Arc::ptr_eq(&s.active, &session)))
                        .filter(|s| s.active.load(Ordering::SeqCst))
                        .map(|s| s.channel = Some(channel.clone()))
                        .is_some()
                };
                if !recorded {
                    channel.close();
                    return;
                }
                self.spawn_events(route.id.clone(), route, serial, session, current, channel, events);
            }
        }
    }

    /// `update.incoming(id, offer, control)`: a peer calls a grant this operator serves.
    pub async fn incoming(&self, id: &str, offer: u32, control: &Control) {
        let downs = {
            let mut state = self.0.state.lock().unwrap();
            let Some(entry) = state.active.get(id) else { return };
            if !state.endpoint.as_ref().is_some_and(|e| e.same(control))
                || !control.active()
                || entry.route.side != "host"
            {
                return;
            }
            if entry.route.web != Some(true) && entry.sessions.iter().any(|s| s.channel.is_some()) {
                self.detach(&mut state, id, false)
            } else {
                Vec::new()
            }
        };
        self.notify(downs);
        let _ = self.dial(id, Some(offer)).await;
    }

    /// Close every session of one grant. Returns the `down` notifications to send.
    fn detach(&self, state: &mut State, id: &str, removed: bool) -> Vec<(Route, bool)> {
        let Some(entry) = state.active.get_mut(id) else { return Vec::new() };
        if let Some(retry) = entry.retry.take() {
            retry.abort();
        }
        state.waiting.retain(|w| w != id);
        let entry = state.active.get_mut(id).unwrap();
        for session in entry.sessions.drain(..) {
            session.active.store(false, Ordering::SeqCst);
            if let Some(channel) = session.channel {
                channel.close();
            }
        }
        let route = entry.route.clone();
        if removed {
            if let Some(expiry) = entry.expiry.take() {
                expiry.abort();
            }
            state.active.remove(id);
        }
        vec![(route, removed)]
    }

    fn notify(&self, downs: Vec<(Route, bool)>) {
        for (route, removed) in downs {
            self.0.service.down(&route, removed);
        }
    }

    fn outgoing(&self, id: &str) {
        {
            let mut state = self.0.state.lock().unwrap();
            let Some(entry) = state.active.get(id) else { return };
            if entry.retry.is_some() || !entry.sessions.is_empty() {
                return;
            }
            if !state.endpoint.as_ref().is_some_and(Control::active)
                || entry.route.side == "host"
                || entry.route.mode != "control"
            {
                return;
            }
            if state.connecting >= 3 {
                if !state.waiting.iter().any(|w| w == id) {
                    state.waiting.push(id.to_owned());
                }
                return;
            }
            state.connecting += 1;
        }
        let routes = self.clone();
        let id = id.to_owned();
        tokio::spawn(async move {
            let _ = routes.dial(&id, None).await;
            let next = {
                let mut state = routes.0.state.lock().unwrap();
                state.connecting -= 1;
                (!state.waiting.is_empty()).then(|| state.waiting.remove(0))
            };
            if let Some(next) = next {
                routes.outgoing(&next);
            }
        });
    }

    async fn dial(&self, id: &str, offer: Option<u32>) -> Result<(), ()> {
        let (route, serial, control, session) = {
            let mut state = self.0.state.lock().unwrap();
            let authorized = state.authorized.clone().is_none_or(|f| f());
            let control = state.endpoint.clone();
            let Some(entry) = state.active.get_mut(id) else { return Err(()) };
            let route = entry.route.clone();
            let shared = route.side == "host" && route.web == Some(true);
            if !shared && !entry.sessions.is_empty() {
                return Ok(());
            }
            let Some(control) = control.filter(Control::active) else { return Err(()) };
            if route.mode != "control" || route.expires.is_some_and(|e| e <= now_ms()) || !authorized {
                return Err(());
            }
            let session = Arc::new(AtomicBool::new(true));
            entry.sessions.push(Session { active: session.clone(), channel: None });
            (route, entry.serial, control, session)
        };
        let current = Current { routes: Arc::downgrade(&self.0), id: id.to_owned(), serial, session: session.clone() };
        // Both relay and direct paths check the deadline before processing or
        // sending a frame, including on the device side of a tools grant.
        let guard = self.clone();
        let expires = route.expires;
        let options = OpenOptions {
            brief: false,
            direct: true,
            expires: Arc::new(move || if guard.authorized() { expires } else { Some(0) }),
        };
        let (events_tx, events) = mpsc::unbounded_channel();
        let channel = match control.open(&route, offer, options, events_tx) {
            Ok(channel) => channel,
            Err(_) => {
                self.lost(id, serial, &session, None, None, None);
                return Err(());
            }
        };
        // `if (!current()) channel.close()`: a detach while opening ends this session.
        let recorded = {
            let mut state = self.0.state.lock().unwrap();
            state
                .active
                .get_mut(id)
                .filter(|e| e.serial == serial)
                .and_then(|entry| entry.sessions.iter_mut().find(|s| Arc::ptr_eq(&s.active, &session)))
                .filter(|s| s.active.load(Ordering::SeqCst))
                .map(|s| s.channel = Some(channel.clone()))
                .is_some()
        };
        if !recorded {
            channel.close();
            return Err(());
        }
        self.spawn_events(id.to_owned(), route, serial, session, current, channel, events);
        Ok(())
    }

    fn spawn_events(
        &self,
        id: String,
        route: Route,
        serial: u64,
        session: Arc<AtomicBool>,
        current: Current,
        channel: Channel,
        mut events: mpsc::UnboundedReceiver<ChannelEvent>,
    ) {
        let routes = self.clone();
        let service = self.0.service.clone();
        tokio::spawn(async move {
            let (forward, receiver) = mpsc::unbounded_channel();
            let mut receiver = Some(receiver);
            while let Some(event) = events.recv().await {
                match event {
                    ChannelEvent::Open(reply) => {
                        let fresh = current.get()
                            && route.expires.is_none_or(|e| e > now_ms())
                            && (channel.independent() || routes.authorized());
                        let Some(receiver) = receiver.take().filter(|_| fresh) else {
                            let _ = reply.send(false);
                            channel.close();
                            continue;
                        };
                        // Spawn service.open so events keep pumping while device-side handlers (e.g. storage hello) exchange frames before resolving.
                        let routes = routes.clone();
                        let service = service.clone();
                        let route = route.clone();
                        let channel = channel.clone();
                        let current = current.clone();
                        let id = id.clone();
                        tokio::spawn(async move {
                            let bound = service.open(route.clone(), channel.clone(), receiver, current.clone()).await;
                            let accepted = bound && current.get();
                            if accepted {
                                routes.opened(&id, serial);
                                // Advertise this host's private addresses strictly inside the encrypted channel.
                                if route.side == "host" && route.installed() && channel.accepts_addresses() {
                                    let addrs = routes.0.state.lock().unwrap().direct_addresses.clone();
                                    if !addrs.is_empty() {
                                        let ch = channel.clone();
                                        tokio::spawn(async move {
                                            let _ = ch.send(&json!({ "type": "direct-addresses", "addresses": addrs })).await;
                                        });
                                    }
                                }
                            }
                            let _ = reply.send(accepted);
                        });
                    }
                    // As in shared/channel.mjs, address advertisements belong to the transport.
                    // A binary-only peer closes on any JSON forwarded to the service.
                    ChannelEvent::Message(value) if route.side == "device" && value["type"] == "direct-addresses"
                        && value["addresses"].is_array() => {}
                    ChannelEvent::Message(value) if route.side == "host" && value["type"] == "owner-block" => {
                        if !route.installed() || !current.get() || !channel.active() {
                            continue;
                        }
                        // The callback can prune this very channel. Release the routes lock first.
                        let apply = routes.0.state.lock().unwrap().owner_block.clone();
                        let block = &value["block"];
                        if apply.is_some_and(|apply| apply(block)) {
                            let _ = channel.send(&json!({ "type": "owner-blocked", "target": block["target"] })).await;
                        }
                    }
                    ChannelEvent::Closed { code, reason, retry_at } => {
                        let _ = forward.send(ChannelEvent::Closed { code, reason: reason.clone(), retry_at });
                        routes.lost(&id, serial, &session, Some(code), reason.as_deref(), retry_at);
                        return;
                    }
                    event => {
                        let _ = forward.send(event);
                    }
                }
            }
        });
    }

    fn opened(&self, id: &str, serial: u64) {
        if let Some(entry) = self.0.state.lock().unwrap().active.get_mut(id).filter(|e| e.serial == serial) {
            entry.delay = 500;
        }
    }

    fn lost(&self, id: &str, serial: u64, session: &Arc<AtomicBool>, code: Option<u16>, reason: Option<&str>, retry_at: Option<i64>) {
        let (downs, revoked, retry) = {
            let mut state = self.0.state.lock().unwrap();
            let current = session.load(Ordering::SeqCst)
                && state.active.get(id).is_some_and(|e| e.serial == serial);
            if !current {
                return;
            }
            if code == Some(4003) {
                let downs = self.detach(&mut state, id, true);
                (downs, state.revoked.clone(), None)
            } else {
                let entry = state.active.get_mut(id).unwrap();
                let shared = entry.route.side == "host" && entry.route.web == Some(true);
                if shared {
                    session.store(false, Ordering::SeqCst);
                    entry.sessions.retain(|s| !Arc::ptr_eq(&s.active, session));
                    let downs = if entry.sessions.is_empty() { vec![(entry.route.clone(), false)] } else { Vec::new() };
                    (downs, None, None)
                } else {
                    let passive = entry.route.side == "host";
                    let downs = self.detach(&mut state, id, false);
                    let endpoint_active = state.endpoint.as_ref().is_some_and(Control::active);
                    let retry = (!passive && reason != Some("upgrade_required") && endpoint_active).then(|| {
                        let entry = state.active.get_mut(id).unwrap();
                        let wait = (retry_at.unwrap_or(0) - now_ms()).max((entry.delay as f64 * (0.8 + rand_unit() * 0.4)) as i64);
                        entry.delay = (entry.delay * 2).min(8000);
                        wait.max(0) as u64
                    });
                    (downs, None, retry)
                }
            }
        };
        self.notify(downs);
        if let Some(revoked) = revoked {
            revoked(id);
        }
        if let Some(wait) = retry {
            let routes = self.clone();
            let task_id = id.to_owned();
            let handle = tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(wait)).await;
                if let Some(entry) = routes.0.state.lock().unwrap().active.get_mut(&task_id) {
                    entry.retry = None;
                }
                routes.outgoing(&task_id);
            });
            if let Some(entry) = self.0.state.lock().unwrap().active.get_mut(id) {
                entry.retry = Some(handle);
            }
        }
    }
}

fn rand_unit() -> f64 {
    let mut bytes = [0u8; 8];
    let _ = getrandom::fill(&mut bytes);
    (u64::from_le_bytes(bytes) >> 11) as f64 / (1u64 << 53) as f64
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connect::channel::{ChannelRoute, Link};
    use crate::connect::encode;
    use serde_json::json;
    use tokio::sync::oneshot;

    struct DummyLink;
    impl Link for DummyLink {
        fn alive(&self) -> bool { true }
        fn stop(&self, _code: u16, _reason: Option<&str>, _retry_at: Option<i64>) {}
        fn signal(&self, _data: String) {}
        fn forward(&self, _packet: Arc<Vec<u8>>) {}
        fn use_relay(&self, _want: bool) {}
    }

    struct HelloService;
    impl Service for HelloService {
        fn open(
            &self,
            _route: Route,
            _channel: Channel,
            mut events: mpsc::UnboundedReceiver<ChannelEvent>,
            _current: Current,
        ) -> BoxFuture<'static, bool> {
            Box::pin(async move {
                matches!(
                    events.recv().await,
                    Some(ChannelEvent::Message(v)) if v.get("ok") == Some(&json!(true))
                )
            })
        }

        fn down(&self, _route: &Route, _removed: bool) {}
    }

    fn session(side: &str, web: Option<bool>, expires: Option<i64>) -> (Routes, Channel, mpsc::UnboundedSender<ChannelEvent>) {
        let routes = Routes::new(Arc::new(HelloService));
        let route = Route {
            id: "route-storage-A".into(),
            host: "host-1".into(),
            device: "device-1".into(),
            service: "storage".into(),
            side: side.into(),
            web,
            desktop: None,
            session_manager: None,
            guidance: None,
            browser: None,
            tet_route_id: None,
            mode: "control".into(),
            origin: "https://connect.example".into(),
            stun: None,
            secret: encode(&[9u8; 32]),
            token: encode(&[8u8; 32]),
            expires,
            fleet_unlocked: false,
        };
        let serial = 1;
        let session = Arc::new(AtomicBool::new(true));
        let (tx, rx) = mpsc::unbounded_channel();
        let guard = routes.clone();
        let channel = Channel::new(
            ChannelRoute {
                id: route.id.clone(),
                host: route.host.clone(),
                device: route.device.clone(),
                service: route.service.clone(),
                secret: route.secret.clone(),
                host_side: side == "host",
                stun: None,
                brief: false,
                direct: false,
                // As in `dial`: the lease check takes the routes lock.
                expires: Arc::new(move || if guard.authorized() { None } else { Some(0) }),
            },
            encode(&[1u8; 16]),
            Arc::new(DummyLink),
            tx.clone(),
        );
        {
            let mut state = routes.0.state.lock().unwrap();
            state.active.insert(
                route.id.clone(),
                Entry {
                    route: route.clone(),
                    serial,
                    delay: 4000,
                    sessions: vec![Session { active: session.clone(), channel: Some(channel.clone()) }],
                    retry: None,
                    expiry: None,
                },
            );
        }
        let current = Current {
            routes: Arc::downgrade(&routes.0),
            id: route.id.clone(),
            serial,
            session: session.clone(),
        };
        routes.spawn_events(route.id.clone(), route, serial, session, current, channel.clone(), rx);
        (routes, channel, tx)
    }

    #[tokio::test]
    async fn only_installed_host_channels_handle_owner_blocks_before_service_messages() {
        for (web, expires, installed) in [(None, None, true), (Some(true), None, false), (None, Some(now_ms() + 60_000), false)] {
            let (routes, channel, tx) = session("host", web, expires);
            let (blocks, mut received) = mpsc::unbounded_channel();
            routes.0.state.lock().unwrap().owner_block = Some(Arc::new(move |block| {
                blocks.send(block.clone()).unwrap();
                false
            }));
            let (reply, result) = oneshot::channel();
            tx.send(ChannelEvent::Open(reply)).unwrap();
            let block = json!({ "target": "lost" });
            tx.send(ChannelEvent::Message(json!({ "type": "owner-block", "block": block }))).unwrap();
            tx.send(ChannelEvent::Message(json!({ "ok": true }))).unwrap();
            assert!(tokio::time::timeout(Duration::from_secs(2), result).await.unwrap().unwrap());
            assert_eq!(received.try_recv().ok(), installed.then_some(block));
            channel.close();
        }
    }

    /// Catches a channel check under the routes lock, which takes that lock again for the
    /// directory lease. It hung the listener when a device moved an open channel to direct TCP.
    #[tokio::test]
    async fn direct_attach_checks_leased_channels_without_relocking_routes() {
        let (routes, channel, _tx) = session("host", None, None);
        channel.connected(1, encode(&[2u8; 32]), false);
        let token = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if let Some(token) = channel.attach_token() {
                    break token;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let _peer = tokio::net::TcpStream::connect(listener.local_addr().unwrap()).await.unwrap();
        let (stream, _) = listener.accept().await.unwrap();
        let route = routes.0.state.lock().unwrap().active["route-storage-A"].route.clone();

        // A deadlock blocks its thread and any task that needs the same channel, so
        // wait outside the runtime.
        let (done, finished) = std::sync::mpsc::channel();
        let runtime = tokio::runtime::Handle::current();
        std::thread::spawn(move || {
            let _runtime = runtime.enter();
            let kind = crate::connect::direct_tcp::AddressKind::Lan;
            let found = routes.has_attach_token(&route.id, &token) && !routes.has_attach_token(&route.id, "other");
            routes.set_direct_addresses(vec![DirectAddress { host: "192.168.1.2".into(), port: 1, kind }]);
            routes.incoming_direct(IncomingDirect::Attach { route, kind, token, stream });
            let _ = done.send(found);
        });
        assert!(finished.recv_timeout(Duration::from_secs(5)).expect("the routes lock was taken twice"));
        channel.close();
    }

    // Catches regressions where Routes::dial awaited Service::open inline inside events.recv(),
    // deadlocking device-side storage channels that exchange `hello` before acknowledging open.
    #[tokio::test]
    async fn open_pumps_events_while_service_open_awaits_hello() {
        let (routes, channel, tx) = session("device", None, None);
        let (reply_tx, reply_rx) = oneshot::channel();
        tx.send(ChannelEvent::Open(reply_tx)).unwrap();
        // A host can advertise its listener before the first service reply.
        tx.send(ChannelEvent::Message(json!({ "type": "direct-addresses", "addresses": [] }))).unwrap();
        tx.send(ChannelEvent::Message(json!({ "id": 1, "ok": true }))).unwrap();

        let accepted = tokio::time::timeout(Duration::from_secs(2), reply_rx).await.unwrap().unwrap();
        assert!(accepted);
        assert_eq!(routes.0.state.lock().unwrap().active["route-storage-A"].delay, 500);
        channel.close();
    }
}
