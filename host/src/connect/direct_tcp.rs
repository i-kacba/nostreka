// SPDX-License-Identifier: MPL-2.0
//! Direct encrypted TCP listener and dialer for LAN and tailnet (`nostreka/direct/1`).
//!
//! - Binds only private unicast addresses (RFC 1918 LAN, RFC 6598 100.64/10 tailnet,
//!   and RFC 4193 fc00::/7 private IPv6). Never binds public addresses or exposes the
//!   Seszat API.
//! - Pre-authentication limits cap global concurrent handshakes, per-IP concurrency
//!   and attempt rate, frame size, and handshake duration.
//! - Handshake (`NSD1`) reveals no stable grant/host/device identifier in the clear:
//!   the client sends a fresh nonce, an ephemeral P-256 public key, and a keyed HMAC
//!   lookup tag. Both sides derive forward-secret directional AES-256-GCM keys via
//!   ephemeral ECDH + grant secret.

use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use p256::elliptic_curve::sec1::ToEncodedPoint;
use p256::{PublicKey, SecretKey};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::Sha256;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Semaphore, mpsc};

use super::{Route, Stop, decode, encode};

type HmacSha256 = Hmac<Sha256>;

pub const MAGIC: &[u8; 4] = b"NSD1";
pub const HELLO_LEN: usize = 4 + 32 + 65 + 32; // 133 bytes
pub const MAX_MODE_FRAME: usize = 4096;
pub const MAX_PACKET_FRAME: usize = 65_536;
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
pub const MAX_UNAUTH_GLOBAL: usize = 32;
pub const MAX_UNAUTH_PER_IP: usize = 4;
pub const RATE_WINDOW: Duration = Duration::from_secs(10);
pub const MAX_ATTEMPTS_PER_WINDOW: usize = 12;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AddressKind {
    Lan,
    Tailnet,
}

impl AddressKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Lan => "lan",
            Self::Tailnet => "tailnet",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DirectAddress {
    pub host: String,
    pub port: u16,
    pub kind: AddressKind,
}

/// Classify an IP address as private LAN or tailnet. Public, loopback,
/// link-local, multicast and unspecified addresses return `None`.
pub fn classify_private_ip(ip: IpAddr) -> Option<AddressKind> {
    match ip {
        IpAddr::V4(v4) => classify_private_v4(v4),
        IpAddr::V6(v6) => classify_private_v6(v6),
    }
}

fn classify_private_v4(v4: Ipv4Addr) -> Option<AddressKind> {
    if v4.is_loopback() || v4.is_link_local() || v4.is_unspecified() || v4.is_broadcast() || v4.is_multicast() {
        return None;
    }
    let o = v4.octets();
    // RFC 6598 CGNAT (100.64.0.0/10) — used by Tailscale tailnets.
    if o[0] == 100 && (o[1] & 0xC0) == 64 {
        return Some(AddressKind::Tailnet);
    }
    // RFC 1918 private LAN (10/8, 172.16/12, 192.168/16).
    if v4.is_private() {
        return Some(AddressKind::Lan);
    }
    None
}

fn classify_private_v6(v6: Ipv6Addr) -> Option<AddressKind> {
    if v6.is_loopback() || v6.is_unspecified() || v6.is_multicast() {
        return None;
    }
    let seg = v6.segments();
    // Link-local fe80::/10 is not routable without interface scope.
    if (seg[0] & 0xffc0) == 0xfe80 {
        return None;
    }
    // RFC 4193 Unique Local Address (fc00::/7).
    if (seg[0] & 0xfe00) == 0xfc00 {
        // Tailscale IPv6 ULA prefix fd7a:115c:a1e0::/48.
        if seg[0] == 0xfd7a && seg[1] == 0x115c && seg[2] == 0xa1e0 {
            return Some(AddressKind::Tailnet);
        }
        return Some(AddressKind::Lan);
    }
    None
}

/// Enumerate active non-loopback private interface addresses on this machine.
#[cfg(unix)]
pub fn list_private_ips() -> Vec<(IpAddr, AddressKind)> {
    let mut result = Vec::new();
    let mut ifaddrs: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: getifaddrs allocates a linked list freed by freeifaddrs below.
    if unsafe { libc::getifaddrs(&mut ifaddrs) } != 0 || ifaddrs.is_null() {
        return result;
    }
    let mut cur = ifaddrs;
    while !cur.is_null() {
        // SAFETY: cur is a valid node in the getifaddrs list.
        let ifa = unsafe { &*cur };
        cur = ifa.ifa_next;
        let flags = ifa.ifa_flags as i32;
        if (flags & libc::IFF_UP) == 0 || (flags & libc::IFF_LOOPBACK) != 0 || ifa.ifa_addr.is_null() {
            continue;
        }
        // SAFETY: ifa_addr is non-null and its sa_family tells us which sockaddr layout it holds.
        let family = unsafe { (*ifa.ifa_addr).sa_family as i32 };
        let ip = match family {
            libc::AF_INET => {
                let sin = unsafe { &*(ifa.ifa_addr as *const libc::sockaddr_in) };
                IpAddr::V4(Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr)))
            }
            libc::AF_INET6 => {
                let sin6 = unsafe { &*(ifa.ifa_addr as *const libc::sockaddr_in6) };
                IpAddr::V6(Ipv6Addr::from(sin6.sin6_addr.s6_addr))
            }
            _ => continue,
        };
        if let Some(kind) = classify_private_ip(ip) {
            result.push((ip, kind));
        }
    }
    // SAFETY: ifaddrs came from getifaddrs.
    unsafe { libc::freeifaddrs(ifaddrs) };
    // Sort: LAN before Tailnet, IPv4 before IPv6, then lexicographically.
    result.sort_by_key(|(ip, kind)| {
        let kind_rank = match kind {
            AddressKind::Lan => 0u8,
            AddressKind::Tailnet => 1u8,
        };
        let family_rank = match ip {
            IpAddr::V4(_) => 0u8,
            IpAddr::V6(_) => 1u8,
        };
        (kind_rank, family_rank, ip.to_string())
    });
    result.dedup();
    result
}

