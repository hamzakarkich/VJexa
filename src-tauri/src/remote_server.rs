//! Zero-dependency local LAN WebSocket server (RFC 6455) for VJexa Mobile Remote.
//!
//! Uses only crates already present in `Cargo.toml` (`base64`, `serde`,
//! `serde_json`), built-in pure-Rust SHA-1 for RFC 6455 handshakes, plus OS CSPRNG
//! APIs (`BCryptGenRandom` on Windows, `/dev/urandom` on Unix) so Windows
//! MSI/Setup/MSIX builds stay lightweight and conflict-free.
//! Enforces CSPRNG per-session PIN authentication, per-IP rate limiting/lockout,
//! pre-upgrade HTTP 401/429 rejection, strict WebSocket/Origin/Host/CORS validation,
//! bounded HTTP/handshake handling, RFC 6455 framing checks, server-side command
//! allowlisting, bounded payload sizes, and a strict client cap.
//!
//! Transport note: Private LAN addresses (`192.168.x.x` / `10.x.x.x`) cannot obtain
//! CA-signed TLS certificates, and self-signed `wss://` certificates break pairing in
//! stock Android WebViews. Pairing therefore runs over local LAN `ws://` protected by
//! the CSPRNG PIN, lockout, origin restrictions, and strict command allowlisting.

use base64::Engine as _;
use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Shutdown, TcpListener, TcpStream, UdpSocket};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

pub const DEFAULT_REMOTE_PORT: u16 = 8787;
const MAX_CLIENTS: usize = 8;
const MAX_IN_FLIGHT_HANDSHAKES: usize = 16;
const CLIENT_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const CLIENT_WRITE_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_CLIENT_CONTROL_QUEUE: usize = 16;
const HOST_IP_REFRESH_INTERVAL: Duration = Duration::from_secs(4);
const MAX_WS_FRAME_BYTES: usize = 64 * 1024;
const MAX_HTTP_HEADER_LINES: usize = 64;
const MAX_HTTP_LINE_BYTES: usize = 4096;
const MAX_COMMAND_ID_LEN: usize = 256;
const MAX_AUTH_FAILURES: u32 = 5;
const AUTH_WINDOW: Duration = Duration::from_secs(60);
const AUTH_LOCKOUT: Duration = Duration::from_secs(60);
const MAX_AUTH_TRACKED_IPS: usize = 256;
const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
pub const REMOTE_COMMAND_EVENT: &str = "vjexa-remote-command";
const WS_CLOSE_GOING_AWAY: u16 = 1001;
const WS_CLOSE_PIN_CHANGED: u16 = 4401;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteServerStatus {
    pub running: bool,
    pub port: u16,
    pub host_ips: Vec<String>,
    pub primary_ip: Option<String>,
    pub pin: String,
    pub ws_url: Option<String>,
    pub client_count: usize,
    pub error: Option<String>,
    pub last_rejection: Option<String>,
}

pub const REMOTE_FIREWALL_RULE_NAME: &str = "VJexa Mobile Remote";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFirewallStatus {
    pub supported: bool,
    pub rule_present: bool,
    pub allowed_private: bool,
    pub allowed_public: bool,
    pub port_matches: bool,
    pub needs_fix: bool,
    pub error: Option<String>,
}

enum OutboundAction {
    Frame(Vec<u8>),
    Close(Vec<u8>),
    Exit,
}

struct OutboundQueue {
    /// Small FIFO queue for control replies (RFC 6455 Pong / JSON PONG).
    control: VecDeque<Vec<u8>>,
    /// Latest-wins coalesced state snapshot so slow clients never fall behind.
    pending_state: Option<Vec<u8>>,
    /// Drop-oldest preview frame slot to keep preview latency minimal.
    pending_preview: Option<Vec<u8>>,
    /// Terminal close frame to transmit before shutting down the socket.
    pending_close: Option<Vec<u8>>,
    closed: bool,
}

impl OutboundQueue {
    fn new() -> Self {
        Self {
            control: VecDeque::new(),
            pending_state: None,
            pending_preview: None,
            pending_close: None,
            closed: false,
        }
    }

    fn enqueue_state(&mut self, frame: Vec<u8>) -> bool {
        if self.closed {
            return false;
        }
        self.pending_state = Some(frame);
        true
    }

    fn enqueue_preview(&mut self, frame: Vec<u8>) -> bool {
        if self.closed {
            return false;
        }
        self.pending_preview = Some(frame);
        true
    }

    fn enqueue_control(&mut self, frame: Vec<u8>) -> bool {
        if self.closed {
            return false;
        }
        if self.control.len() >= MAX_CLIENT_CONTROL_QUEUE {
            // Stalled client cannot keep up with basic pings; close it cleanly.
            self.closed = true;
            return false;
        }
        self.control.push_back(frame);
        true
    }

    fn request_close(&mut self, close_frame: Option<Vec<u8>>) {
        if self.closed {
            return;
        }
        self.closed = true;
        self.pending_preview = None;
        self.pending_state = None;
        self.control.clear();
        self.pending_close = close_frame;
    }

    fn next_action(&mut self) -> Option<OutboundAction> {
        if let Some(close_frame) = self.pending_close.take() {
            return Some(OutboundAction::Close(close_frame));
        }
        if self.closed {
            return Some(OutboundAction::Exit);
        }
        if let Some(frame) = self.control.pop_front() {
            return Some(OutboundAction::Frame(frame));
        }
        if let Some(frame) = self.pending_state.take() {
            return Some(OutboundAction::Frame(frame));
        }
        if let Some(frame) = self.pending_preview.take() {
            return Some(OutboundAction::Frame(frame));
        }
        None
    }
}

struct ClientMailbox {
    queue: Mutex<OutboundQueue>,
    cv: Condvar,
}

impl ClientMailbox {
    fn new() -> Self {
        Self {
            queue: Mutex::new(OutboundQueue::new()),
            cv: Condvar::new(),
        }
    }

    fn enqueue_state(&self, frame: Vec<u8>) -> bool {
        let Ok(mut q) = self.queue.lock() else { return false };
        let ok = q.enqueue_state(frame);
        if ok {
            self.cv.notify_one();
        }
        ok
    }

    fn enqueue_preview(&self, frame: Vec<u8>) -> bool {
        let Ok(mut q) = self.queue.lock() else { return false };
        let ok = q.enqueue_preview(frame);
        if ok {
            self.cv.notify_one();
        }
        ok
    }

    fn enqueue_control(&self, frame: Vec<u8>) -> bool {
        let Ok(mut q) = self.queue.lock() else { return false };
        let ok = q.enqueue_control(frame);
        self.cv.notify_one();
        ok
    }

    fn close_with(&self, code: u16, reason: &str) {
        let Ok(mut q) = self.queue.lock() else { return };
        q.request_close(Some(encode_ws_close_frame(code, reason)));
        self.cv.notify_one();
    }

    fn close_quiet(&self) {
        let Ok(mut q) = self.queue.lock() else { return };
        q.request_close(None);
        self.cv.notify_one();
    }

    fn mark_closed(&self) {
        let Ok(mut q) = self.queue.lock() else { return };
        q.closed = true;
        q.pending_preview = None;
        q.pending_state = None;
        q.control.clear();
        q.pending_close = None;
        self.cv.notify_one();
    }

    fn pop_blocking(&self) -> OutboundAction {
        let Ok(mut q) = self.queue.lock() else {
            return OutboundAction::Exit;
        };
        loop {
            if let Some(action) = q.next_action() {
                return action;
            }
            match self.cv.wait(q) {
                Ok(guard) => q = guard,
                Err(_) => return OutboundAction::Exit,
            }
        }
    }
}

struct ClientHandle {
    id: u64,
    mailbox: Arc<ClientMailbox>,
    removed: Arc<AtomicBool>,
}

fn disconnect_clients(
    clients: &Arc<Mutex<Vec<ClientHandle>>>,
    client_count: &Arc<AtomicUsize>,
    code: u16,
    reason: &str,
) {
    let drained = match clients.lock() {
        Ok(mut list) => std::mem::take(&mut *list),
        Err(_) => return,
    };
    for client in drained {
        if !client.removed.swap(true, Ordering::AcqRel) {
            atomic_saturating_dec(client_count, Ordering::AcqRel, Ordering::Relaxed);
        }
        client.mailbox.close_with(code, reason);
    }
}

#[inline]
fn atomic_saturating_dec(counter: &AtomicUsize, success: Ordering, failure: Ordering) {
    let mut current = counter.load(failure);
    while current > 0 {
        match counter.compare_exchange_weak(current, current - 1, success, failure) {
            Ok(_) => break,
            Err(observed) => current = observed,
        }
    }
}

struct HandshakeGuard(Arc<AtomicUsize>);

impl Drop for HandshakeGuard {
    fn drop(&mut self) {
        atomic_saturating_dec(&self.0, Ordering::AcqRel, Ordering::Acquire);
    }
}

struct AuthAttemptRecord {
    failures: u32,
    window_started: Instant,
    locked_until: Option<Instant>,
}

struct AuthRateLimiter {
    attempts: HashMap<IpAddr, AuthAttemptRecord>,
}

impl AuthRateLimiter {
    fn new() -> Self {
        Self {
            attempts: HashMap::new(),
        }
    }

    fn evict_expired(&mut self, now: Instant) {
        self.attempts.retain(|_, rec| {
            let lock_active = rec.locked_until.map(|until| now < until).unwrap_or(false);
            let window_active = now.saturating_duration_since(rec.window_started) < AUTH_WINDOW;
            lock_active || window_active
        });
        if self.attempts.len() >= MAX_AUTH_TRACKED_IPS {
            // Prefer evicting an unlocked IP before falling back to the oldest entry
            // so attackers flooding random sources cannot wipe active lockouts.
            let candidate = self
                .attempts
                .iter()
                .filter(|(_, rec)| !rec.locked_until.map(|until| now < until).unwrap_or(false))
                .min_by_key(|(_, rec)| rec.window_started)
                .or_else(|| self.attempts.iter().min_by_key(|(_, rec)| rec.window_started))
                .map(|(ip, _)| *ip);
            if let Some(evict_ip) = candidate {
                self.attempts.remove(&evict_ip);
            }
        }
    }

    fn is_locked(&mut self, ip: IpAddr, now: Instant) -> bool {
        if let Some(rec) = self.attempts.get_mut(&ip) {
            if let Some(until) = rec.locked_until {
                if now < until {
                    return true;
                }
                rec.locked_until = None;
                rec.failures = 0;
                rec.window_started = now;
            }
        }
        false
    }

    fn retry_after_secs(&self, ip: IpAddr, now: Instant) -> u64 {
        self.attempts
            .get(&ip)
            .and_then(|rec| rec.locked_until)
            .map(|until| {
                if now >= until {
                    1
                } else {
                    until.saturating_duration_since(now).as_secs().saturating_add(1).clamp(1, 60)
                }
            })
            .unwrap_or(AUTH_LOCKOUT.as_secs())
    }

    /// Records a failed auth attempt. Returns `true` if the IP is now temporarily locked out.
    fn record_failure(&mut self, ip: IpAddr, now: Instant) -> bool {
        if !self.attempts.contains_key(&ip) {
            self.evict_expired(now);
        }
        let rec = self.attempts.entry(ip).or_insert(AuthAttemptRecord {
            failures: 0,
            window_started: now,
            locked_until: None,
        });
        if now.saturating_duration_since(rec.window_started) >= AUTH_WINDOW {
            rec.failures = 0;
            rec.window_started = now;
            rec.locked_until = None;
        }
        rec.failures = rec.failures.saturating_add(1);
        if rec.failures >= MAX_AUTH_FAILURES {
            rec.locked_until = Some(now + AUTH_LOCKOUT);
            return true;
        }
        false
    }

    fn record_success(&mut self, ip: IpAddr) {
        self.attempts.remove(&ip);
    }
}

struct RunningServer {
    port: u16,
    pin: Arc<Mutex<String>>,
    host_ips: Arc<Mutex<(Vec<String>, Instant)>>,
    shutdown: Arc<AtomicBool>,
    accept_handle: Option<JoinHandle<()>>,
    clients: Arc<Mutex<Vec<ClientHandle>>>,
    client_count: Arc<AtomicUsize>,
    last_state_json: Arc<Mutex<Option<String>>>,
    last_rejection: Arc<Mutex<Option<String>>>,
}

fn record_rejection(slot: &Arc<Mutex<Option<String>>>, reason: &str) {
    if let Ok(mut guard) = slot.lock() {
        *guard = Some(reason.to_string());
    }
}

fn clear_rejection(slot: &Arc<Mutex<Option<String>>>) {
    if let Ok(mut guard) = slot.lock() {
        *guard = None;
    }
}

pub struct RemoteServerState {
    inner: Mutex<Option<RunningServer>>,
}

impl RemoteServerState {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(None),
        }
    }

    fn snapshot_status_from_server(srv: &RunningServer) -> RemoteServerStatus {
        let host_ips = srv
            .host_ips
            .lock()
            .ok()
            .map(|guard| guard.0.clone())
            .unwrap_or_default();
        let primary_ip = host_ips.first().cloned();
        let pin = srv.pin.lock().ok().map(|p| p.clone()).unwrap_or_default();
        let ws_url = primary_ip
            .as_ref()
            .map(|ip| format!("ws://{}:{}/ws?token={}", ip, srv.port, pin));
        let last_rejection = srv.last_rejection.lock().ok().and_then(|r| r.clone());
        RemoteServerStatus {
            running: true,
            port: srv.port,
            host_ips,
            primary_ip,
            pin,
            ws_url,
            client_count: srv.client_count.load(Ordering::Relaxed),
            error: None,
            last_rejection,
        }
    }

    fn maybe_refresh_host_ips(&self, force: bool) {
        let host_ips_arc = {
            let Ok(guard) = self.inner.lock() else { return };
            let Some(srv) = guard.as_ref() else { return };
            if !force {
                let stale = srv
                    .host_ips
                    .lock()
                    .ok()
                    .map(|guard| guard.1.elapsed() >= HOST_IP_REFRESH_INTERVAL)
                    .unwrap_or(false);
                if !stale {
                    return;
                }
            }
            Arc::clone(&srv.host_ips)
        };
        // Detect interfaces outside the server mutex so ipconfig never stalls broadcasts.
        let fresh = detect_lan_ips();
        if let Ok(mut slot) = host_ips_arc.lock() {
            *slot = (fresh, Instant::now());
        };
    }

    pub fn refresh_host_ips(&self) -> RemoteServerStatus {
        self.maybe_refresh_host_ips(true);
        self.status_snapshot_only()
    }

    fn status_snapshot_only(&self) -> RemoteServerStatus {
        let guard = match self.inner.lock() {
            Ok(g) => g,
            Err(_) => {
                return RemoteServerStatus {
                    running: false,
                    port: DEFAULT_REMOTE_PORT,
                    host_ips: Vec::new(),
                    primary_ip: None,
                    pin: String::new(),
                    ws_url: None,
                    client_count: 0,
                    error: Some("Remote server lock poisoned".to_string()),
                    last_rejection: None,
                };
            }
        };
        let Some(srv) = guard.as_ref() else {
            return RemoteServerStatus {
                running: false,
                port: DEFAULT_REMOTE_PORT,
                host_ips: Vec::new(),
                primary_ip: None,
                pin: String::new(),
                ws_url: None,
                client_count: 0,
                error: None,
                last_rejection: None,
            };
        };
        Self::snapshot_status_from_server(srv)
    }

    pub fn status(&self) -> RemoteServerStatus {
        self.maybe_refresh_host_ips(false);
        self.status_snapshot_only()
    }

    pub fn start(&self, app: AppHandle, requested_port: Option<u16>) -> Result<RemoteServerStatus, String> {
        let port = requested_port.unwrap_or(DEFAULT_REMOTE_PORT);
        if port < 1024 {
            return Err("Remote port must be between 1024 and 65535.".to_string());
        }

        // Fast path: if already running on the same port, rotate the PIN in-place
        // without tearing down or rebinding the TcpListener (zero EADDRINUSE race).
        let rotate_targets = {
            let guard = self
                .inner
                .lock()
                .map_err(|_| "Remote server lock poisoned".to_string())?;
            guard.as_ref().filter(|srv| srv.port == port).map(|srv| {
                (
                    Arc::clone(&srv.pin),
                    Arc::clone(&srv.host_ips),
                    Arc::clone(&srv.clients),
                    Arc::clone(&srv.client_count),
                    Arc::clone(&srv.last_rejection),
                )
            })
        };
        if let Some((pin_arc, host_ips_arc, clients_arc, count_arc, rejection_arc)) = rotate_targets {
            let new_pin = generate_session_pin()?;
            let fresh_ips = detect_lan_ips();
            if let Ok(mut p) = pin_arc.lock() {
                *p = new_pin;
            }
            if let Ok(mut ips) = host_ips_arc.lock() {
                *ips = (fresh_ips, Instant::now());
            }
            clear_rejection(&rejection_arc);
            // Send RFC 6455 close code 4401 so connected phones immediately know
            // the PIN changed and do not auto-reconnect into rate-limit lockout.
            disconnect_clients(&clients_arc, &count_arc, WS_CLOSE_PIN_CHANGED, "PIN changed");
            return Ok(self.status());
        }

        // Otherwise stop any existing server and wait for its accept thread to release the socket.
        let _ = self.stop();

        let listener = TcpListener::bind(("0.0.0.0", port))
            .map_err(|e| format!("Failed to bind remote server on port {}: {}", port, e))?;
        listener
            .set_nonblocking(true)
            .map_err(|e| format!("Failed to configure listener: {}", e))?;

        let pin = Arc::new(Mutex::new(generate_session_pin()?));
        let host_ips = Arc::new(Mutex::new((detect_lan_ips(), Instant::now())));
        let shutdown = Arc::new(AtomicBool::new(false));
        let clients: Arc<Mutex<Vec<ClientHandle>>> = Arc::new(Mutex::new(Vec::new()));
        let client_count = Arc::new(AtomicUsize::new(0));
        let in_flight_handshakes = Arc::new(AtomicUsize::new(0));
        let last_state_json: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let last_rejection: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let auth_limiter: Arc<Mutex<AuthRateLimiter>> =
            Arc::new(Mutex::new(AuthRateLimiter::new()));

        let accept_shutdown = Arc::clone(&shutdown);
        let accept_clients = Arc::clone(&clients);
        let accept_count = Arc::clone(&client_count);
        let accept_in_flight = Arc::clone(&in_flight_handshakes);
        let accept_next_id = AtomicUsize::new(1);
        let accept_state = Arc::clone(&last_state_json);
        let accept_rejection = Arc::clone(&last_rejection);
        let accept_limiter = auth_limiter;
        let accept_host_ips = Arc::clone(&host_ips);
        let accept_pin = Arc::clone(&pin);

        let accept_handle = thread::spawn(move || {
            while !accept_shutdown.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut stream, addr)) => {
                        // CRITICAL (Windows Winsock2): accepted sockets inherit non-blocking mode
                        // from the listener, causing immediate WouldBlock errors during handshake.
                        let _ = stream.set_nonblocking(false);
                        let _ = stream.set_nodelay(true);

                        if accept_count.load(Ordering::Relaxed) >= MAX_CLIENTS {
                            record_rejection(&accept_rejection, "503 full");
                            write_http_503_nonblocking(
                                &mut stream,
                                r#"{"type":"AUTH_ERROR","message":"Maximum connected remotes reached"}"#,
                            );
                            continue;
                        }
                        if accept_in_flight.fetch_add(1, Ordering::AcqRel)
                            >= MAX_IN_FLIGHT_HANDSHAKES
                        {
                            atomic_saturating_dec(
                                &accept_in_flight,
                                Ordering::AcqRel,
                                Ordering::Acquire,
                            );
                            record_rejection(&accept_rejection, "503 full");
                            write_http_503_nonblocking(
                                &mut stream,
                                r#"{"type":"AUTH_ERROR","message":"Server busy, try again"}"#,
                            );
                            continue;
                        }
                        let handshake_guard = HandshakeGuard(Arc::clone(&accept_in_flight));
                        let client_id = accept_next_id.fetch_add(1, Ordering::Relaxed) as u64;
                        let pin_copy = Arc::clone(&accept_pin);
                        let clients_copy = Arc::clone(&accept_clients);
                        let count_copy = Arc::clone(&accept_count);
                        let shutdown_copy = Arc::clone(&accept_shutdown);
                        let state_copy = Arc::clone(&accept_state);
                        let rejection_copy = Arc::clone(&accept_rejection);
                        let limiter_copy = Arc::clone(&accept_limiter);
                        let host_ips_copy = Arc::clone(&accept_host_ips);
                        let app_copy = app.clone();
                        thread::spawn(move || {
                            handle_connection(
                                client_id,
                                stream,
                                addr.ip(),
                                pin_copy,
                                host_ips_copy,
                                clients_copy,
                                count_copy,
                                handshake_guard,
                                shutdown_copy,
                                state_copy,
                                rejection_copy,
                                limiter_copy,
                                app_copy,
                            );
                        });
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(25));
                    }
                    Err(_) => {
                        thread::sleep(Duration::from_millis(60));
                    }
                }
            }
        });

        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "Remote server lock poisoned".to_string())?;
        *guard = Some(RunningServer {
            port,
            pin,
            host_ips,
            shutdown,
            accept_handle: Some(accept_handle),
            clients,
            client_count,
            last_state_json,
            last_rejection,
        });
        let status = guard
            .as_ref()
            .map(Self::snapshot_status_from_server)
            .unwrap_or_else(|| RemoteServerStatus {
                running: false,
                port: DEFAULT_REMOTE_PORT,
                host_ips: Vec::new(),
                primary_ip: None,
                pin: String::new(),
                ws_url: None,
                client_count: 0,
                error: None,
                last_rejection: None,
            });
        Ok(status)
    }

    pub fn stop(&self) -> RemoteServerStatus {
        let taken = self.inner.lock().ok().and_then(|mut guard| guard.take());
        if let Some(mut srv) = taken {
            srv.shutdown.store(true, Ordering::Relaxed);
            disconnect_clients(&srv.clients, &srv.client_count, WS_CLOSE_GOING_AWAY, "Server stopped");
            if let Some(handle) = srv.accept_handle.take() {
                // Join outside `self.inner` lock so the listener socket is fully dropped before return.
                let _ = handle.join();
            }
        }
        self.status()
    }

    pub fn broadcast_text(&self, payload_json: &str, cache_as_state: bool) {
        let (clients_arc, count_arc, state_arc) = {
            let Ok(guard) = self.inner.lock() else { return };
            let Some(srv) = guard.as_ref() else { return };
            (
                Arc::clone(&srv.clients),
                Arc::clone(&srv.client_count),
                Arc::clone(&srv.last_state_json),
            )
        };

        if cache_as_state {
            if let Ok(mut last) = state_arc.lock() {
                *last = Some(payload_json.to_string());
            }
        }

        // Snapshot mailboxes while holding `clients` briefly; never do socket I/O under the lock.
        let targets: Vec<(u64, Arc<ClientMailbox>, Arc<AtomicBool>)> = {
            let Ok(list) = clients_arc.lock() else { return };
            if list.is_empty() {
                return;
            }
            list.iter()
                .map(|c| (c.id, Arc::clone(&c.mailbox), Arc::clone(&c.removed)))
                .collect()
        };

        let frame = encode_ws_text_frame(payload_json);
        let mut dead_ids = Vec::new();
        for (id, mailbox, removed) in targets {
            let ok = if cache_as_state {
                mailbox.enqueue_state(frame.clone())
            } else {
                mailbox.enqueue_preview(frame.clone())
            };
            if !ok {
                dead_ids.push(id);
                if !removed.swap(true, Ordering::AcqRel) {
                    atomic_saturating_dec(&count_arc, Ordering::AcqRel, Ordering::Relaxed);
                }
            }
        }

        if !dead_ids.is_empty() {
            if let Ok(mut list) = clients_arc.lock() {
                list.retain(|c| !dead_ids.contains(&c.id));
            }
        }
    }
}

#[cfg(windows)]
fn os_random_u32() -> Result<u32, String> {
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptGenRandom(
            h_algorithm: *mut std::ffi::c_void,
            pb_buffer: *mut u8,
            cb_buffer: u32,
            dw_flags: u32,
        ) -> i32;
    }
    let mut buf = [0u8; 4];
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            buf.as_mut_ptr(),
            buf.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status != 0 {
        return Err(format!("OS CSPRNG failed (NTSTATUS 0x{:08X})", status as u32));
    }
    Ok(u32::from_le_bytes(buf))
}

#[cfg(unix)]
fn os_random_u32() -> Result<u32, String> {
    let mut file = std::fs::File::open("/dev/urandom")
        .map_err(|e| format!("Failed to open /dev/urandom: {}", e))?;
    let mut buf = [0u8; 4];
    file.read_exact(&mut buf)
        .map_err(|e| format!("Failed to read /dev/urandom: {}", e))?;
    Ok(u32::from_le_bytes(buf))
}

#[cfg(not(any(windows, unix)))]
fn os_random_u32() -> Result<u32, String> {
    Err("No supported OS CSPRNG available on this platform".to_string())
}