#[cfg(not(unix))]
pub fn list_private_ips() -> Vec<(IpAddr, AddressKind)> {
    Vec::new()
}

pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut buf = [0u8; N];
    getrandom::fill(&mut buf).expect("os rng");
    buf
}

pub fn generate_ephemeral_keypair() -> (SecretKey, Vec<u8>) {
    let secret = loop {
        let raw = random_bytes::<32>();
        if let Ok(key) = SecretKey::from_slice(&raw) {
            break key;
        }
    };
    let public = secret.public_key().to_encoded_point(false).as_bytes().to_vec();
    (secret, public)
}

pub fn compute_lookup_tag(secret_bytes: &[u8], client_nonce: &[u8; 32], client_eph_pub: &[u8]) -> [u8; 32] {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(secret_bytes).expect("hmac key");
    mac.update(b"nostreka/direct/1/tag");
    mac.update(client_nonce);
    mac.update(client_eph_pub);
    let mut out = [0u8; 32];
    out.copy_from_slice(&mac.finalize().into_bytes());
    out
}

fn verify_lookup_tag(secret_bytes: &[u8], client_nonce: &[u8; 32], client_eph_pub: &[u8], tag: &[u8; 32]) -> bool {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(secret_bytes).expect("hmac key");
    mac.update(b"nostreka/direct/1/tag");
    mac.update(client_nonce);
    mac.update(client_eph_pub);
    mac.verify_slice(tag).is_ok()
}

fn compute_confirm(key_bytes: &[u8; 32], label: &[u8], client_nonce: &[u8; 32], server_nonce: &[u8; 32]) -> [u8; 32] {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(key_bytes).expect("hmac key");
    mac.update(label);
    mac.update(client_nonce);
    mac.update(server_nonce);
    let mut out = [0u8; 32];
    out.copy_from_slice(&mac.finalize().into_bytes());
    out
}

pub struct DerivedKeys {
    pub host_key_bytes: [u8; 32],
    pub device_key_bytes: [u8; 32],
    pub host_cipher: Aes256Gcm,
    pub device_cipher: Aes256Gcm,
    pub attach_token: String,
    pub server_confirm: [u8; 32],
    pub client_confirm: [u8; 32],
}

pub fn derive_direct_keys(
    route: &Route,
    own_eph_secret: &SecretKey,
    peer_eph_pub: &[u8],
    server_nonce: &[u8; 32],
    client_nonce: &[u8; 32],
    server_eph_pub: &[u8],
    client_eph_pub: &[u8],
) -> Option<DerivedKeys> {
    let peer_pub = PublicKey::from_sec1_bytes(peer_eph_pub).ok()?;
    let shared = p256::ecdh::diffie_hellman(own_eph_secret.to_nonzero_scalar(), peer_pub.as_affine());
    let secret = decode(&route.secret)?;
    let salt = decode(&route.id)?;
    let mut ikm = Vec::with_capacity(secret.len() + 32);
    ikm.extend_from_slice(&secret);
    ikm.extend_from_slice(shared.raw_secret_bytes());
    let hk = Hkdf::<Sha256>::new(Some(&salt), &ikm);

    let expand = |sender: &str| -> Option<[u8; 32]> {
        let info = serde_json::to_vec(&json!([
            "nostreka/direct/1",
            route.id,
            route.host,
            route.device,
            route.service,
            encode(server_nonce),
            encode(client_nonce),
            encode(server_eph_pub),
            encode(client_eph_pub),
            sender,
        ]))
        .ok()?;
        let mut okm = [0u8; 32];
        hk.expand(&info, &mut okm).ok()?;
        Some(okm)
    };
    let host_key_bytes = expand("host")?;
    let device_key_bytes = expand("device")?;
    let attach_bytes = expand("attach-token")?;
    let host_cipher = Aes256Gcm::new_from_slice(&host_key_bytes).ok()?;
    let device_cipher = Aes256Gcm::new_from_slice(&device_key_bytes).ok()?;
    let server_confirm = compute_confirm(&host_key_bytes, b"nostreka/direct/1/server-confirm", client_nonce, server_nonce);
    let client_confirm = compute_confirm(&device_key_bytes, b"nostreka/direct/1/client-confirm", client_nonce, server_nonce);
    Some(DerivedKeys {
        host_key_bytes,
        device_key_bytes,
        host_cipher,
        device_cipher,
        attach_token: encode(&attach_bytes),
        server_confirm,
        client_confirm,
    })
}