fn generate_session_pin() -> Result<String, String> {
    // Rejection sampling avoids modulo bias across the 900,000 six-digit PIN space.
    const RANGE: u32 = 900_000;
    const LIMIT: u32 = u32::MAX - (u32::MAX % RANGE);
    for _ in 0..32 {
        let raw = os_random_u32()?;
        if raw < LIMIT {
            return Ok(format!("{:06}", (raw % RANGE) + 100_000));
        }
    }
    Err("CSPRNG failed to produce an unbiased session PIN".to_string())
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn detect_lan_ips() -> Vec<String> {
    let mut ips: Vec<String> = Vec::new();
    // Prefer structured Windows adapter enumeration first so physical Wi-Fi/Ethernet
    // adapters with a default gateway outrank virtual/VPN adapters (WSL, Hyper-V, Tailscale).
    #[cfg(windows)]
    let excluded_virtual: Vec<String> = {
        let (preferred, virtual_ips) = detect_windows_ipconfig_ipv4s();
        for ip in preferred {
            if is_usable_lan_ipv4(&ip) && !ips.contains(&ip) {
                ips.push(ip);
            }
        }
        virtual_ips
    };
    #[cfg(not(windows))]
    let excluded_virtual: Vec<String> = Vec::new();

    // Probe common LAN/hotspot/internet routing targets (UDP connect sends zero packets).
    const PROBE_TARGETS: &[&str] = &[
        "8.8.8.8:80",
        "1.1.1.1:80",
        "192.168.1.1:80",
        "192.168.0.1:80",
        "192.168.43.1:80",
        "192.168.137.1:80",
        "172.20.10.1:80",
        "10.0.0.1:80",
        "10.255.255.255:1",
    ];
    for target in PROBE_TARGETS {
        if let Ok(socket) = UdpSocket::bind("0.0.0.0:0") {
            if socket.connect(target).is_ok() {
                if let Ok(local) = socket.local_addr() {
                    let ip = local.ip().to_string();
                    if is_usable_lan_ipv4(&ip)
                        && !excluded_virtual.contains(&ip)
                        && !ips.contains(&ip)
                    {
                        ips.push(ip);
                    }
                }
            }
        }
    }

    // Sort deterministically: (0) real Wi-Fi/Ethernet LAN, (1) Mobile Hotspot, (2) USB/other.
    ips.sort_by_key(|ip| lan_ip_rank(ip));

    // Only include virtual/VPN adapters as a last resort when no physical LAN IP exists.
    if ips.is_empty() {
        for ip in excluded_virtual {
            if is_usable_lan_ipv4(&ip) && !ips.contains(&ip) {
                ips.push(ip);
            }
        }
    }
    if ips.is_empty() {
        ips.push("127.0.0.1".to_string());
    }
    ips
}

fn is_usable_lan_ipv4(ip: &str) -> bool {
    let Ok(addr) = ip.parse::<Ipv4Addr>() else {
        return false;
    };
    let octets = addr.octets();
    // Exclude unspecified, loopback, APIPA link-local, multicast, and reserved ranges.
    if octets[0] == 0 || octets[0] == 127 || octets[0] >= 224 {
        return false;
    }
    if octets[0] == 169 && octets[1] == 254 {
        return false;
    }
    // Exclude RFC 6598 CGNAT / Tailscale carrier-grade range (100.64.0.0/10).
    if octets[0] == 100 && (64..=127).contains(&octets[1]) {
        return false;
    }
    true
}

fn is_private_lan_ipv4(ip: &str) -> bool {
    let Ok(addr) = ip.parse::<Ipv4Addr>() else {
        return false;
    };
    addr.is_private()
}

fn is_hotspot_subnet_ipv4(ip: &str) -> bool {
    let Ok(addr) = ip.parse::<Ipv4Addr>() else {
        return false;
    };
    let [a, b, c, _] = addr.octets();
    // Windows Mobile Hotspot (192.168.137.*), Android Hotspot (192.168.43.*, 192.168.225.*),
    // and iPhone Personal Hotspot (172.20.10.*).
    (a == 192 && b == 168 && matches!(c, 137 | 43 | 225)) || (a == 172 && b == 20 && c == 10)
}

/// Deterministic fallback priority for detected desktop IPv4 addresses:
/// 0 = regular private Wi-Fi/Ethernet LAN
/// 1 = common mobile hotspot subnets
/// 2 = USB tethering / remaining usable IPv4 addresses
fn lan_ip_rank(ip: &str) -> u8 {
    if is_hotspot_subnet_ipv4(ip) {
        1
    } else if is_private_lan_ipv4(ip) {
        0
    } else {
        2
    }
}

fn is_virtual_or_vpn_adapter(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    const EXCLUDED_KEYWORDS: &[&str] = &[
        "wsl",
        "hyper-v",
        "vethernet",
        "virtualbox",
        "vbox",
        "vmware",
        "docker",
        "loopback",
        "bluetooth",
        "tailscale",
        "wireguard",
        "zerotier",
        "tap-",
        "tun",
        "npcap",
        "vpn",
        "teredo",
        "isatap",
        "pseudo-interface",
        "nordlynx",
        "protonvpn",
        "hamachi",
        "radmin",
    ];
    EXCLUDED_KEYWORDS.iter().any(|kw| lower.contains(kw))
}

fn strip_ipconfig_preferred_suffix(raw: &str) -> &str {
    let trimmed = raw.trim();
    trimmed
        .split(|c: char| c.is_whitespace() || c == '(')
        .find(|tok| !tok.is_empty())
        .unwrap_or(trimmed)
}

fn is_ipconfig_disconnected_line(lower: &str) -> bool {
    const DISCONNECTED_LABELS: &[&str] = &[
        "media disconnected",
        "média déconnecté",
        "media deconnecte",
        "media desconectado",
        "mídia desconectada",
        "medium getrennt",
        "supporto disconnesso",
    ];
    DISCONNECTED_LABELS.iter().any(|label| lower.contains(label))
}

fn is_ipconfig_default_gateway_line(lower: &str) -> bool {
    const GATEWAY_LABELS: &[&str] = &[
        "default gateway",
        "passerelle par défaut",
        "passerelle par defaut",
        "puerta de enlace",
        "standardgateway",
        "gateway predefinito",
        "gateway padrão",
        "gateway padrao",
    ];
    GATEWAY_LABELS.iter().any(|label| lower.contains(label))
}

fn is_wifi_or_ethernet_adapter(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    const ADAPTER_LABELS: &[&str] = &[
        "wi-fi",
        "wifi",
        "wireless",
        "sans fil",
        "inalámbrica",
        "inalambrica",
        "drahtlos",
        "sem fio",
        "ethernet",
    ];
    ADAPTER_LABELS.iter().any(|label| lower.contains(label))
}

/// Parses `ipconfig` text into `(preferred_physical_ips, virtual_or_vpn_ips)`.
/// Kept platform-independent so adapter filtering and case-insensitive `(Preferred)`
/// handling can be verified by unit tests on Linux CI as well as Windows.
fn parse_windows_ipconfig_output(text: &str) -> (Vec<String>, Vec<String>) {
    struct AdapterBlock {
        name: String,
        ipv4s: Vec<String>,
        has_gateway: bool,
        disconnected: bool,
    }

    let mut adapters: Vec<AdapterBlock> = Vec::new();
    let mut current: Option<AdapterBlock> = None;

    for raw_line in text.lines() {
        let line = raw_line.trim_end();
        if line.trim().is_empty() {
            continue;
        }
        let is_indented = line.starts_with(' ') || line.starts_with('\t');
        if !is_indented && line.ends_with(':') {
            if let Some(block) = current.take() {
                adapters.push(block);
            }
            current = Some(AdapterBlock {
                name: line.trim_end_matches(':').to_string(),
                ipv4s: Vec::new(),
                has_gateway: false,
                disconnected: false,
            });
            continue;
        }

        let Some(block) = current.as_mut() else {
            continue;
        };
        let lower = line.to_ascii_lowercase();
        if is_ipconfig_disconnected_line(&lower) {
            block.disconnected = true;
            continue;
        }
        if lower.contains("ipv4") {
            if let Some((_, rhs)) = line.split_once(':') {
                let candidate = strip_ipconfig_preferred_suffix(rhs);
                if is_usable_lan_ipv4(candidate)
                    && !block.ipv4s.iter().any(|ip| ip == candidate)
                {
                    block.ipv4s.push(candidate.to_string());
                }
            }
        } else if is_ipconfig_default_gateway_line(&lower) {
            if let Some((_, rhs)) = line.split_once(':') {
                if !rhs.trim().is_empty() {
                    block.has_gateway = true;
                }
            }
        }
    }
    if let Some(block) = current {
        adapters.push(block);
    }

    let mut tier_physical_gw_private = Vec::new();
    let mut tier_physical_gw_other = Vec::new();
    let mut tier_physical_no_gw_private = Vec::new();
    let mut tier_physical_no_gw_other = Vec::new();
    let mut virtual_ips = Vec::new();

    for adapter in adapters {
        if adapter.disconnected || adapter.ipv4s.is_empty() {
            continue;
        }
        let is_virtual = is_virtual_or_vpn_adapter(&adapter.name);
        let is_wifi_or_eth = is_wifi_or_ethernet_adapter(&adapter.name);

        for ip in adapter.ipv4s {
            if is_virtual {
                if !virtual_ips.contains(&ip) {
                    virtual_ips.push(ip);
                }
                continue;
            }
            let priv_ip = is_private_lan_ipv4(&ip);
            let target = match (adapter.has_gateway, priv_ip) {
                (true, true) => &mut tier_physical_gw_private,
                (true, false) => &mut tier_physical_gw_other,
                (false, true) => &mut tier_physical_no_gw_private,
                (false, false) => &mut tier_physical_no_gw_other,
            };
            if !target.contains(&ip) {
                if is_wifi_or_eth && adapter.has_gateway && priv_ip {
                    target.insert(0, ip);
                } else {
                    target.push(ip);
                }
            }
        }
    }

    let mut preferred = Vec::new();
    for tier in [
        tier_physical_gw_private,
        tier_physical_gw_other,
        tier_physical_no_gw_private,
        tier_physical_no_gw_other,
    ] {
        for ip in tier {
            if !preferred.contains(&ip) {
                preferred.push(ip);
            }
        }
    }
    preferred.sort_by_key(|ip| lan_ip_rank(ip));
    (preferred, virtual_ips)
}

#[cfg(windows)]
fn detect_windows_ipconfig_ipv4s() -> (Vec<String>, Vec<String>) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let Ok(output) = std::process::Command::new("ipconfig")
        .creation_flags(CREATE_NO_WINDOW)
        .output()
    else {
        return (Vec::new(), Vec::new());
    };
    let text = String::from_utf8_lossy(&output.stdout);
    parse_windows_ipconfig_output(&text)
}

fn percent_decode_query_value(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn extract_query_token(request_line: &str) -> Option<String> {
    let path = request_line.split_whitespace().nth(1)?;
    let (_, query) = path.split_once('?')?;
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == "token" || k == "pin" {
                return Some(percent_decode_query_value(v));
            }
        }
    }
    None
}

fn is_valid_host_header(host: Option<&str>) -> bool {
    let Some(h) = host else { return false };
    let trimmed = h.trim();
    if trimmed.is_empty() || trimmed.len() > 255 {
        return false;
    }
    trimmed
        .bytes()
        .all(|b| b > 0x20 && b < 0x7F && b != b'/' && b != b'\\' && b != b'@')
}

fn is_valid_origin_port(port: &str) -> bool {
    !port.is_empty()
        && port.bytes().all(|b| b.is_ascii_digit())
        && matches!(port.parse::<u16>(), Ok(1..=65535))
}

fn parse_origin_host(authority: &str) -> Option<&str> {
    if authority.is_empty()
        || authority.contains('@')
        || authority.contains('\\')
        || authority.contains('?')
        || authority.contains('#')
    {
        return None;
    }
    if authority.starts_with('[') {
        let end = authority.find(']')?;
        let host = &authority[..=end];
        let rest = &authority[end + 1..];
        if !rest.is_empty() {
            let port = rest.strip_prefix(':')?;
            if !is_valid_origin_port(port) {
                return None;
            }
        }
        return Some(host);
    }
    match authority.split_once(':') {
        Some((host, port)) => {
            if host.is_empty() || !is_valid_origin_port(port) {
                return None;
            }
            Some(host)
        }
        None => Some(authority),
    }
}

fn is_allowed_origin(origin: Option<&str>, server_ips: &[String]) -> bool {
    let Some(raw) = origin else {
        // Native non-browser clients (e.g., direct WebSocket clients) omit Origin.
        return true;
    };
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("null")
        || trimmed.bytes().any(|b| b <= 0x20 || b == 0x7F)
    {
        return false;
    }
    let Some((scheme, rest)) = trimmed.split_once("://") else {
        return false;
    };
    // RFC 6454 Origin headers contain scheme://host[:port] with no path/query/fragment
    // (tolerate at most a single trailing slash).
    let authority = match rest.split_once('/') {
        Some((auth, "")) => auth,
        Some(_) => return false,
        None => rest,
    };
    let origin_host = match parse_origin_host(authority) {
        Some(h) => h.to_ascii_lowercase(),
        None => return false,
    };
    let scheme_lower = scheme.to_ascii_lowercase();

    if matches!(scheme_lower.as_str(), "capacitor" | "ionic") && origin_host == "localhost" {
        return true;
    }
    if matches!(scheme_lower.as_str(), "http" | "https")
        && matches!(
            origin_host.as_str(),
            "localhost" | "127.0.0.1" | "[::1]" | "tauri.localhost"
        )
    {
        return true;
    }
    if scheme_lower == "http" {
        if server_ips
            .iter()
            .any(|ip| ip.eq_ignore_ascii_case(&origin_host))
        {
            return true;
        }
    }
    false
}

fn is_valid_ws_key(key: &str) -> bool {
    let trimmed = key.trim();
    if trimmed.len() != 24 {
        return false;
    }
    base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .map(|decoded| decoded.len() == 16)
        .unwrap_or(false)
}

fn header_contains_token(header_val: Option<&str>, token: &str) -> bool {
    header_val
        .map(|v| {
            v.split(',')
                .any(|part| part.trim().eq_ignore_ascii_case(token))
        })
        .unwrap_or(false)
}

fn is_valid_command_id(val: Option<&serde_json::Value>) -> Option<String> {
    let s = val?.as_str()?;
    if s.is_empty() || s.len() > MAX_COMMAND_ID_LEN || s.chars().any(|c| c.is_control()) {
        return None;
    }
    Some(s.to_string())
}

fn clamp_rounded_i64(val: Option<&serde_json::Value>, min: f64, max: f64) -> Option<i64> {
    let n = val?.as_f64()?;
    if !n.is_finite() {
        return None;
    }
    Some(n.clamp(min, max).round() as i64)
}

/// Strict server-side allowlist mirroring `src/lib/remoteProtocol.ts:sanitizeRemoteCommand`.
/// Returns a canonicalized JSON value safe to emit to the desktop UI, or `None` to drop.
fn validate_remote_command(raw: &serde_json::Value) -> Option<serde_json::Value> {
    let obj = raw.as_object()?;
    let cmd_type = obj.get("type")?.as_str()?;
    match cmd_type {
        "REQUEST_STATE" | "TAP_BPM" | "STOP_ALL_LAYERS" => {
            Some(serde_json::json!({ "type": cmd_type }))
        }
        "SET_BLACKOUT" | "SET_FLASH" | "SET_MASTER_MUTE" | "SET_PARALLEL" | "SET_AUDIO_REACT" => {
            let value = obj.get("value")?.as_bool()?;
            Some(serde_json::json!({ "type": cmd_type, "value": value }))
        }
        "SET_MASTER_OPACITY" | "SET_MASTER_VOLUME" => {
            let value = clamp_rounded_i64(obj.get("value"), 0.0, 100.0)?;
            Some(serde_json::json!({ "type": cmd_type, "value": value }))
        }
        "SET_TRANSITION_MS" => {
            let value = clamp_rounded_i64(obj.get("value"), 0.0, 5000.0)?;
            Some(serde_json::json!({ "type": cmd_type, "value": value }))
        }
        "SET_TRANSITION_TYPE" => {
            let value = obj.get("value")?.as_str()?;
            if matches!(value, "crossfade" | "dip-to-black" | "additive" | "wipe") {
                Some(serde_json::json!({ "type": cmd_type, "value": value }))
            } else {
                None
            }
        }
        "SET_FIT_MODE" => {
            let value = obj.get("value")?.as_str()?;
            if matches!(value, "contain" | "cover") {
                Some(serde_json::json!({ "type": cmd_type, "value": value }))
            } else {
                None
            }
        }
        "TRIGGER_CLIP" => {
            let deck_id = is_valid_command_id(obj.get("deckId"))?;
            let clip_id = is_valid_command_id(obj.get("clipId"))?;
            Some(serde_json::json!({
                "type": "TRIGGER_CLIP",
                "deckId": deck_id,
                "clipId": clip_id
            }))
        }
        "TOGGLE_LAYER" => {
            let layer_id = is_valid_command_id(obj.get("layerId"))?;
            let enabled = obj.get("enabled")?.as_bool()?;
            Some(serde_json::json!({
                "type": "TOGGLE_LAYER",
                "layerId": layer_id,
                "enabled": enabled
            }))
        }
        "SET_LAYER_OPACITY" => {
            let layer_id = is_valid_command_id(obj.get("layerId"))?;
            let opacity = clamp_rounded_i64(obj.get("opacity"), 0.0, 100.0)?;
            Some(serde_json::json!({
                "type": "SET_LAYER_OPACITY",
                "layerId": layer_id,
                "opacity": opacity
            }))
        }
        "SET_LAYER_BLEND" => {
            let layer_id = is_valid_command_id(obj.get("layerId"))?;
            let blend_mode = obj.get("blendMode")?.as_str()?;
            if matches!(blend_mode, "normal" | "screen" | "add" | "multiply") {
                Some(serde_json::json!({
                    "type": "SET_LAYER_BLEND",
                    "layerId": layer_id,
                    "blendMode": blend_mode
                }))
            } else {
                None
            }
        }
        "MOVE_LAYER" => {
            let layer_id = is_valid_command_id(obj.get("layerId"))?;
            let direction = obj.get("direction")?.as_str()?;
            if matches!(direction, "up" | "down") {
                Some(serde_json::json!({
                    "type": "MOVE_LAYER",
                    "layerId": layer_id,
                    "direction": direction
                }))
            } else {
                None
            }
        }
        "REMOVE_LAYER" => {
            let layer_id = is_valid_command_id(obj.get("layerId"))?;
            Some(serde_json::json!({
                "type": "REMOVE_LAYER",
                "layerId": layer_id
            }))
        }
        _ => None,
    }
}

fn cors_header_line(origin: Option<&str>, server_ips: &[String]) -> String {
    if let Some(o) = origin {
        if is_allowed_origin(Some(o), server_ips) {
            return format!(
                "Access-Control-Allow-Origin: {}\r\nAccess-Control-Allow-Private-Network: true\r\nVary: Origin\r\n",
                o.trim()
            );
        }
    }
    String::new()
}

fn build_preflight_response(
    origin: Option<&str>,
    server_ips: &[String],
    request_private_network: bool,
) -> (&'static str, String) {
    if let Some(o) = origin {
        if !is_allowed_origin(Some(o), server_ips) {
            return ("403 Forbidden", String::new());
        }
        let vary = if request_private_network {
            "Vary: Origin, Access-Control-Request-Private-Network\r\n"
        } else {
            "Vary: Origin\r\n"
        };
        let extra = format!(
            "Access-Control-Allow-Origin: {}\r\nAccess-Control-Allow-Private-Network: true\r\n{}Access-Control-Allow-Methods: GET, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type\r\n",
            o.trim(),
            vary
        );
        return ("204 No Content", extra);
    }

    let mut extra = String::new();
    if request_private_network {
        extra.push_str(
            "Access-Control-Allow-Private-Network: true\r\nVary: Origin, Access-Control-Request-Private-Network\r\n",
        );
    }
    extra.push_str(
        "Access-Control-Allow-Methods: GET, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type\r\n",
    );
    ("204 No Content", extra)
}

#[derive(Debug, Default)]
struct ParsedHandshakeHeaders {
    ws_key: Option<String>,
    ws_version: Option<String>,
    upgrade_hdr: Option<String>,
    connection_hdr: Option<String>,
    host_hdr: Option<String>,
    origin_hdr: Option<String>,
    request_private_network: bool,
    header_ok: bool,
    headers_terminated: bool,
}