async fn write_frame(stream: &mut TcpStream, data: &[u8]) -> std::io::Result<()> {
    let len = data.len() as u32;
    stream.write_all(&len.to_be_bytes()).await?;
    stream.write_all(data).await?;
    stream.flush().await
}

async fn read_frame(stream: &mut TcpStream, max_len: usize) -> std::io::Result<Vec<u8>> {
    let mut len_buf = [0u8; 4];
    stream.read_exact(&mut len_buf).await?;
    let len = u32::from_be_bytes(len_buf) as usize;
    if len == 0 || len > max_len {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "invalid frame length"));
    }
    let mut buf = vec![0u8; len];
    stream.read_exact(&mut buf).await?;
    Ok(buf)
}

/// A live framed TCP transport carrying raw channel packets in both directions.
pub struct TcpTransport {
    pub tx: mpsc::UnboundedSender<Arc<Vec<u8>>>,
    pub cancel: Arc<Stop>,
    pub kind: AddressKind,
}

impl TcpTransport {
    /// Spawn reader/writer tasks for an authenticated TCP stream.
    /// `on_packet` is invoked for each incoming framed packet; `on_close` once on EOF/error
    /// with this transport's unique `cancel` token.
    pub fn spawn(
        stream: TcpStream,
        kind: AddressKind,
        on_packet: impl Fn(Vec<u8>) + Send + 'static,
        on_close: impl FnOnce(Arc<Stop>) + Send + 'static,
    ) -> Self {
        let _ = stream.set_nodelay(true);
        let (mut reader, mut writer) = stream.into_split();
        let (tx, mut rx) = mpsc::unbounded_channel::<Arc<Vec<u8>>>();
        let cancel = Stop::new();

        let write_cancel = cancel.clone();
        tokio::spawn(async move {
            loop {
                let packet = tokio::select! {
                    pkt = rx.recv() => match pkt { Some(p) => p, None => break },
                    _ = write_cancel.wait() => break,
                };
                if packet.len() > MAX_PACKET_FRAME {
                    break;
                }
                let len = (packet.len() as u32).to_be_bytes();
                if writer.write_all(&len).await.is_err() || writer.write_all(&packet).await.is_err() {
                    break;
                }
            }
            let _ = writer.shutdown().await;
            write_cancel.stop();
        });

        let read_cancel = cancel.clone();
        tokio::spawn(async move {
            let mut len_buf = [0u8; 4];
            loop {
                let read = tokio::select! {
                    res = reader.read_exact(&mut len_buf) => res,
                    _ = read_cancel.wait() => break,
                };
                if read.is_err() {
                    break;
                }
                let len = u32::from_be_bytes(len_buf) as usize;
                if len == 0 || len > MAX_PACKET_FRAME {
                    break;
                }
                let mut buf = vec![0u8; len];
                let body = tokio::select! {
                    res = reader.read_exact(&mut buf) => res,
                    _ = read_cancel.wait() => break,
                };
                if body.is_err() {
                    break;
                }
                on_packet(buf);
            }
            read_cancel.stop();
            on_close(read_cancel);
        });

        Self { tx, cancel, kind }
    }
}

/// Incoming authenticated direct TCP connection passed from the listener to `Routes`.
pub enum IncomingDirect {
    Open {
        route: Route,
        kind: AddressKind,
        encrypt: Aes256Gcm,
        decrypt: Aes256Gcm,
        attach_token: String,
        peer_hello: Value,
        stream: TcpStream,
    },
    Attach {
        route: Route,
        kind: AddressKind,
        token: String,
        stream: TcpStream,
    },
}

struct IpRateState {
    active: usize,
    attempts: VecDeque<Instant>,
}

struct PreAuthLimiter {
    global: Arc<Semaphore>,
    per_ip: Mutex<HashMap<IpAddr, IpRateState>>,
}

struct IpGuard {
    limiter: Arc<PreAuthLimiter>,
    ip: IpAddr,
    _permit: tokio::sync::OwnedSemaphorePermit,
}

impl Drop for IpGuard {
    fn drop(&mut self) {
        let mut map = self.limiter.per_ip.lock().unwrap();
        if let Some(entry) = map.get_mut(&self.ip) {
            entry.active = entry.active.saturating_sub(1);
            if entry.active == 0 && entry.attempts.is_empty() {
                map.remove(&self.ip);
            }
        }
    }
}

impl PreAuthLimiter {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            global: Arc::new(Semaphore::new(MAX_UNAUTH_GLOBAL)),
            per_ip: Mutex::new(HashMap::new()),
        })
    }

    fn try_enter(self: &Arc<Self>, ip: IpAddr) -> Option<IpGuard> {
        let permit = self.global.clone().try_acquire_owned().ok()?;
        let now = Instant::now();
        let mut map = self.per_ip.lock().unwrap();
        // Bound map size against spoofed/rotating source IPs.
        if map.len() > 256 {
            map.retain(|_, v| {
                while v.attempts.front().is_some_and(|t| now.duration_since(*t) > RATE_WINDOW) {
                    v.attempts.pop_front();
                }
                v.active > 0 || !v.attempts.is_empty()
            });
        }
        let entry = map.entry(ip).or_insert_with(|| IpRateState { active: 0, attempts: VecDeque::new() });
        while entry.attempts.front().is_some_and(|t| now.duration_since(*t) > RATE_WINDOW) {
            entry.attempts.pop_front();
        }
        if entry.active >= MAX_UNAUTH_PER_IP || entry.attempts.len() >= MAX_ATTEMPTS_PER_WINDOW {
            return None;
        }
        entry.active += 1;
        entry.attempts.push_back(now);
        Some(IpGuard { limiter: Arc::clone(self), ip, _permit: permit })
    }
}