fn parse_http_headers(reader: &mut impl BufRead) -> Result<ParsedHandshakeHeaders, ReadLineError> {
    let mut parsed = ParsedHandshakeHeaders {
        header_ok: true,
        ..ParsedHandshakeHeaders::default()
    };
    let mut ac_req_pna_hdr: Option<String> = None;

    for _ in 0..MAX_HTTP_HEADER_LINES {
        let line = match read_bounded_line(reader, MAX_HTTP_LINE_BYTES) {
            Ok(Some(l)) => l,
            Ok(None) => break,
            Err(ReadLineError::Timeout) => return Err(ReadLineError::Timeout),
            Err(ReadLineError::Invalid) => {
                parsed.header_ok = false;
                break;
            }
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            parsed.headers_terminated = true;
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            let name = k.trim();
            let value = v.trim();
            // RFC 9110 §7.6.1: multiple Connection fields are equivalent to a comma-separated list.
            if name.eq_ignore_ascii_case("connection") {
                match parsed.connection_hdr.as_mut() {
                    Some(existing) => {
                        if existing.len().saturating_add(value.len()).saturating_add(2)
                            > MAX_HTTP_LINE_BYTES
                        {
                            parsed.header_ok = false;
                            break;
                        }
                        existing.push_str(", ");
                        existing.push_str(value);
                    }
                    None => {
                        parsed.connection_hdr = Some(value.to_string());
                    }
                }
                continue;
            }
            let target = if name.eq_ignore_ascii_case("sec-websocket-key") {
                Some(&mut parsed.ws_key)
            } else if name.eq_ignore_ascii_case("sec-websocket-version") {
                Some(&mut parsed.ws_version)
            } else if name.eq_ignore_ascii_case("upgrade") {
                Some(&mut parsed.upgrade_hdr)
            } else if name.eq_ignore_ascii_case("host") {
                Some(&mut parsed.host_hdr)
            } else if name.eq_ignore_ascii_case("origin") {
                Some(&mut parsed.origin_hdr)
            } else if name.eq_ignore_ascii_case("access-control-request-private-network") {
                Some(&mut ac_req_pna_hdr)
            } else {
                // Allow modern WebView headers (Sec-Fetch-*, User-Agent, Accept-*, etc.) cleanly.
                None
            };
            if let Some(slot) = target {
                // Reject duplicate security-sensitive headers instead of silently overwriting.
                if slot.is_some() {
                    parsed.header_ok = false;
                    break;
                }
                *slot = Some(value.to_string());
            }
        }
    }

    parsed.request_private_network = ac_req_pna_hdr
        .as_deref()
        .map(|v| v.trim().eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    Ok(parsed)
}

fn validate_ws_upgrade_headers(
    req_method: &str,
    headers: &ParsedHandshakeHeaders,
    ws_key: &str,
) -> bool {
    req_method.eq_ignore_ascii_case("GET")
        && is_valid_host_header(headers.host_hdr.as_deref())
        && header_contains_token(headers.upgrade_hdr.as_deref(), "websocket")
        && header_contains_token(headers.connection_hdr.as_deref(), "upgrade")
        && headers.ws_version.as_deref().map(str::trim) == Some("13")
        && is_valid_ws_key(ws_key)
}

fn write_http_response(
    stream: &mut TcpStream,
    status: &str,
    content_type: Option<&str>,
    extra_headers: &str,
    body: &str,
) {
    let ct_line = content_type
        .map(|ct| format!("Content-Type: {}\r\n", ct))
        .unwrap_or_default();
    let resp = format!(
        "HTTP/1.1 {}\r\n{}{}Cache-Control: no-store\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
        status,
        ct_line,
        extra_headers,
        body.len(),
        body
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
    let _ = stream.shutdown(Shutdown::Both);
}

/// Computes the RFC 6455 `Sec-WebSocket-Accept` value using SHA-1.
/// Minimal pure-Rust SHA-1 implementation keeps Cargo.toml free of extra crates.
pub fn compute_ws_accept(key: &str) -> String {
    let mut data = key.trim().as_bytes().to_vec();
    data.extend_from_slice(WS_GUID.as_bytes());
    let digest = sha1_bytes(&data);
    base64::engine::general_purpose::STANDARD.encode(digest)
}

fn sha1_bytes(input: &[u8]) -> [u8; 20] {
    let mut h0: u32 = 0x67452301;
    let mut h1: u32 = 0xEFCDAB89;
    let mut h2: u32 = 0x98BADCFE;
    let mut h3: u32 = 0x10325476;
    let mut h4: u32 = 0xC3D2E1F0;

    let bit_len = (input.len() as u64) * 8;
    let mut msg = input.to_vec();
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }

        let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
        for (i, &word) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A827999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDCu32),
                _ => (b ^ c ^ d, 0xCA62C1D6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(word);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    let mut out = [0u8; 20];
    out[0..4].copy_from_slice(&h0.to_be_bytes());
    out[4..8].copy_from_slice(&h1.to_be_bytes());
    out[8..12].copy_from_slice(&h2.to_be_bytes());
    out[12..16].copy_from_slice(&h3.to_be_bytes());
    out[16..20].copy_from_slice(&h4.to_be_bytes());
    out
}

pub fn encode_ws_text_frame(text: &str) -> Vec<u8> {
    let payload = text.as_bytes();
    let len = payload.len();
    let mut frame = Vec::with_capacity(len + 10);
    frame.push(0x81); // FIN + text frame
    if len <= 125 {
        frame.push(len as u8);
    } else if len <= u16::MAX as usize {
        frame.push(126);
        frame.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        frame.push(127);
        frame.extend_from_slice(&(len as u64).to_be_bytes());
    }
    frame.extend_from_slice(payload);
    frame
}

fn encode_ws_close_frame(code: u16, reason: &str) -> Vec<u8> {
    let max_reason_bytes = 123usize;
    let mut reason_end = reason.len().min(max_reason_bytes);
    while reason_end > 0 && !reason.is_char_boundary(reason_end) {
        reason_end -= 1;
    }
    let reason_bytes = &reason.as_bytes()[..reason_end];
    let payload_len = 2 + reason_bytes.len();
    let mut frame = Vec::with_capacity(payload_len + 2);
    frame.push(0x88); // FIN + close opcode
    frame.push(payload_len as u8);
    frame.extend_from_slice(&code.to_be_bytes());
    frame.extend_from_slice(reason_bytes);
    frame
}

enum ReadFrameOutcome {
    Frame(u8, Vec<u8>),
    Timeout,
    Closed,
}

fn write_http_503_nonblocking(stream: &mut TcpStream, body: &str) {
    let _ = stream.set_nonblocking(true);
    let resp = format!(
        "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body
    );
    let _ = stream.write(resp.as_bytes());
    let _ = stream.shutdown(Shutdown::Both);
}

#[derive(Debug, PartialEq, Eq)]
enum ReadLineError {
    Timeout,
    Invalid,
}

fn read_bounded_line(
    reader: &mut impl BufRead,
    max_bytes: usize,
) -> Result<Option<String>, ReadLineError> {
    let mut buf = Vec::with_capacity(max_bytes.min(256));
    let mut total = 0usize;
    loop {
        let available = match reader.fill_buf() {
            Ok(b) => b,
            Err(ref e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut =>
            {
                return Err(ReadLineError::Timeout);
            }
            Err(_) => return Err(ReadLineError::Invalid),
        };
        if available.is_empty() {
            return if total == 0 {
                Ok(None)
            } else {
                String::from_utf8(buf)
                    .map(Some)
                    .map_err(|_| ReadLineError::Invalid)
            };
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let take = pos + 1;
            if total.saturating_add(take) > max_bytes {
                return Err(ReadLineError::Invalid);
            }
            buf.extend_from_slice(&available[..take]);
            reader.consume(take);
            return String::from_utf8(buf)
                .map(Some)
                .map_err(|_| ReadLineError::Invalid);
        }
        let avail_len = available.len();
        if total.saturating_add(avail_len) > max_bytes {
            return Err(ReadLineError::Invalid);
        }
        buf.extend_from_slice(available);
        total = total.saturating_add(avail_len);
        reader.consume(avail_len);
    }
}

fn read_ws_frame(reader: &mut impl Read) -> ReadFrameOutcome {
    let mut header = [0u8; 2];
    match reader.read_exact(&mut header) {
        Ok(()) => {}
        Err(ref e)
            if e.kind() == std::io::ErrorKind::WouldBlock
                || e.kind() == std::io::ErrorKind::TimedOut =>
        {
            return ReadFrameOutcome::Timeout;
        }
        Err(_) => return ReadFrameOutcome::Closed,
    }
    let fin = (header[0] & 0x80) != 0;
    let rsv = header[0] & 0x70;
    let opcode = header[0] & 0x0F;
    let masked = (header[1] & 0x80) != 0;
    let mut len = (header[1] & 0x7F) as usize;

    // RFC 6455 §5.1/§5.2: Reject unmasked client frames, reserved bits, and fragmented frames.
    if !masked || !fin || rsv != 0 {
        return ReadFrameOutcome::Closed;
    }

    if opcode >= 0x8 && len > 125 {
        return ReadFrameOutcome::Closed;
    }

    if len == 126 {
        let mut ext = [0u8; 2];
        if reader.read_exact(&mut ext).is_err() {
            return ReadFrameOutcome::Closed;
        }
        len = u16::from_be_bytes(ext) as usize;
    } else if len == 127 {
        let mut ext = [0u8; 8];
        if reader.read_exact(&mut ext).is_err() {
            return ReadFrameOutcome::Closed;
        }
        let len64 = u64::from_be_bytes(ext);
        if len64 > MAX_WS_FRAME_BYTES as u64 {
            return ReadFrameOutcome::Closed;
        }
        len = len64 as usize;
    }

    if len > MAX_WS_FRAME_BYTES {
        return ReadFrameOutcome::Closed;
    }

    let mut mask = [0u8; 4];
    if reader.read_exact(&mut mask).is_err() {
        return ReadFrameOutcome::Closed;
    }

    let mut payload = vec![0u8; len];
    if reader.read_exact(&mut payload).is_err() {
        return ReadFrameOutcome::Closed;
    }
    for (i, b) in payload.iter_mut().enumerate() {
        *b ^= mask[i % 4];
    }
    ReadFrameOutcome::Frame(opcode, payload)
}

#[allow(clippy::too_many_arguments)]
fn handle_connection(
    client_id: u64,
    mut stream: TcpStream,
    peer_ip: IpAddr,
    pin_ref: Arc<Mutex<String>>,
    host_ips_ref: Arc<Mutex<(Vec<String>, Instant)>>,
    clients: Arc<Mutex<Vec<ClientHandle>>>,
    client_count: Arc<AtomicUsize>,
    handshake_guard: HandshakeGuard,
    shutdown: Arc<AtomicBool>,
    last_state_json: Arc<Mutex<Option<String>>>,
    last_rejection: Arc<Mutex<Option<String>>>,
    auth_limiter: Arc<Mutex<AuthRateLimiter>>,
    app: AppHandle,
) {
    // Ensure blocking mode + TCP_NODELAY even if called directly in tests.
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));

    let mut reader = match stream.try_clone() {
        Ok(s) => BufReader::new(s),
        Err(_) => return,
    };

    let request_line = match read_bounded_line(&mut reader, MAX_HTTP_LINE_BYTES) {
        Ok(Some(line)) if !line.trim().is_empty() => line,
        Err(ReadLineError::Timeout) => {
            write_http_response(&mut stream, "408 Request Timeout", None, "", "");
            return;
        }
        _ => {
            record_rejection(&last_rejection, "400 header");
            write_http_response(&mut stream, "400 Bad Request", None, "", "");
            return;
        }
    };

    let headers = match parse_http_headers(&mut reader) {
        Ok(parsed) => parsed,
        Err(ReadLineError::Timeout) => {
            write_http_response(&mut stream, "408 Request Timeout", None, "", "");
            return;
        }
        Err(ReadLineError::Invalid) => {
            record_rejection(&last_rejection, "400 header");
            write_http_response(&mut stream, "400 Bad Request", None, "", "");
            return;
        }
    };

    if !headers.header_ok || !headers.headers_terminated {
        record_rejection(&last_rejection, "400 header");
        write_http_response(&mut stream, "400 Bad Request", None, "", "");
        return;
    }

    let req_method = request_line.split_whitespace().next().unwrap_or("");
    let req_path = request_line
        .split_whitespace()
        .nth(1)
        .unwrap_or("/")
        .split('?')
        .next()
        .unwrap_or("/");
    let server_ips = host_ips_ref
        .lock()
        .ok()
        .map(|guard| guard.0.clone())
        .unwrap_or_default();
    let cors_line = cors_header_line(headers.origin_hdr.as_deref(), &server_ips);

    if req_method.eq_ignore_ascii_case("OPTIONS") {
        if req_path != "/ping" && req_path != "/health" {
            write_http_response(&mut stream, "404 Not Found", None, &cors_line, "");
            return;
        }
        let (status, extra) = build_preflight_response(
            headers.origin_hdr.as_deref(),
            &server_ips,
            headers.request_private_network,
        );
        if status == "403 Forbidden" {
            record_rejection(&last_rejection, "403 origin");
        }
        write_http_response(&mut stream, status, None, &extra, "");
        return;
    }

    let Some(ref key) = headers.ws_key else {
        if req_method.eq_ignore_ascii_case("GET") && (req_path == "/ping" || req_path == "/health") {
            let body = r#"{"ok":true,"app":"VJexa","protocol":1}"#;
            write_http_response(
                &mut stream,
                "200 OK",
                Some("application/json"),
                &cors_line,
                body,
            );
            return;
        }
        write_http_response(&mut stream, "404 Not Found", None, &cors_line, "");
        return;
    };

    if req_path != "/ws" {
        write_http_response(&mut stream, "404 Not Found", None, "", "");
        return;
    }

    // Strict RFC 6455 & HTTP header checks BEFORE upgrading or authenticating.
    if !validate_ws_upgrade_headers(req_method, &headers, key) {
        record_rejection(&last_rejection, "400 header");
        write_http_response(&mut stream, "400 Bad Request", None, "", "");
        return;
    }

    if !is_allowed_origin(headers.origin_hdr.as_deref(), &server_ips) {
        record_rejection(&last_rejection, "403 origin");
        write_http_response(
            &mut stream,
            "403 Forbidden",
            Some("application/json"),
            "",
            r#"{"type":"AUTH_ERROR","message":"Origin not allowed"}"#,
        );
        return;
    }

    let now = Instant::now();
    if let Ok(mut limiter) = auth_limiter.lock() {
        if limiter.is_locked(peer_ip, now) {
            record_rejection(&last_rejection, "429 rate-limit");
            let retry_after = format!("Retry-After: {}\r\n", limiter.retry_after_secs(peer_ip, now));
            write_http_response(
                &mut stream,
                "429 Too Many Requests",
                Some("application/json"),
                &retry_after,
                r#"{"type":"AUTH_ERROR","message":"Too many failed attempts. Try again shortly."}"#,
            );
            return;
        }
    }

    let token = extract_query_token(&request_line).unwrap_or_default();
    let expected_pin = pin_ref.lock().ok().map(|p| p.clone()).unwrap_or_default();
    if expected_pin.is_empty() || !constant_time_eq(&token, &expected_pin) {
        let locked_retry = auth_limiter
            .lock()
            .ok()
            .and_then(|mut limiter| {
                if limiter.record_failure(peer_ip, now) {
                    Some(limiter.retry_after_secs(peer_ip, now))
                } else {
                    None
                }
            });
        if let Some(secs) = locked_retry {
            record_rejection(&last_rejection, "429 rate-limit");
            let retry_after = format!("Retry-After: {}\r\n", secs);
            write_http_response(
                &mut stream,
                "429 Too Many Requests",
                Some("application/json"),
                &retry_after,
                r#"{"type":"AUTH_ERROR","message":"Too many failed attempts. Try again shortly."}"#,
            );
        } else {
            record_rejection(&last_rejection, "401 pin");
            write_http_response(
                &mut stream,
                "401 Unauthorized",
                Some("application/json"),
                "",
                r#"{"type":"AUTH_ERROR","message":"Invalid PIN"}"#,
            );
        }
        return;
    }

    if let Ok(mut limiter) = auth_limiter.lock() {
        limiter.record_success(peer_ip);
    }

    // Atomically reserve a client slot before completing the upgrade so concurrent
    // handshakes cannot race past MAX_CLIENTS.
    let reserved = loop {
        let current = client_count.load(Ordering::Relaxed);
        if current >= MAX_CLIENTS {
            break false;
        }
        if client_count
            .compare_exchange_weak(current, current + 1, Ordering::AcqRel, Ordering::Relaxed)
            .is_ok()
        {
            break true;
        }
    };
    if !reserved {
        record_rejection(&last_rejection, "503 full");
        write_http_response(
            &mut stream,
            "503 Service Unavailable",
            Some("application/json"),
            "",
            r#"{"type":"AUTH_ERROR","message":"Maximum connected remotes reached"}"#,
        );
        return;
    }

    let accept = compute_ws_accept(key);
    let resp = format!(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n",
        accept
    );
    if stream.write_all(resp.as_bytes()).is_err() {
        atomic_saturating_dec(&client_count, Ordering::AcqRel, Ordering::Relaxed);
        return;
    }

    clear_rejection(&last_rejection);

    // Handshake completed; release pre-auth handshake slot immediately.
    drop(handshake_guard);

    // Move write side into a dedicated non-blocking mailbox writer thread so a
    // slow phone never blocks broadcasts to other clients or ping/pong handling.
    let _ = stream.set_write_timeout(Some(CLIENT_WRITE_TIMEOUT));
    let mailbox = Arc::new(ClientMailbox::new());
    let removed = Arc::new(AtomicBool::new(false));
    if let Ok(mut list) = clients.lock() {
        list.push(ClientHandle {
            id: client_id,
            mailbox: Arc::clone(&mailbox),
            removed: Arc::clone(&removed),
        });
    }

    // Queue cached state snapshot immediately upon connect.
    if let Ok(last) = last_state_json.lock() {
        if let Some(state_json) = last.as_ref() {
            mailbox.enqueue_state(encode_ws_text_frame(state_json));
        }
    }

    let writer_mailbox = Arc::clone(&mailbox);
    let writer_clients = Arc::clone(&clients);
    let writer_count = Arc::clone(&client_count);
    let writer_removed = Arc::clone(&removed);
    let writer_handle = thread::spawn(move || {
        let mut write_stream = stream;
        loop {
            match writer_mailbox.pop_blocking() {
                OutboundAction::Frame(frame) => {
                    if write_stream.write_all(&frame).is_err() {
                        writer_mailbox.mark_closed();
                        break;
                    }
                }
                OutboundAction::Close(close_frame) => {
                    let _ = write_stream.write_all(&close_frame);
                    let _ = write_stream.flush();
                    break;
                }
                OutboundAction::Exit => break,
            }
        }
        let _ = write_stream.shutdown(Shutdown::Both);
        if let Ok(mut list) = writer_clients.lock() {
            list.retain(|c| c.id != client_id);
        }
        if !writer_removed.swap(true, Ordering::AcqRel) {
            atomic_saturating_dec(&writer_count, Ordering::AcqRel, Ordering::Relaxed);
        }
    });

    let _ = reader.get_ref().set_read_timeout(Some(Duration::from_millis(500)));
    let mut last_rx = Instant::now();

    while !shutdown.load(Ordering::Relaxed) {
        if removed.load(Ordering::Acquire) {
            break;
        }
        match read_ws_frame(&mut reader) {
            ReadFrameOutcome::Timeout => {
                if last_rx.elapsed() >= CLIENT_IDLE_TIMEOUT {
                    break;
                }
                continue;
            }
            ReadFrameOutcome::Closed => break,
            ReadFrameOutcome::Frame(0x8, _) => {
                mailbox.close_quiet();
                break;
            }
            ReadFrameOutcome::Frame(0x9, payload) => {
                last_rx = Instant::now();
                let mut pong = Vec::with_capacity(payload.len().min(125) + 2);
                pong.push(0x8A);
                pong.push(payload.len().min(125) as u8);
                pong.extend_from_slice(&payload[..payload.len().min(125)]);
                if !mailbox.enqueue_control(pong) {
                    break;
                }
            }
            ReadFrameOutcome::Frame(0x1, payload) => {
                last_rx = Instant::now();
                if let Ok(text) = std::str::from_utf8(&payload) {
                    if let Ok(val) = serde_json::from_str::<serde_json::Value>(text) {
                        let cmd = val.get("command").unwrap_or(&val);
                        if cmd.get("type").and_then(|v| v.as_str()) == Some("PING") {
                            if !mailbox.enqueue_control(encode_ws_text_frame(r#"{"type":"PONG"}"#)) {
                                break;
                            }
                        } else if let Some(valid_cmd) = validate_remote_command(cmd) {
                            if let Ok(cmd_str) = serde_json::to_string(&valid_cmd) {
                                let _ = app.emit(REMOTE_COMMAND_EVENT, cmd_str);
                            }
                        }
                    }
                }
            }
            ReadFrameOutcome::Frame(_, _) => {
                last_rx = Instant::now();
            }
        }
    }

    // Preserve any server-queued close frame (4401 / 1001) so the writer thread flushes it first.
    mailbox.close_quiet();
    if let Ok(mut list) = clients.lock() {
        list.retain(|c| c.id != client_id);
    }
    if !removed.swap(true, Ordering::AcqRel) {
        atomic_saturating_dec(&client_count, Ordering::AcqRel, Ordering::Relaxed);
    }
    let _ = writer_handle.join();
    let _ = reader.get_ref().shutdown(Shutdown::Both);
}

#[cfg(any(windows, test))]
fn validate_firewall_port(requested_port: Option<u16>) -> Result<u16, String> {
    let port = requested_port.unwrap_or(DEFAULT_REMOTE_PORT);
    if port < 1024 {
        return Err(format!(
            "Remote port must be between 1024 and 65535 (got {port})."
        ));
    }
    Ok(port)
}

#[cfg(any(windows, test))]
fn port_filter_matches(ports_field: &str, expected_port: u16) -> bool {
    for raw in ports_field.split(',') {
        let token = raw.trim();
        if token.is_empty() {
            continue;
        }
        if token.eq_ignore_ascii_case("any") {
            return true;
        }
        if let Some((start_s, end_s)) = token.split_once('-') {
            if let (Ok(start), Ok(end)) = (
                start_s.trim().parse::<u16>(),
                end_s.trim().parse::<u16>(),
            ) {
                if start <= expected_port && expected_port <= end {
                    return true;
                }
            }
        } else if let Ok(single) = token.parse::<u16>() {
            if single == expected_port {
                return true;
            }
        }
    }
    false
}

#[cfg(any(windows, test))]
fn parse_firewall_check_output(output: &str, expected_port: u16) -> RemoteFirewallStatus {
    let mut rule_present = false;
    let mut allowed_private = false;
    let mut allowed_public = false;
    let mut port_matches = false;

    for raw_line in output.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.splitn(6, '|').collect();
        if parts.len() < 6 {
            continue;
        }
        let enabled = parts[0].trim();
        let direction = parts[1].trim();
        let action = parts[2].trim();
        let profiles = parts[3].trim().to_ascii_lowercase();
        let proto = parts[4].trim();
        let ports = parts[5].trim();

        let is_inbound = direction.eq_ignore_ascii_case("inbound")
            || direction.eq_ignore_ascii_case("in")
            || direction == "1";
        if !is_inbound {
            continue;
        }
        rule_present = true;

        let is_enabled = enabled.eq_ignore_ascii_case("true")
            || enabled.eq_ignore_ascii_case("yes")
            || enabled == "1";
        let is_allow = action.eq_ignore_ascii_case("allow") || action == "2";
        if !is_enabled || !is_allow {
            continue;
        }
        let is_tcp_or_any = proto.eq_ignore_ascii_case("tcp")
            || proto.eq_ignore_ascii_case("any")
            || proto == "6";
        if !is_tcp_or_any {
            continue;
        }
        if !port_filter_matches(ports, expected_port) {
            continue;
        }
        port_matches = true;

        if profiles.contains("any") {
            allowed_private = true;
            allowed_public = true;
        } else if let Ok(mask) = profiles.parse::<u32>() {
            // NetSecurity Profile flags: Any=0, Domain=1, Private=2, Public=4.
            if mask == 0 {
                allowed_private = true;
                allowed_public = true;
            } else {
                if (mask & 2) != 0 {
                    allowed_private = true;
                }
                if (mask & 4) != 0 {
                    allowed_public = true;
                }
            }
        } else {
            if profiles.contains("private") {
                allowed_private = true;
            }
            if profiles.contains("public") {
                allowed_public = true;
            }
        }
    }

    let needs_fix = !allowed_private || !allowed_public || !port_matches;
    RemoteFirewallStatus {
        supported: true,
        rule_present,
        allowed_private,
        allowed_public,
        port_matches,
        needs_fix,
        error: None,
    }
}

#[cfg(any(windows, test))]
fn parse_netsh_firewall_output(output: &str, expected_port: u16) -> RemoteFirewallStatus {
    let mut rule_present = false;
    let mut allowed_private = false;
    let mut allowed_public = false;
    let mut port_matches = false;

    let mut cur_enabled: Option<bool> = None;
    let mut cur_inbound: Option<bool> = None;
    let mut cur_allow: Option<bool> = None;
    let mut cur_profiles = String::new();
    let mut cur_proto = String::new();
    let mut cur_ports = String::new();
    let mut saw_field = false;

    let flush_rule = |saw: &mut bool,
                      enabled: &mut Option<bool>,
                      inbound: &mut Option<bool>,
                      allow: &mut Option<bool>,
                      profiles: &mut String,
                      proto: &mut String,
                      ports: &mut String,
                      rule_present: &mut bool,
                      allowed_private: &mut bool,
                      allowed_public: &mut bool,
                      port_matches: &mut bool| {
        if !*saw {
            return;
        }
        *saw = false;
        let is_in = inbound.unwrap_or(false);
        let is_en = enabled.unwrap_or(false);
        let is_al = allow.unwrap_or(false);
        if is_in {
            *rule_present = true;
            let p_lower = proto.trim().to_ascii_lowercase();
            let proto_ok = p_lower == "tcp" || p_lower == "any" || p_lower == "6" || p_lower.contains("tous");
            if is_en && is_al && proto_ok && port_filter_matches(ports, expected_port) {
                *port_matches = true;
                let prof = profiles.to_ascii_lowercase();
                if prof.contains("any") || prof.contains("tous") {
                    *allowed_private = true;
                    *allowed_public = true;
                } else {
                    if prof.contains("private") || prof.contains("privé") || prof.contains("priv") {
                        *allowed_private = true;
                    }
                    if prof.contains("public") {
                        *allowed_public = true;
                    }
                }
            }
        }
        *enabled = None;
        *inbound = None;
        *allow = None;
        profiles.clear();
        proto.clear();
        ports.clear();
    };

    for raw_line in output.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with("---") {
            continue;
        }
        let Some((k, v)) = line.split_once(':') else {
            continue;
        };
        let key = k.trim().to_ascii_lowercase();
        let val = v.trim();
        let val_lower = val.to_ascii_lowercase();

        if key == "rule name" || key == "nom de la règle" || key == "nom de la regle" {
            flush_rule(
                &mut saw_field,
                &mut cur_enabled,
                &mut cur_inbound,
                &mut cur_allow,
                &mut cur_profiles,
                &mut cur_proto,
                &mut cur_ports,
                &mut rule_present,
                &mut allowed_private,
                &mut allowed_public,
                &mut port_matches,
            );
            continue;
        }

        if key == "enabled" || key == "activé" || key == "active" {
            saw_field = true;
            cur_enabled = Some(
                val_lower == "yes" || val_lower == "true" || val_lower == "oui" || val_lower == "1",
            );
        } else if key == "direction" {
            saw_field = true;
            cur_inbound = Some(
                val_lower == "in" || val_lower == "inbound" || val_lower == "entrant" || val_lower == "1",
            );
        } else if key == "action" {
            saw_field = true;
            cur_allow = Some(val_lower == "allow" || val_lower == "autoriser" || val_lower == "2");
        } else if key == "profiles" || key == "profils" {
            saw_field = true;
            cur_profiles = val.to_string();
        } else if key == "protocol" || key == "protocole" {
            saw_field = true;
            cur_proto = val.to_string();
        } else if key == "localport" || key == "port local" {
            saw_field = true;
            cur_ports = val.to_string();
        }
    }

    flush_rule(
        &mut saw_field,
        &mut cur_enabled,
        &mut cur_inbound,
        &mut cur_allow,
        &mut cur_profiles,
        &mut cur_proto,
        &mut cur_ports,
        &mut rule_present,
        &mut allowed_private,
        &mut allowed_public,
        &mut port_matches,
    );

    let needs_fix = !allowed_private || !allowed_public || !port_matches;
    RemoteFirewallStatus {
        supported: true,
        rule_present,
        allowed_private,
        allowed_public,
        port_matches,
        needs_fix,
        error: None,
    }
}

#[cfg(any(windows, test))]
fn ps_single_quote_escape(raw: &str) -> Result<String, String> {
    if raw.chars().any(|c| c.is_control()) {
        return Err("Executable path contains unsupported control characters.".to_string());
    }
    Ok(raw.replace('\'', "''"))
}

#[cfg(any(windows, test))]
fn build_allow_firewall_script(port: u16, exe_path: Option<&str>) -> Result<String, String> {
    let name_escaped = ps_single_quote_escape(REMOTE_FIREWALL_RULE_NAME)?;
    let program_arg = match exe_path {
        Some(path) if !path.trim().is_empty() => {
            let escaped = ps_single_quote_escape(path.trim())?;
            format!(" -Program '{escaped}'")
        }
        _ => String::new(),
    };
    // Omit -Enabled because New-NetFirewallRule defaults to Enabled=True, avoiding string-to-enum quirks.
    Ok(format!(
        "$ErrorActionPreference = 'Stop'; \
         Get-NetFirewallRule -DisplayName '{name_escaped}' -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue; \
         New-NetFirewallRule -DisplayName '{name_escaped}' -Direction Inbound -Action Allow -Protocol TCP -LocalPort {port} -Profile Private,Public{program_arg} | Out-Null"
    ))
}

#[cfg(any(windows, test))]
fn encode_powershell_utf16_base64(script: &str) -> String {
    let mut utf16_bytes = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        utf16_bytes.extend_from_slice(&unit.to_le_bytes());
    }
    base64::engine::general_purpose::STANDARD.encode(utf16_bytes)
}

#[cfg(any(windows, test))]
fn build_check_firewall_script(port: u16, exe_path: Option<&str>) -> Result<String, String> {
    let name_escaped = ps_single_quote_escape(REMOTE_FIREWALL_RULE_NAME)?;
    let exe_check = match exe_path {
        Some(path) if !path.trim().is_empty() => {
            let escaped = ps_single_quote_escape(path.trim())?;
            format!("$exe = '{escaped}'; ")
        }
        _ => "$exe = ''; ".to_string(),
    };
    Ok(format!(
        "$ErrorActionPreference = 'Stop'; {exe_check}\
         $seen = @{{}}; \
         $candidates = @(); \
         function Test-InAllow($r) {{ \
           if (-not $r) {{ return $false }}; \
           $d = \"$($r.Direction)\"; $a = \"$($r.Action)\"; $e = \"$($r.Enabled)\"; \
           return (($d -ieq 'Inbound' -or $d -eq '1') -and ($a -ieq 'Allow' -or $a -eq '2') -and ($e -ieq 'True' -or $e -eq '1')) \
         }}; \
         $named = Get-NetFirewallRule -DisplayName '{name_escaped}' -ErrorAction SilentlyContinue; \
         if ($named) {{ \
           foreach ($r in @($named)) {{ \
             if ($r -and $r.Name -and -not $seen.ContainsKey($r.Name)) {{ $seen[$r.Name] = $true; $candidates += $r }} \
           }} \
         }}; \
         if ($exe) {{ \
           $appFilters = Get-NetFirewallApplicationFilter -Program $exe -ErrorAction SilentlyContinue; \
           if ($appFilters) {{ \
             foreach ($af in @($appFilters)) {{ \
               try {{ \
                 $r = $af | Get-NetFirewallRule -ErrorAction SilentlyContinue; \
                 if ($r -and $r.Name -and (Test-InAllow $r) -and -not $seen.ContainsKey($r.Name)) {{ \
                   $seen[$r.Name] = $true; $candidates += $r \
                 }} \
               }} catch {{}} \
             }} \
           }} \
         }}; \
         $portFilters = Get-NetFirewallPortFilter -Protocol TCP -ErrorAction SilentlyContinue | Where-Object {{ $_.LocalPort -eq '{port}' }}; \
         if ($portFilters) {{ \
           foreach ($pf in @($portFilters)) {{ \
             try {{ \
               $r = $pf | Get-NetFirewallRule -ErrorAction SilentlyContinue; \
               if ($r -and $r.Name -and (Test-InAllow $r) -and -not $seen.ContainsKey($r.Name)) {{ \
                 $af = $r | Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue; \
                 if (-not $af -or -not $af.Program -or $af.Program -eq 'Any' -or ($exe -and $af.Program -ieq $exe)) {{ \
                   $seen[$r.Name] = $true; $candidates += $r \
                 }} \
               }} \
             }} catch {{}} \
           }} \
         }}; \
         foreach ($r in @($candidates)) {{ \
           try {{ \
             $pf = $r | Get-NetFirewallPortFilter -ErrorAction SilentlyContinue; \
             $ports = if ($pf -and $pf.LocalPort) {{ (@($pf.LocalPort) -join ',') }} else {{ 'Any' }}; \
             $proto = if ($pf -and $pf.Protocol) {{ \"$($pf.Protocol)\" }} else {{ 'Any' }}; \
             Write-Output \"$($r.Enabled)|$($r.Direction)|$($r.Action)|$($r.Profile)|$proto|$ports\" \
           }} catch {{}} \
         }}"
    ))
}

#[cfg(windows)]
fn check_firewall_via_netsh(port: u16) -> Option<RemoteFirewallStatus> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let name_arg = format!("name={REMOTE_FIREWALL_RULE_NAME}");
    let out = std::process::Command::new("netsh")
        .args(["advfirewall", "firewall", "show", "rule", &name_arg])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let parsed = parse_netsh_firewall_output(&stdout, port);
    if parsed.rule_present {
        Some(parsed)
    } else {
        None
    }
}

#[cfg(windows)]
pub fn check_remote_firewall_status(requested_port: Option<u16>) -> RemoteFirewallStatus {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let port = match validate_firewall_port(requested_port) {
        Ok(p) => p,
        Err(err) => {
            return RemoteFirewallStatus {
                supported: true,
                rule_present: false,
                allowed_private: false,
                allowed_public: false,
                port_matches: false,
                needs_fix: true,
                error: Some(err),
            };
        }
    };

    let exe_owned = std::env::current_exe()
        .ok()
        .filter(|p| p.is_file())
        .and_then(|p| p.to_str().map(|s| s.to_string()));
    let script = match build_check_firewall_script(port, exe_owned.as_deref()) {
        Ok(s) => s,
        Err(err) => {
            return RemoteFirewallStatus {
                supported: true,
                rule_present: false,
                allowed_private: false,
                allowed_public: false,
                port_matches: false,
                needs_fix: true,
                error: Some(err),
            };
        }
    };
    let encoded = encode_powershell_utf16_base64(&script);

    let output = match std::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-ExecutionPolicy",
            "Bypass",
            "-EncodedCommand",
            &encoded,
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
    {
        Ok(out) => out,
        Err(err) => {
            if let Some(netsh_status) = check_firewall_via_netsh(port) {
                return netsh_status;
            }
            return RemoteFirewallStatus {
                supported: true,
                rule_present: false,
                allowed_private: false,
                allowed_public: false,
                port_matches: false,
                needs_fix: true,
                error: Some(format!("Could not inspect Windows Firewall: {err}")),
            };
        }
    };

    if !output.status.success() {
        if let Some(netsh_status) = check_firewall_via_netsh(port) {
            return netsh_status;
        }
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return RemoteFirewallStatus {
            supported: true,
            rule_present: false,
            allowed_private: false,
            allowed_public: false,
            port_matches: false,
            needs_fix: true,
            error: Some(if stderr.is_empty() {
                "Windows Firewall status check failed.".to_string()
            } else {
                stderr
            }),
        };
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let parsed = parse_firewall_check_output(&stdout, port);
    if !parsed.rule_present || parsed.needs_fix {
        if let Some(netsh_status) = check_firewall_via_netsh(port) {
            if !netsh_status.needs_fix || (!parsed.rule_present && netsh_status.rule_present) {
                return netsh_status;
            }
        }
    }
    parsed
}

#[cfg(not(windows))]
pub fn check_remote_firewall_status(_requested_port: Option<u16>) -> RemoteFirewallStatus {
    RemoteFirewallStatus {
        supported: false,
        rule_present: false,
        allowed_private: false,
        allowed_public: false,
        port_matches: false,
        needs_fix: false,
        error: None,
    }
}

#[cfg(windows)]
pub fn allow_remote_firewall_port(requested_port: Option<u16>) -> Result<RemoteFirewallStatus, String> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;

    #[repr(C)]
    struct ShellExecuteInfoW {
        cb_size: u32,
        f_mask: u32,
        hwnd: *mut c_void,
        lp_verb: *const u16,
        lp_file: *const u16,
        lp_parameters: *const u16,
        lp_directory: *const u16,
        n_show: i32,
        h_inst_app: *mut c_void,
        lp_id_list: *mut c_void,
        lp_class: *const u16,
        hkey_class: *mut c_void,
        dw_hot_key: u32,
        h_icon_or_monitor: *mut c_void,
        h_process: *mut c_void,
    }

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteExW(info: *mut ShellExecuteInfoW) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn WaitForSingleObject(handle: *mut c_void, milliseconds: u32) -> u32;
        fn GetExitCodeProcess(handle: *mut c_void, exit_code: *mut u32) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
        fn GetLastError() -> u32;
    }

    const SEE_MASK_NOCLOSEPROCESS: u32 = 0x0000_0040;
    const SW_HIDE: i32 = 0;
    const ERROR_CANCELLED: u32 = 1223;
    const WAIT_OBJECT_0: u32 = 0;

    fn to_wide_null(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    let port = validate_firewall_port(requested_port)?;
    let exe_owned = std::env::current_exe()
        .ok()
        .filter(|p| p.is_file())
        .and_then(|p| p.to_str().map(|s| s.to_string()));
    let script = build_allow_firewall_script(port, exe_owned.as_deref())?;
    let encoded = encode_powershell_utf16_base64(&script);
    let params = format!(
        "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -EncodedCommand {encoded}"
    );

    let verb_w = to_wide_null("runas");
    let file_w = to_wide_null("powershell.exe");
    let params_w = to_wide_null(&params);

    let mut info = ShellExecuteInfoW {
        cb_size: std::mem::size_of::<ShellExecuteInfoW>() as u32,
        f_mask: SEE_MASK_NOCLOSEPROCESS,
        hwnd: std::ptr::null_mut(),
        lp_verb: verb_w.as_ptr(),
        lp_file: file_w.as_ptr(),
        lp_parameters: params_w.as_ptr(),
        lp_directory: std::ptr::null(),
        n_show: SW_HIDE,
        h_inst_app: std::ptr::null_mut(),
        lp_id_list: std::ptr::null_mut(),
        lp_class: std::ptr::null(),
        hkey_class: std::ptr::null_mut(),
        dw_hot_key: 0,
        h_icon_or_monitor: std::ptr::null_mut(),
        h_process: std::ptr::null_mut(),
    };

    // SAFETY: All wide string buffers live for the duration of ShellExecuteExW and info.cb_size matches the C layout.
    let ok = unsafe { ShellExecuteExW(&mut info) };
    if ok == 0 {
        let code = unsafe { GetLastError() };
        if code == ERROR_CANCELLED {
            return Err("Firewall permission was canceled.".to_string());
        }
        return Err(format!("Could not launch firewall prompt (Windows error {code})."));
    }

    if !info.h_process.is_null() {
        let wait_res = unsafe { WaitForSingleObject(info.h_process, 20_000) };
        let mut exit_code: u32 = 1;
        let got_exit = if wait_res == WAIT_OBJECT_0 {
            unsafe { GetExitCodeProcess(info.h_process, &mut exit_code) != 0 }
        } else {
            false
        };
        unsafe { CloseHandle(info.h_process) };

        if wait_res != WAIT_OBJECT_0 {
            return Err("Timed out waiting for Windows Firewall update.".to_string());
        }
        if !got_exit || exit_code != 0 {
            return Err(format!(
                "Windows Firewall rule update failed (exit code {exit_code})."
            ));
        }
    }

    Ok(check_remote_firewall_status(Some(port)))
}