/// Callback returning the host's current active, non-revoked permanent grants.
pub type GrantLookup = Arc<dyn Fn() -> Vec<Route> + Send + Sync>;
/// Callback validating an `attach` token for a route before the host sends `ok: true`.
pub type AttachCheck = Arc<dyn Fn(&str, &str) -> bool + Send + Sync>;

struct ListenerInner {
    grants: GrantLookup,
    attach_check: AttachCheck,
    incoming: mpsc::UnboundedSender<IncomingDirect>,
    addresses: Mutex<Vec<DirectAddress>>,
    limiter: Arc<PreAuthLimiter>,
    stop: Arc<Stop>,
    closed: AtomicBool,
    on_addresses_changed: Mutex<Option<Arc<dyn Fn(Vec<DirectAddress>) + Send + Sync>>>,
}

#[derive(Clone)]
pub struct DirectTcpListener(Arc<ListenerInner>);

impl DirectTcpListener {
    /// Start listening on all currently available private (LAN + tailnet + private IPv6)
    /// interfaces, refreshing periodically as network interfaces change.
    pub async fn start_private(
        preferred_port: u16,
        grants: GrantLookup,
        attach_check: AttachCheck,
        incoming: mpsc::UnboundedSender<IncomingDirect>,
    ) -> Self {
        let listener = Self(Arc::new(ListenerInner {
            grants,
            attach_check,
            incoming,
            addresses: Mutex::new(Vec::new()),
            limiter: PreAuthLimiter::new(),
            stop: Stop::new(),
            closed: AtomicBool::new(false),
            on_addresses_changed: Mutex::new(None),
        }));
        let bound = listener.bind_current_private(preferred_port).await;
        let preferred_port = bound.first().map(|(a, _, _)| a.port).unwrap_or(preferred_port);
        let active_handles = Arc::new(Mutex::new(HashMap::<IpAddr, (DirectAddress, Arc<Stop>)>::new()));
        {
            let mut handles = active_handles.lock().unwrap();
            let mut addrs = Vec::new();
            for (addr, tcp, ip) in bound {
                let task_stop = Stop::new();
                addrs.push(addr.clone());
                handles.insert(ip, (addr.clone(), task_stop.clone()));
                listener.spawn_accept(tcp, addr.kind, task_stop);
            }
            *listener.0.addresses.lock().unwrap() = addrs;
        }
        // Periodically refresh private interfaces so new LAN/tailnet IPs are bound.
        let refresh = listener.clone();
        let handles_bg = active_handles.clone();
        tokio::spawn(async move {
            let mut port = preferred_port;
            loop {
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(20)) => {}
                    _ = refresh.0.stop.wait() => break,
                }
                let current_ips = list_private_ips();
                let mut changed = false;
                let mut to_bind = Vec::new();
                {
                    let mut handles = handles_bg.lock().unwrap();
                    handles.retain(|ip, (_, stop)| {
                        let keep = current_ips.iter().any(|(c, _)| c == ip);
                        if !keep {
                            stop.stop();
                            changed = true;
                        }
                        keep
                    });
                    for (ip, kind) in &current_ips {
                        if !handles.contains_key(ip) {
                            to_bind.push((*ip, *kind));
                        }
                    }
                }
                for (ip, kind) in to_bind {
                    let tcp = match TcpListener::bind(SocketAddr::new(ip, port)).await {
                        Ok(l) => l,
                        Err(_) if port != 0 => match TcpListener::bind(SocketAddr::new(ip, 0)).await {
                            Ok(l) => l,
                            Err(_) => continue,
                        },
                        Err(_) => continue,
                    };
                    let Ok(local) = tcp.local_addr() else { continue };
                    if port == 0 {
                        port = local.port();
                    }
                    let addr = DirectAddress { host: ip.to_string(), port: local.port(), kind };
                    let task_stop = Stop::new();
                    handles_bg.lock().unwrap().insert(ip, (addr.clone(), task_stop.clone()));
                    refresh.spawn_accept(tcp, kind, task_stop);
                    changed = true;
                }
                if changed {
                    let mut addrs: Vec<DirectAddress> = handles_bg
                        .lock()
                        .unwrap()
                        .values()
                        .map(|(a, _)| a.clone())
                        .collect();
                    addrs.sort_by_key(|a| (matches!(a.kind, AddressKind::Tailnet) as u8, a.host.clone(), a.port));
                    *refresh.0.addresses.lock().unwrap() = addrs.clone();
                    let cb = refresh.0.on_addresses_changed.lock().unwrap().clone();
                    if let Some(cb) = cb {
                        cb(addrs);
                    }
                }
            }
            for (_, (_, stop)) in handles_bg.lock().unwrap().drain() {
                stop.stop();
            }
        });
        listener
    }

    /// Bind explicit addresses (for tests, e.g. loopback `127.0.0.1:0`).
    pub async fn bind_explicit(
        targets: Vec<(SocketAddr, AddressKind)>,
        grants: GrantLookup,
        attach_check: AttachCheck,
        incoming: mpsc::UnboundedSender<IncomingDirect>,
    ) -> std::io::Result<Self> {
        let listener = Self(Arc::new(ListenerInner {
            grants,
            attach_check,
            incoming,
            addresses: Mutex::new(Vec::new()),
            limiter: PreAuthLimiter::new(),
            stop: Stop::new(),
            closed: AtomicBool::new(false),
            on_addresses_changed: Mutex::new(None),
        }));
        let mut addrs = Vec::new();
        for (sock, kind) in targets {
            let tcp = TcpListener::bind(sock).await?;
            let local = tcp.local_addr()?;
            addrs.push(DirectAddress { host: local.ip().to_string(), port: local.port(), kind });
            listener.spawn_accept(tcp, kind, listener.0.stop.clone());
        }
        *listener.0.addresses.lock().unwrap() = addrs;
        Ok(listener)
    }

    async fn bind_current_private(&self, preferred_port: u16) -> Vec<(DirectAddress, TcpListener, IpAddr)> {
        let mut port = preferred_port;
        let mut out = Vec::new();
        for (ip, kind) in list_private_ips() {
            let tcp = match TcpListener::bind(SocketAddr::new(ip, port)).await {
                Ok(l) => l,
                Err(_) if port != 0 => match TcpListener::bind(SocketAddr::new(ip, 0)).await {
                    Ok(l) => l,
                    Err(_) => continue,
                },
                Err(_) => continue,
            };
            let Ok(local) = tcp.local_addr() else { continue };
            if port == 0 {
                port = local.port();
            }
            out.push((DirectAddress { host: ip.to_string(), port: local.port(), kind }, tcp, ip));
        }
        out
    }

    pub fn addresses(&self) -> Vec<DirectAddress> {
        self.0.addresses.lock().unwrap().clone()
    }

    pub fn set_on_addresses_changed(&self, cb: Arc<dyn Fn(Vec<DirectAddress>) + Send + Sync>) {
        *self.0.on_addresses_changed.lock().unwrap() = Some(cb);
    }

    pub fn close(&self) {
        if self.0.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        self.0.stop.stop();
    }

    fn spawn_accept(&self, tcp: TcpListener, kind: AddressKind, task_stop: Arc<Stop>) {
        let inner = self.0.clone();
        tokio::spawn(async move {
            loop {
                let accepted = tokio::select! {
                    res = tcp.accept() => res,
                    _ = inner.stop.wait() => break,
                    _ = task_stop.wait() => break,
                };
                let Ok((stream, peer_addr)) = accepted else { break };
                let Some(guard) = inner.limiter.try_enter(peer_addr.ip()) else {
                    drop(stream);
                    continue;
                };
                let inner = inner.clone();
                tokio::spawn(async move {
                    let _guard = guard;
                    let _ = tokio::time::timeout(HANDSHAKE_TIMEOUT, handle_incoming(inner, stream, kind)).await;
                });
            }
        });
    }
}

async fn handle_incoming(inner: Arc<ListenerInner>, mut stream: TcpStream, kind: AddressKind) {
    let _ = stream.set_nodelay(true);
    let mut hello = [0u8; HELLO_LEN];
    if stream.read_exact(&mut hello).await.is_err() {
        return;
    }
    if &hello[0..4] != MAGIC {
        return;
    }
    let client_nonce: [u8; 32] = hello[4..36].try_into().unwrap();
    let client_eph_pub = &hello[36..101];
    if client_eph_pub[0] != 0x04 {
        return;
    }
    let tag: [u8; 32] = hello[101..133].try_into().unwrap();

    // Find matching active permanent host grant without revealing any ID on the wire.
    let grants = (inner.grants)();
    let mut matched = None;
    for route in grants {
        if route.side != "host" || !route.installed() {
            continue;
        }
        let Some(secret_bytes) = decode(&route.secret) else { continue };
        if verify_lookup_tag(&secret_bytes, &client_nonce, client_eph_pub, &tag) {
            matched = Some(route);
            break;
        }
    }
    let Some(route) = matched else { return };

    let server_nonce = random_bytes::<32>();
    let (server_eph_secret, server_eph_pub) = generate_ephemeral_keypair();
    let Some(derived) = derive_direct_keys(
        &route,
        &server_eph_secret,
        client_eph_pub,
        &server_nonce,
        &client_nonce,
        &server_eph_pub,
        client_eph_pub,
    ) else {
        return;
    };

    // Send ServerHello (133 bytes).
    let mut server_hello = Vec::with_capacity(HELLO_LEN);
    server_hello.extend_from_slice(MAGIC);
    server_hello.extend_from_slice(&server_nonce);
    server_hello.extend_from_slice(&server_eph_pub);
    server_hello.extend_from_slice(&derived.server_confirm);
    if stream.write_all(&server_hello).await.is_err() || stream.flush().await.is_err() {
        return;
    }

    // Read encrypted ClientMode frame.
    let Ok(sealed_mode) = read_frame(&mut stream, MAX_MODE_FRAME).await else { return };
    let zero_nonce = [0u8; 12];
    let Ok(plain_mode) = derived.device_cipher.decrypt(
        Nonce::from_slice(&zero_nonce),
        Payload { msg: &sealed_mode, aad: b"nostreka/direct/1/mode" },
    ) else {
        return;
    };
    let Ok(mode_val) = serde_json::from_slice::<Value>(&plain_mode) else { return };
    let Some(confirm_str) = mode_val.get("confirm").and_then(Value::as_str) else { return };
    if decode(confirm_str).as_deref() != Some(&derived.client_confirm[..]) {
        return;
    }
    let mode = mode_val.get("mode").and_then(Value::as_str).unwrap_or("");
    let addresses = inner.addresses.lock().unwrap().clone();
    match mode {
        "open" => {
            let peer_hello = mode_val.get("hello").cloned().unwrap_or(Value::Null);
            if peer_hello.get("hello").and_then(Value::as_str) != Some("device") {
                return;
            }
            let reply = json!({
                "ok": true,
                "hello": {
                    "hello": "host",
                    "ownerBlock": true,
                    "window": 32,
                    "bulk": true,
                    "addresses": addresses,
                }
            });
            let Ok(reply_bytes) = serde_json::to_vec(&reply) else { return };
            let Ok(sealed_reply) = derived.host_cipher.encrypt(
                Nonce::from_slice(&zero_nonce),
                Payload { msg: &reply_bytes, aad: b"nostreka/direct/1/mode" },
            ) else {
                return;
            };
            if write_frame(&mut stream, &sealed_reply).await.is_err() {
                return;
            }
            let _ = inner.incoming.send(IncomingDirect::Open {
                route,
                kind,
                encrypt: derived.host_cipher,
                decrypt: derived.device_cipher,
                attach_token: derived.attach_token,
                peer_hello,
                stream,
            });
        }
        "attach" => {
            let Some(token) = mode_val.get("token").and_then(Value::as_str) else { return };
            if !(inner.attach_check)(&route.id, token) {
                return;
            }
            let reply = json!({ "ok": true, "addresses": addresses });
            let Ok(reply_bytes) = serde_json::to_vec(&reply) else { return };
            let Ok(sealed_reply) = derived.host_cipher.encrypt(
                Nonce::from_slice(&zero_nonce),
                Payload { msg: &reply_bytes, aad: b"nostreka/direct/1/mode" },
            ) else {
                return;
            };
            if write_frame(&mut stream, &sealed_reply).await.is_err() {
                return;
            }
            let _ = inner.incoming.send(IncomingDirect::Attach {
                route,
                kind,
                token: token.to_owned(),
                stream,
            });
        }
        _ => {}
    }
}