#[cfg(not(windows))]
pub fn allow_remote_firewall_port(_requested_port: Option<u16>) -> Result<RemoteFirewallStatus, String> {
    Err("Automatic firewall setup is only available on Windows.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;

    #[test]
    fn rfc6455_ws_accept_matches_spec_vector() {
        let key = "dGhlIHNhbXBsZSBub25jZQ==";
        assert_eq!(compute_ws_accept(key), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
    }

    #[test]
    fn constant_time_eq_compares_strictly() {
        assert!(constant_time_eq("482913", "482913"));
        assert!(!constant_time_eq("482913", "482914"));
        assert!(!constant_time_eq("482913", "48291"));
    }

    #[test]
    fn extract_query_token_reads_and_decodes_token_and_pin() {
        assert_eq!(
            extract_query_token("GET /ws?token=654321 HTTP/1.1"),
            Some("654321".to_string())
        );
        assert_eq!(
            extract_query_token("GET /ws?foo=1&pin=123456 HTTP/1.1"),
            Some("123456".to_string())
        );
        assert_eq!(
            extract_query_token("GET /ws?token=12%33456 HTTP/1.1"),
            Some("123456".to_string())
        );
        assert_eq!(extract_query_token("GET /ws HTTP/1.1"), None);
    }

    #[test]
    fn csprng_pin_is_six_digits_and_in_range() {
        let pin = generate_session_pin().expect("OS CSPRNG should succeed");
        assert_eq!(pin.len(), 6);
        assert!(pin.chars().all(|c| c.is_ascii_digit()));
        let numeric: u32 = pin.parse().unwrap();
        assert!((100_000..=999_999).contains(&numeric));
    }

    #[test]
    fn auth_rate_limiter_locks_out_after_threshold_and_resets_on_success() {
        let mut limiter = AuthRateLimiter::new();
        let ip = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 50));
        let start = Instant::now();
        for _ in 0..(MAX_AUTH_FAILURES - 1) {
            assert!(!limiter.record_failure(ip, start));
            assert!(!limiter.is_locked(ip, start));
        }
        assert!(limiter.record_failure(ip, start));
        assert!(limiter.is_locked(ip, start + Duration::from_secs(10)));
        assert!(!limiter.is_locked(ip, start + AUTH_LOCKOUT + Duration::from_secs(1)));

        limiter.record_failure(ip, start + AUTH_LOCKOUT + Duration::from_secs(2));
        limiter.record_success(ip);
        assert!(!limiter.is_locked(ip, start + AUTH_LOCKOUT + Duration::from_secs(2)));
    }

    #[test]
    fn validates_websocket_headers_and_origins() {
        let server_ips = vec!["192.168.1.25".to_string()];
        assert!(is_valid_host_header(Some("192.168.1.25:8787")));
        assert!(!is_valid_host_header(Some("bad host")));
        assert!(!is_valid_host_header(None));

        assert!(is_valid_ws_key("dGhlIHNhbXBsZSBub25jZQ=="));
        assert!(!is_valid_ws_key("not-valid"));

        assert!(header_contains_token(Some("keep-alive, Upgrade"), "upgrade"));
        assert!(!header_contains_token(Some("close"), "upgrade"));

        assert!(is_allowed_origin(None, &server_ips));
        assert!(is_allowed_origin(Some("http://localhost"), &server_ips));
        assert!(is_allowed_origin(Some("capacitor://localhost"), &server_ips));
        assert!(is_allowed_origin(Some("http://192.168.1.25:3000"), &server_ips));
        assert!(!is_allowed_origin(Some("https://evil.example.com"), &server_ips));
        assert!(!is_allowed_origin(Some("http://evil.example.com"), &server_ips));
        assert!(!is_allowed_origin(Some("http://localhost@evil.example.com"), &server_ips));
        assert!(!is_allowed_origin(Some("http://localhost\\evil.example.com"), &server_ips));
        assert!(!is_allowed_origin(Some("http://localhost:99999"), &server_ips));
        assert!(!is_allowed_origin(Some("http://localhost:0"), &server_ips));
        assert!(!is_allowed_origin(Some("http://localhost\r\nX-Test: 1"), &server_ips));
        assert!(!is_allowed_origin(Some("http://localhost/path"), &server_ips));
        assert!(!is_allowed_origin(Some("http://localhost?a=1"), &server_ips));
        assert!(!is_allowed_origin(Some("http://[::1]:bad"), &server_ips));
        assert!(is_allowed_origin(Some("http://[::1]:8787"), &server_ips));
        assert!(!is_allowed_origin(Some("null"), &server_ips));
    }

    #[test]
    fn validates_remote_commands_strictly() {
        let clamped = validate_remote_command(&serde_json::json!({
            "type": "SET_MASTER_OPACITY",
            "value": 150.4
        }))
        .unwrap();
        assert_eq!(clamped["value"], 100);

        assert!(validate_remote_command(&serde_json::json!({
            "type": "SET_BLACKOUT",
            "value": true
        }))
        .is_some());
        assert!(validate_remote_command(&serde_json::json!({
            "type": "SET_BLACKOUT",
            "value": "true"
        }))
        .is_none());
        assert!(validate_remote_command(&serde_json::json!({
            "type": "SET_TRANSITION_TYPE",
            "value": "invalid"
        }))
        .is_none());
        assert!(validate_remote_command(&serde_json::json!({
            "type": "EVAL_JS",
            "code": "alert(1)"
        }))
        .is_none());
        assert!(validate_remote_command(&serde_json::json!({
            "type": "TRIGGER_CLIP",
            "deckId": "d1",
            "clipId": "c1"
        }))
        .is_some());
        assert!(validate_remote_command(&serde_json::json!({
            "type": "TRIGGER_CLIP",
            "deckId": "",
            "clipId": "c1"
        }))
        .is_none());
    }

    #[test]
    fn parses_windows_ipconfig_case_insensitively_and_filters_virtual_adapters() {
        let sample = "\
Ethernet adapter vEthernet (WSL):

   Connection-specific DNS Suffix  . :
   IPv4 Address. . . . . . . . . . . : 172.24.16.1(Preferred)
   Subnet Mask . . . . . . . . . . . : 255.255.240.0
   Default Gateway . . . . . . . . . :

Unknown adapter Tailscale:

   IPv4 Address. . . . . . . . . . . : 100.88.12.34(Preferred)
   Default Gateway . . . . . . . . . :

Ethernet adapter Ethernet 2:

   Media State . . . . . . . . . . . : Media disconnected

Wireless LAN adapter Wi-Fi:

   IPv4 Address. . . . . . . . . . . : 192.168.1.42(Preferred)
   Subnet Mask . . . . . . . . . . . : 255.255.255.0
   Default Gateway . . . . . . . . . : 192.168.1.1
";
        let (preferred, virtual_ips) = parse_windows_ipconfig_output(sample);
        assert_eq!(preferred, vec!["192.168.1.42".to_string()]);
        assert!(virtual_ips.contains(&"172.24.16.1".to_string()));
        assert!(!virtual_ips.contains(&"100.88.12.34".to_string())); // CGNAT excluded
        assert!(is_usable_lan_ipv4("192.168.1.42"));
        assert!(!is_usable_lan_ipv4("100.88.12.34"));
        assert!(!is_usable_lan_ipv4("169.254.1.1"));
        assert!(!is_usable_lan_ipv4("127.0.0.1"));
    }

    #[test]
    fn encode_ws_text_frame_handles_small_and_medium_payloads() {
        let small = encode_ws_text_frame("hi");
        assert_eq!(small, vec![0x81, 0x02, b'h', b'i']);

        let medium_text = "a".repeat(200);
        let medium = encode_ws_text_frame(&medium_text);
        assert_eq!(medium[0], 0x81);
        assert_eq!(medium[1], 126);
        assert_eq!(u16::from_be_bytes([medium[2], medium[3]]), 200);
        assert_eq!(medium.len(), 204);
    }

    #[test]
    fn encode_ws_close_frame_encodes_code_and_bounds_reason() {
        let frame = encode_ws_close_frame(WS_CLOSE_PIN_CHANGED, "PIN changed");
        assert_eq!(frame[0], 0x88);
        assert_eq!(frame[1] as usize, 2 + "PIN changed".len());
        assert_eq!(u16::from_be_bytes([frame[2], frame[3]]), 4401);
        assert_eq!(&frame[4..], b"PIN changed");

        let long_reason = "é".repeat(100); // 200 UTF-8 bytes
        let bounded = encode_ws_close_frame(WS_CLOSE_GOING_AWAY, &long_reason);
        assert_eq!(bounded[0], 0x88);
        assert!(bounded[1] <= 125);
        assert!(std::str::from_utf8(&bounded[4..]).is_ok());
    }

    #[test]
    fn outbound_queue_coalesces_state_drops_old_preview_and_prioritizes_close() {
        let mut q = OutboundQueue::new();
        assert!(q.enqueue_preview(vec![1]));
        assert!(q.enqueue_preview(vec![2]));
        assert!(q.enqueue_state(vec![10]));
        assert!(q.enqueue_state(vec![20]));
        assert!(q.enqueue_control(vec![99]));

        // Control goes first, then latest state, then latest preview.
        assert!(matches!(q.next_action(), Some(OutboundAction::Frame(v)) if v == vec![99]));
        assert!(matches!(q.next_action(), Some(OutboundAction::Frame(v)) if v == vec![20]));
        assert!(matches!(q.next_action(), Some(OutboundAction::Frame(v)) if v == vec![2]));
        assert!(q.next_action().is_none());

        // Close preempts queued data frames and blocks further writes.
        assert!(q.enqueue_preview(vec![3]));
        q.request_close(Some(encode_ws_close_frame(WS_CLOSE_PIN_CHANGED, "PIN changed")));
        assert!(!q.enqueue_state(vec![30]));
        assert!(matches!(q.next_action(), Some(OutboundAction::Close(v)) if v[0] == 0x88));
        assert!(matches!(q.next_action(), Some(OutboundAction::Exit)));
    }

    #[test]
    fn read_bounded_line_rejects_oversized_and_distinguishes_timeout() {
        let mut ok_reader = std::io::Cursor::new(b"GET /ws HTTP/1.1\r\n");
        assert_eq!(
            read_bounded_line(&mut ok_reader, 64),
            Ok(Some("GET /ws HTTP/1.1\r\n".to_string()))
        );
        assert_eq!(read_bounded_line(&mut ok_reader, 64), Ok(None));

        let oversized = vec![b'A'; 128];
        let mut bad_reader = std::io::Cursor::new(oversized);
        assert_eq!(
            read_bounded_line(&mut bad_reader, 64),
            Err(ReadLineError::Invalid)
        );

        struct TimeoutReader;
        impl Read for TimeoutReader {
            fn read(&mut self, _buf: &mut [u8]) -> std::io::Result<usize> {
                Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "timeout"))
            }
        }
        impl BufRead for TimeoutReader {
            fn fill_buf(&mut self) -> std::io::Result<&[u8]> {
                Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "timeout"))
            }
            fn consume(&mut self, _amt: usize) {}
        }
        assert_eq!(
            read_bounded_line(&mut TimeoutReader, 64),
            Err(ReadLineError::Timeout)
        );
    }

    #[test]
    fn auth_rate_limiter_preserves_locked_ip_during_eviction() {
        let mut limiter = AuthRateLimiter::new();
        let start = Instant::now();
        let locked_ip = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 200));
        for _ in 0..MAX_AUTH_FAILURES {
            limiter.record_failure(locked_ip, start);
        }
        assert!(limiter.is_locked(locked_ip, start));
        let retry_secs = limiter.retry_after_secs(locked_ip, start + Duration::from_secs(15));
        assert!((44..=46).contains(&retry_secs));

        // Fill table past MAX_AUTH_TRACKED_IPS with single-failure unlocked IPs.
        let later = start + Duration::from_secs(1);
        for i in 0..(MAX_AUTH_TRACKED_IPS as u32 + 10) {
            let ip = IpAddr::V4(Ipv4Addr::new(
                10,
                ((i >> 16) & 0xFF) as u8,
                ((i >> 8) & 0xFF) as u8,
                (i & 0xFF) as u8,
            ));
            limiter.record_failure(ip, later);
        }
        assert!(limiter.is_locked(locked_ip, later));
    }

    #[test]
    fn read_ws_frame_enforces_mask_fin_rsv_and_control_limits() {
        let make_masked = |b0: u8, payload: &[u8]| -> Vec<u8> {
            let mask = [0x11, 0x22, 0x33, 0x44];
            let mut out = vec![b0, 0x80 | (payload.len() as u8)];
            out.extend_from_slice(&mask);
            for (i, &b) in payload.iter().enumerate() {
                out.push(b ^ mask[i % 4]);
            }
            out
        };

        // Valid masked text frame (FIN=1, RSV=0, opcode=1)
        let valid = make_masked(0x81, b"hi");
        match read_ws_frame(&mut std::io::Cursor::new(valid)) {
            ReadFrameOutcome::Frame(0x1, payload) => assert_eq!(payload, b"hi"),
            _ => panic!("expected valid masked text frame"),
        }

        // Unmasked frame rejected
        assert!(matches!(
            read_ws_frame(&mut std::io::Cursor::new(vec![0x81, 0x02, b'h', b'i'])),
            ReadFrameOutcome::Closed
        ));
        // Fragmented frame (FIN=0) rejected
        assert!(matches!(
            read_ws_frame(&mut std::io::Cursor::new(make_masked(0x01, b"hi"))),
            ReadFrameOutcome::Closed
        ));
        // Non-zero RSV rejected
        assert!(matches!(
            read_ws_frame(&mut std::io::Cursor::new(make_masked(0x91, b"hi"))),
            ReadFrameOutcome::Closed
        ));
        // Control frame with length 126 rejected
        assert!(matches!(
            read_ws_frame(&mut std::io::Cursor::new(vec![0x89, 0xFE, 0x00, 0x7E])),
            ReadFrameOutcome::Closed
        ));
    }

    #[test]
    fn strip_ipconfig_preferred_suffix_handles_localized_labels() {
        assert_eq!(strip_ipconfig_preferred_suffix("192.168.1.42(Preferred)"), "192.168.1.42");
        assert_eq!(strip_ipconfig_preferred_suffix("192.168.1.42 (preferred)"), "192.168.1.42");
        assert_eq!(strip_ipconfig_preferred_suffix("192.168.1.42(Bevorzugt)"), "192.168.1.42");
        assert_eq!(strip_ipconfig_preferred_suffix("192.168.1.42 (préféré)"), "192.168.1.42");
    }

    #[test]
    fn ranks_lan_before_hotspot_before_other_ipv4s() {
        assert_eq!(lan_ip_rank("192.168.1.42"), 0);
        assert_eq!(lan_ip_rank("10.0.0.15"), 0);
        assert_eq!(lan_ip_rank("172.16.4.12"), 0);
        assert_eq!(lan_ip_rank("192.168.137.1"), 1);
        assert_eq!(lan_ip_rank("192.168.43.100"), 1);
        assert_eq!(lan_ip_rank("192.168.225.25"), 1);
        assert_eq!(lan_ip_rank("172.20.10.2"), 1);
        assert_eq!(lan_ip_rank("203.0.113.10"), 2);

        let sample = "\
Wireless LAN adapter Local Area Connection* 10:

   IPv4 Address. . . . . . . . . . . : 192.168.137.1(Preferred)
   Default Gateway . . . . . . . . . :

Ethernet adapter Remote NDIS:

   IPv4 Address. . . . . . . . . . . : 203.0.113.10(Preferred)
   Default Gateway . . . . . . . . . : 203.0.113.1

Wireless LAN adapter Wi-Fi:

   IPv4 Address. . . . . . . . . . . : 192.168.1.42(Preferred)
   Default Gateway . . . . . . . . . : 192.168.1.1

Wireless LAN adapter Hotspot Client:

   IPv4 Address. . . . . . . . . . . : 172.20.10.2(Preferred)
   Default Gateway . . . . . . . . . : 172.20.10.1
";
        let (preferred, _virtual_ips) = parse_windows_ipconfig_output(sample);
        assert_eq!(
            preferred,
            vec![
                "192.168.1.42".to_string(),
                "172.20.10.2".to_string(),
                "192.168.137.1".to_string(),
                "203.0.113.10".to_string(),
            ]
        );
    }

    #[test]
    fn parse_windows_ipconfig_handles_localized_french_labels() {
        let sample = "\
Carte Ethernet Ethernet 2:

   Statut du média . . . . . . . . . . . . : Média déconnecté

Carte réseau sans fil Wi-Fi:

   Adresse IPv4. . . . . . . . . . . . . . : 192.168.1.101(préféré)
   Passerelle par défaut . . . . . . . . . : 192.168.1.1
";
        let (preferred, virtual_ips) = parse_windows_ipconfig_output(sample);
        assert_eq!(preferred, vec!["192.168.1.101".to_string()]);
        assert!(virtual_ips.is_empty());
    }

    #[test]
    fn firewall_output_parser_handles_private_public_any_and_port_ranges() {
        let none = parse_firewall_check_output("", 8787);
        assert!(!none.rule_present);
        assert!(none.needs_fix);

        let private_only = "True|Inbound|Allow|Private|TCP|8787\n";
        let st_priv = parse_firewall_check_output(private_only, 8787);
        assert!(st_priv.rule_present);
        assert!(st_priv.allowed_private);
        assert!(!st_priv.allowed_public);
        assert!(st_priv.port_matches);
        assert!(st_priv.needs_fix);

        let both = "True|Inbound|Allow|Private, Public|TCP|8787\n";
        let st_both = parse_firewall_check_output(both, 8787);
        assert!(st_both.allowed_private);
        assert!(st_both.allowed_public);
        assert!(st_both.port_matches);
        assert!(!st_both.needs_fix);

        let any_prof = "True|Inbound|Allow|Any|TCP|8780-8790\n";
        let st_any = parse_firewall_check_output(any_prof, 8787);
        assert!(st_any.allowed_private);
        assert!(st_any.allowed_public);
        assert!(st_any.port_matches);
        assert!(!st_any.needs_fix);

        let disabled = "False|Inbound|Allow|Private, Public|TCP|8787\n";
        assert!(parse_firewall_check_output(disabled, 8787).needs_fix);

        let wrong_port = "True|Inbound|Allow|Private, Public|TCP|9999\n";
        assert!(parse_firewall_check_output(wrong_port, 8787).needs_fix);

        // Numeric enum and Profile bitmask variants (Any=0, Private=2, Public=4, TCP=6).
        let bitmask_both = "1|1|2|6|6|8787\n";
        let st_bm_both = parse_firewall_check_output(bitmask_both, 8787);
        assert!(st_bm_both.rule_present);
        assert!(st_bm_both.allowed_private);
        assert!(st_bm_both.allowed_public);
        assert!(!st_bm_both.needs_fix);

        let bitmask_any = "1|1|2|0|TCP|8787\n";
        assert!(!parse_firewall_check_output(bitmask_any, 8787).needs_fix);

        let bitmask_priv_only = "1|1|2|2|TCP|8787\n";
        let st_bm_priv = parse_firewall_check_output(bitmask_priv_only, 8787);
        assert!(st_bm_priv.allowed_private);
        assert!(!st_bm_priv.allowed_public);
        assert!(st_bm_priv.needs_fix);

        let bitmask_disabled = "2|1|2|6|TCP|8787\n";
        assert!(parse_firewall_check_output(bitmask_disabled, 8787).needs_fix);
    }

    #[test]
    fn netsh_firewall_output_parser_handles_english_and_localized_rules() {
        let english = "\
Rule Name:                            VJexa Mobile Remote
----------------------------------------------------------------------
Enabled:                              Yes
Direction:                            In
Profiles:                             Private,Public
Action:                               Allow
Protocol:                             TCP
LocalPort:                            8787
";
        let st_en = parse_netsh_firewall_output(english, 8787);
        assert!(st_en.rule_present);
        assert!(st_en.allowed_private);
        assert!(st_en.allowed_public);
        assert!(st_en.port_matches);
        assert!(!st_en.needs_fix);

        let french_priv = "\
Nom de la règle:                      VJexa Mobile Remote
----------------------------------------------------------------------
Activé:                               Oui
Direction:                            Entrant
Profils:                              Privé
Action:                               Autoriser
Protocole:                            TCP
Port local:                           8787
";
        let st_fr = parse_netsh_firewall_output(french_priv, 8787);
        assert!(st_fr.rule_present);
        assert!(st_fr.allowed_private);
        assert!(!st_fr.allowed_public);
        assert!(st_fr.needs_fix);

        let disabled = "\
Rule Name:                            VJexa Mobile Remote
Enabled:                              No
Direction:                            In
Profiles:                             Private,Public
Action:                               Allow
Protocol:                             TCP
LocalPort:                            8787
";
        assert!(parse_netsh_firewall_output(disabled, 8787).needs_fix);
    }

    #[test]
    fn firewall_script_builder_validates_port_and_escapes_quotes() {
        assert!(validate_firewall_port(Some(80)).is_err());
        assert_eq!(validate_firewall_port(Some(8787)), Ok(8787));
        let script = build_allow_firewall_script(
            8787,
            Some("C:\\Program Files\\VJexa's App\\vjexa.exe"),
        )
        .expect("valid script");
        assert!(script.contains("-Profile Private,Public"));
        assert!(script.contains("-LocalPort 8787"));
        assert!(!script.contains("-Enabled True"));
        assert!(script.contains("VJexa''s App"));
        assert!(build_allow_firewall_script(8787, Some("bad\npath.exe")).is_err());
        let encoded = encode_powershell_utf16_base64("ok");
        assert_eq!(encoded, "bwBrAA==");
    }

    #[test]
    fn ping_and_preflight_emit_pna_headers_only_for_allowed_origins() {
        let server_ips = vec!["192.168.1.101".to_string()];

        // Allowed origins receive CORS + PNA + Vary headers on GET /ping.
        for origin in ["http://localhost", "capacitor://localhost", "http://192.168.1.101:8787"] {
            let cors = cors_header_line(Some(origin), &server_ips);
            assert!(cors.contains(&format!("Access-Control-Allow-Origin: {origin}\r\n")));
            assert!(cors.contains("Access-Control-Allow-Private-Network: true\r\n"));
            assert!(cors.contains("Vary: Origin\r\n"));

            let (status, preflight) = build_preflight_response(Some(origin), &server_ips, true);
            assert_eq!(status, "204 No Content");
            assert!(preflight.contains(&format!("Access-Control-Allow-Origin: {origin}\r\n")));
            assert!(preflight.contains("Access-Control-Allow-Private-Network: true\r\n"));
            assert!(preflight.contains("Vary: Origin, Access-Control-Request-Private-Network\r\n"));
        }

        // Disallowed origin NEVER receives CORS or PNA allow headers.
        assert_eq!(
            cors_header_line(Some("https://evil.example.com"), &server_ips),
            ""
        );
        let (bad_status, bad_preflight) =
            build_preflight_response(Some("https://evil.example.com"), &server_ips, true);
        assert_eq!(bad_status, "403 Forbidden");
        assert!(bad_preflight.is_empty());

        // Non-browser OPTIONS with PNA request header and no Origin emits PNA without wildcard ACAO.
        let (no_origin_status, no_origin_preflight) =
            build_preflight_response(None, &server_ips, true);
        assert_eq!(no_origin_status, "204 No Content");
        assert!(no_origin_preflight.contains("Access-Control-Allow-Private-Network: true\r\n"));
        assert!(!no_origin_preflight.contains("Access-Control-Allow-Origin"));
    }

    #[test]
    fn webview_handshake_headers_with_keep_alive_upgrade_are_accepted() {
        let raw = "\
Host: 192.168.1.101:8787\r\n\
Connection: keep-alive, Upgrade\r\n\
Pragma: no-cache\r\n\
Cache-Control: no-cache\r\n\
User-Agent: Mozilla/5.0 (Linux; Android 15; SM-S928B) AppleWebKit/537.36 Version/4.0 Chrome/135.0.0.0 Mobile Safari/537.36\r\n\
Upgrade: websocket\r\n\
Origin: http://localhost\r\n\
Sec-WebSocket-Version: 13\r\n\
Sec-Fetch-Site: cross-site\r\n\
Sec-Fetch-Mode: websocket\r\n\
Sec-Fetch-Dest: empty\r\n\
Access-Control-Request-Private-Network: true\r\n\
Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits\r\n\
\r\n";
        let mut reader = std::io::Cursor::new(raw.as_bytes());
        let parsed = parse_http_headers(&mut reader).expect("parse should succeed");
        assert!(parsed.header_ok);
        assert!(parsed.headers_terminated);
        assert!(parsed.request_private_network);
        assert_eq!(parsed.origin_hdr.as_deref(), Some("http://localhost"));
        let key = parsed.ws_key.as_deref().expect("ws key present");
        assert!(validate_ws_upgrade_headers("GET", &parsed, key));
    }

    #[test]
    fn rejects_duplicate_security_headers_and_allows_joined_connection_headers() {
        let joined_conn = "\
Host: 192.168.1.101:8787\r\n\
Connection: keep-alive\r\n\
Connection: Upgrade\r\n\
Upgrade: websocket\r\n\
Origin: http://localhost\r\n\
Sec-WebSocket-Version: 13\r\n\
Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
\r\n";
        let parsed_ok =
            parse_http_headers(&mut std::io::Cursor::new(joined_conn.as_bytes())).unwrap();
        assert!(parsed_ok.header_ok);
        assert!(validate_ws_upgrade_headers(
            "GET",
            &parsed_ok,
            parsed_ok.ws_key.as_deref().unwrap()
        ));

        let dup_origin = "\
Host: 192.168.1.101:8787\r\n\
Origin: http://localhost\r\n\
Origin: https://evil.example.com\r\n\
\r\n";
        let parsed_bad =
            parse_http_headers(&mut std::io::Cursor::new(dup_origin.as_bytes())).unwrap();
        assert!(!parsed_bad.header_ok);
    }

    #[test]
    fn firewall_check_script_checks_named_exe_and_port_rules_safely() {
        let script = build_check_firewall_script(
            8787,
            Some("C:\\Program Files\\VJexa's App\\vjexa.exe"),
        )
        .expect("valid check script");
        assert!(script.contains("VJexa Mobile Remote"));
        assert!(script.contains("if ($named)"));
        assert!(script.contains("Get-NetFirewallApplicationFilter -Program $exe"));
        assert!(script.contains("VJexa''s App"));
        assert!(script.contains("LocalPort -eq '8787'"));
        assert!(build_check_firewall_script(8787, Some("bad\nexe.exe")).is_err());
    }
}