/// Client-side direct TCP dialer (used by outbound host-to-host routes and tests).
pub struct DialedDirect {
    pub encrypt: Aes256Gcm,
    pub decrypt: Aes256Gcm,
    pub attach_token: String,
    pub peer_hello: Value,
    pub addresses: Vec<DirectAddress>,
    pub stream: TcpStream,
}

pub async fn dial_direct_open(
    addr: SocketAddr,
    route: &Route,
    client_hello_json: Value,
) -> Result<DialedDirect, &'static str> {
    let mut stream = tokio::time::timeout(HANDSHAKE_TIMEOUT, TcpStream::connect(addr))
        .await
        .map_err(|_| "timeout")?
        .map_err(|_| "connect")?;
    let _ = stream.set_nodelay(true);
    let secret = decode(&route.secret).ok_or("secret")?;
    let client_nonce = random_bytes::<32>();
    let (client_eph_secret, client_eph_pub) = generate_ephemeral_keypair();
    let tag = compute_lookup_tag(&secret, &client_nonce, &client_eph_pub);

    let mut hello = Vec::with_capacity(HELLO_LEN);
    hello.extend_from_slice(MAGIC);
    hello.extend_from_slice(&client_nonce);
    hello.extend_from_slice(&client_eph_pub);
    hello.extend_from_slice(&tag);
    tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
        stream.write_all(&hello).await?;
        stream.flush().await
    })
    .await
    .map_err(|_| "timeout")?
    .map_err(|_| "write")?;

    let mut server_hello = [0u8; HELLO_LEN];
    tokio::time::timeout(HANDSHAKE_TIMEOUT, stream.read_exact(&mut server_hello))
        .await
        .map_err(|_| "timeout")?
        .map_err(|_| "read")?;
    if &server_hello[0..4] != MAGIC {
        return Err("magic");
    }
    let server_nonce: [u8; 32] = server_hello[4..36].try_into().unwrap();
    let server_eph_pub = &server_hello[36..101];
    let server_confirm: [u8; 32] = server_hello[101..133].try_into().unwrap();
    let derived = derive_direct_keys(
        route,
        &client_eph_secret,
        server_eph_pub,
        &server_nonce,
        &client_nonce,
        server_eph_pub,
        &client_eph_pub,
    )
    .ok_or("derive")?;
    if derived.server_confirm != server_confirm {
        return Err("confirm");
    }

    let mode_msg = json!({
        "mode": "open",
        "confirm": encode(&derived.client_confirm),
        "hello": client_hello_json,
    });
    let mode_bytes = serde_json::to_vec(&mode_msg).map_err(|_| "json")?;
    let zero_nonce = [0u8; 12];
    let sealed_mode = derived
        .device_cipher
        .encrypt(Nonce::from_slice(&zero_nonce), Payload { msg: &mode_bytes, aad: b"nostreka/direct/1/mode" })
        .map_err(|_| "encrypt")?;
    tokio::time::timeout(HANDSHAKE_TIMEOUT, write_frame(&mut stream, &sealed_mode))
        .await
        .map_err(|_| "timeout")?
        .map_err(|_| "write")?;

    let sealed_reply = tokio::time::timeout(HANDSHAKE_TIMEOUT, read_frame(&mut stream, MAX_MODE_FRAME))
        .await
        .map_err(|_| "timeout")?
        .map_err(|_| "read")?;
    let plain_reply = derived
        .host_cipher
        .decrypt(Nonce::from_slice(&zero_nonce), Payload { msg: &sealed_reply, aad: b"nostreka/direct/1/mode" })
        .map_err(|_| "decrypt")?;
    let reply: Value = serde_json::from_slice(&plain_reply).map_err(|_| "json")?;
    if reply.get("ok") != Some(&Value::Bool(true)) {
        return Err("refused");
    }
    let peer_hello = reply.get("hello").cloned().unwrap_or(Value::Null);
    let addresses = peer_hello
        .get("addresses")
        .and_then(|v| serde_json::from_value::<Vec<DirectAddress>>(v.clone()).ok())
        .unwrap_or_default();
    Ok(DialedDirect {
        encrypt: derived.device_cipher,
        decrypt: derived.host_cipher,
        attach_token: derived.attach_token,
        peer_hello,
        addresses,
        stream,
    })
}

pub async fn dial_direct_attach(addr: SocketAddr, route: &Route, token: &str) -> Result<TcpStream, &'static str> {
    let mut stream = tokio::time::timeout(HANDSHAKE_TIMEOUT, TcpStream::connect(addr))
        .await
        .map_err(|_| "timeout")?
        .map_err(|_| "connect")?;
    let _ = stream.set_nodelay(true);
    let secret = decode(&route.secret).ok_or("secret")?;
    let client_nonce = random_bytes::<32>();
    let (client_eph_secret, client_eph_pub) = generate_ephemeral_keypair();
    let tag = compute_lookup_tag(&secret, &client_nonce, &client_eph_pub);

    let mut hello = Vec::with_capacity(HELLO_LEN);
    hello.extend_from_slice(MAGIC);
    hello.extend_from_slice(&client_nonce);
    hello.extend_from_slice(&client_eph_pub);
    hello.extend_from_slice(&tag);
    tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
        stream.write_all(&hello).await?;
        stream.flush().await
    })
    .await
    .map_err(|_| "timeout")?
    .map_err(|_| "write")?;

    let mut server_hello = [0u8; HELLO_LEN];
    tokio::time::timeout(HANDSHAKE_TIMEOUT, stream.read_exact(&mut server_hello))
        .await
        .map_err(|_| "timeout")?
        .map_err(|_| "read")?;
    if &server_hello[0..4] != MAGIC {
        return Err("magic");
    }
    let server_nonce: [u8; 32] = server_hello[4..36].try_into().unwrap();
    let server_eph_pub = &server_hello[36..101];
    let server_confirm: [u8; 32] = server_hello[101..133].try_into().unwrap();
    let derived = derive_direct_keys(
        route,
        &client_eph_secret,
        server_eph_pub,
        &server_nonce,
        &client_nonce,
        server_eph_pub,
        &client_eph_pub,
    )
    .ok_or("derive")?;
    if derived.server_confirm != server_confirm {
        return Err("confirm");
    }

    let mode_msg = json!({
        "mode": "attach",
        "confirm": encode(&derived.client_confirm),
        "token": token,
    });
    let mode_bytes = serde_json::to_vec(&mode_msg).map_err(|_| "json")?;
    let zero_nonce = [0u8; 12];
    let sealed_mode = derived
        .device_cipher
        .encrypt(Nonce::from_slice(&zero_nonce), Payload { msg: &mode_bytes, aad: b"nostreka/direct/1/mode" })
        .map_err(|_| "encrypt")?;
    tokio::time::timeout(HANDSHAKE_TIMEOUT, write_frame(&mut stream, &sealed_mode))
        .await
        .map_err(|_| "timeout")?
        .map_err(|_| "write")?;

    let sealed_reply = tokio::time::timeout(HANDSHAKE_TIMEOUT, read_frame(&mut stream, MAX_MODE_FRAME))
        .await
        .map_err(|_| "timeout")?
        .map_err(|_| "read")?;
    let plain_reply = derived
        .host_cipher
        .decrypt(Nonce::from_slice(&zero_nonce), Payload { msg: &sealed_reply, aad: b"nostreka/direct/1/mode" })
        .map_err(|_| "decrypt")?;
    let reply: Value = serde_json::from_slice(&plain_reply).map_err(|_| "json")?;
    if reply.get("ok") != Some(&Value::Bool(true)) {
        return Err("refused");
    }
    Ok(stream)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_ip_classification_excludes_public_loopback_and_link_local() {
        assert_eq!(classify_private_ip("192.168.1.10".parse().unwrap()), Some(AddressKind::Lan));
        assert_eq!(classify_private_ip("10.0.0.5".parse().unwrap()), Some(AddressKind::Lan));
        assert_eq!(classify_private_ip("172.16.5.2".parse().unwrap()), Some(AddressKind::Lan));
        assert_eq!(classify_private_ip("100.64.0.1".parse().unwrap()), Some(AddressKind::Tailnet));
        assert_eq!(classify_private_ip("100.127.255.254".parse().unwrap()), Some(AddressKind::Tailnet));
        assert_eq!(classify_private_ip("fd12:3456:789a::1".parse().unwrap()), Some(AddressKind::Lan));
        assert_eq!(classify_private_ip("fd7a:115c:a1e0::42".parse().unwrap()), Some(AddressKind::Tailnet));

        // Public, loopback, link-local, multicast must be rejected.
        assert_eq!(classify_private_ip("8.8.8.8".parse().unwrap()), None);
        assert_eq!(classify_private_ip("1.1.1.1".parse().unwrap()), None);
        assert_eq!(classify_private_ip("100.63.255.255".parse().unwrap()), None);
        assert_eq!(classify_private_ip("127.0.0.1".parse().unwrap()), None);
        assert_eq!(classify_private_ip("169.254.1.1".parse().unwrap()), None);
        assert_eq!(classify_private_ip("0.0.0.0".parse().unwrap()), None);
        assert_eq!(classify_private_ip("2001:4860:4860::8888".parse().unwrap()), None);
        assert_eq!(classify_private_ip("::1".parse().unwrap()), None);
        assert_eq!(classify_private_ip("fe80::1".parse().unwrap()), None);
    }

    fn test_route(side: &str, secret_byte: u8) -> Route {
        Route {
            id: encode(&[1u8; 32]),
            host: encode(&[2u8; 32]),
            device: encode(&[3u8; 32]),
            service: "host".into(),
            side: side.into(),
            web: None,
            desktop: Some(true),
            session_manager: None,
            guidance: None,
            browser: None,
            tet_route_id: None,
            mode: "control".into(),
            origin: "https://connect.example".into(),
            stun: None,
            secret: encode(&[secret_byte; 32]),
            token: encode(&[4u8; 32]),
            expires: None,
            fleet_unlocked: true,
        }
    }

    #[tokio::test]
    async fn direct_handshake_authenticates_with_ephemeral_keys_and_rejects_wrong_secret() {
        let host_route = test_route("host", 9);
        let device_route = test_route("device", 9);
        let wrong_route = test_route("device", 7);

        let (tx, mut rx) = mpsc::unbounded_channel();
        let hr = host_route.clone();
        let listener = DirectTcpListener::bind_explicit(
            vec![("127.0.0.1:0".parse().unwrap(), AddressKind::Lan)],
            Arc::new(move || vec![hr.clone()]),
            Arc::new(|_, _| false),
            tx,
        )
        .await
        .unwrap();
        let addr: SocketAddr = format!("{}:{}", listener.addresses()[0].host, listener.addresses()[0].port).parse().unwrap();

        // Wrong secret must be refused cleanly.
        assert!(dial_direct_open(addr, &wrong_route, json!({ "hello": "device" })).await.is_err());

        // Valid secret succeeds with fresh ephemeral keys.
        let dialed = dial_direct_open(addr, &device_route, json!({ "hello": "device", "window": 32, "bulk": true }))
            .await
            .unwrap();
        let incoming = tokio::time::timeout(Duration::from_secs(2), rx.recv()).await.unwrap().unwrap();
        let IncomingDirect::Open { route, kind, attach_token, .. } = incoming else {
            panic!("expected Open");
        };
        assert_eq!(route.id, host_route.id);
        assert_eq!(kind, AddressKind::Lan);
        assert_eq!(attach_token, dialed.attach_token);

        // A second connection derives a completely different attach_token (fresh ephemeral keys).
        let dialed2 = dial_direct_open(addr, &device_route, json!({ "hello": "device" })).await.unwrap();
        assert_ne!(dialed.attach_token, dialed2.attach_token);
        listener.close();
    }

    #[tokio::test]
    async fn pre_auth_per_ip_limit_drops_excess_silent_connections() {
        let host_route = test_route("host", 9);
        let (tx, _rx) = mpsc::unbounded_channel();
        let hr = host_route.clone();
        let listener = DirectTcpListener::bind_explicit(
            vec![("127.0.0.1:0".parse().unwrap(), AddressKind::Lan)],
            Arc::new(move || vec![hr.clone()]),
            Arc::new(|_, _| false),
            tx,
        )
        .await
        .unwrap();
        let addr: SocketAddr = format!("{}:{}", listener.addresses()[0].host, listener.addresses()[0].port).parse().unwrap();

        // Hold MAX_UNAUTH_PER_IP silent sockets open.
        let mut held = Vec::new();
        for _ in 0..MAX_UNAUTH_PER_IP {
            held.push(TcpStream::connect(addr).await.unwrap());
        }
        // Give the accept loop a moment to register all 4.
        tokio::time::sleep(Duration::from_millis(50)).await;
        // The next connection from the same IP must be closed immediately by the limiter.
        let mut extra = TcpStream::connect(addr).await.unwrap();
        let mut buf = [0u8; 1];
        let res = tokio::time::timeout(Duration::from_millis(500), extra.read(&mut buf)).await.unwrap();
        assert!(matches!(res, Ok(0) | Err(_)), "expected immediate close when per-IP pre-auth limit reached");
        drop(held);
        listener.close();
    }
}
