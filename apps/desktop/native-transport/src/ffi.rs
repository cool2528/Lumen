//! Bindings for nativep2p/{webrtc,external,transfer}.h. Each engine stays on its
//! owning thread. The borrowed Bus outlives all its callbacks: Drop stops the
//! worker(s) and waits for active callbacks before the Arc can be released.
use super::*;
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::ptr;

type Handle = *mut c_void;
type Str = *const c_char;
type User = *const Bus;

#[repr(C)]
struct RtcConfig {
    version: u32,
    offer: c_int,
    label: Str,
    bind: Str,
    stun: *const Str,
    count: usize,
    begin: u16,
    end: u16,
    high_water: usize,
    event: extern "C" fn(User, c_int, *const u8, usize, Str, usize),
    user: User,
}

#[repr(C)]
struct RtcTurn {
    url: Str,
    username: Str,
    credential: Str,
}

#[repr(C)]
#[derive(Default)]
struct RtcStats {
    sent: u64,
    received: u64,
    checks: u64,
    failed: u64,
    unreachable: u64,
    requests: u64,
    responses: u64,
    pairs: u32,
    pairs_failed: u32,
    rtt_ms: u32,
    probes: u32,
    mappings_v4: u32,
    mappings_v6: u32,
    local_port: u16,
    remote_port: u16,
    local_type: u8,
    remote_type: u8,
    family: u8,
    mapping_v4: u8,
    mapping_v6: u8,
}

#[repr(C)]
struct ExternalConfig {
    version: u32,
    room: Str,
    offer: c_int,
    bind: Str,
    stun: *const Str,
    count: usize,
    timeout: c_int,
    named_transfer_ids: c_int,
    signal: extern "C" fn(User, *const u8, usize),
    confirm: extern "C" fn(User, Str) -> c_int,
    state: extern "C" fn(User, Str),
    error: extern "C" fn(User, c_int),
    user: User,
}

#[repr(C)]
struct TransferConfig {
    save_dir: Str,
    chunk_size: u32,
    relay_limit: u64,
    relay_bulk: c_int,
    offer: extern "C" fn(User, u64, Str, u64, u32, u64, Str, u64) -> c_int,
    progress: extern "C" fn(User, u64, u64, u64, f64),
    complete: extern "C" fn(User, u64, Str, Str),
    error: extern "C" fn(User, u64, Str),
    user: User,
}

extern "C" {
    fn np2p_rtc_create(config: &RtcConfig) -> Handle;
    fn np2p_rtc_create_turn(config: &RtcConfig, servers: *const RtcTurn, count: usize) -> Handle;
    fn np2p_rtc_probe_stun(peer: Handle, ip: Str, port: u16) -> c_int;
    fn np2p_rtc_get_stats(peer: Handle, stats: *mut RtcStats) -> c_int;
    fn np2p_rtc_start(peer: Handle) -> c_int;
    fn np2p_rtc_description(peer: Handle, offer: c_int, sdp: Str) -> c_int;
    fn np2p_rtc_candidate(peer: Handle, candidate: Str, mid: Str) -> c_int;
    fn np2p_rtc_send(peer: Handle, data: *const u8, size: usize, binary: c_int) -> c_int;
    fn np2p_rtc_destroy(peer: Handle);
    fn np2p_rtc_cleanup();
    fn np2p_identity_create() -> Handle;
    fn np2p_identity_destroy(identity: Handle);
    fn np2p_external_create_with_ice_timeout(
        config: &ExternalConfig,
        identity: Handle,
        no_response_seconds: c_int,
    ) -> Handle;
    fn np2p_identity_public_key(engine: Handle, key: *mut u8) -> c_int;
    fn np2p_external_start(engine: Handle, key: *const u8) -> c_int;
    fn np2p_external_submit(engine: Handle, frame: *const u8, size: usize) -> c_int;
    fn np2p_engine_destroy(engine: Handle);
    fn np2p_diagnostics_json(engine: Handle, buffer: *mut c_char, capacity: usize) -> c_int;
    fn np2p_transfer_create_with_events(
        engine: Handle,
        config: &TransferConfig,
        pause: extern "C" fn(User, u64, c_int),
        verify: extern "C" fn(User, u64, Str, c_int, u64, u64),
    ) -> Handle;
    fn np2p_transfer_set_paused(transfer: Handle, tid: u64, paused: c_int) -> c_int;
    fn np2p_file_preparation_create(path: Str, chunk_size: u32) -> Handle;
    fn np2p_file_preparation_step(
        work: Handle,
        done: *mut u64,
        total: *mut u64,
        file: *mut Handle,
    ) -> c_int;
    fn np2p_file_preparation_destroy(work: Handle);
    fn np2p_transfer_send_prepared(transfer: Handle, file: Handle, name: Str) -> u64;
    fn np2p_prepared_file_destroy(file: Handle);
    fn np2p_transfer_cancel(transfer: Handle, tid: u64) -> c_int;
    fn np2p_transfer_destroy(transfer: Handle);
}

pub fn cleanup() {
    unsafe { np2p_rtc_cleanup() }
}

fn cstr(s: &str) -> Result<CString, &'static str> {
    CString::new(s).map_err(|_| "invalid-input")
}

unsafe fn bytes<'a>(data: *const u8, n: usize) -> &'a [u8] {
    if n == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(data, n)
    }
}

pub enum RtcEvent {
    Assisting,
    Pair(String),
    Confirm(bool),
    Signal(Value),
    State(String),
    Text(Vec<u8>),
    Binary(Vec<u8>),
    Writable,
    Error(&'static str),
}

extern "C" fn rtc_event(
    user: User,
    kind: c_int,
    data: *const u8,
    size: usize,
    mid: Str,
    mid_size: usize,
) {
    let data = unsafe { bytes(data, size) };
    let text = || String::from_utf8_lossy(data);
    let event = match kind {
        1 | 2 => {
            RtcEvent::Signal(json!({"kind":if kind==1 {"offer"} else {"answer"},"sdp":text()}))
        }
        3 => {
            let mid = String::from_utf8_lossy(unsafe { bytes(mid.cast(), mid_size) });
            RtcEvent::Signal(json!({"kind":"ice","candidate":{"candidate":text(),"sdpMid":mid}}))
        }
        4 => RtcEvent::State(text().into_owned()),
        5 => RtcEvent::Text(data.to_vec()),
        6 => RtcEvent::Binary(data.to_vec()),
        7 => RtcEvent::Writable,
        _ => RtcEvent::Error(match data {
            b"connection" => "ice",
            b"channel" => "channel",
            b"unexpected-channel" => "unexpected-channel",
            _ => "rtc",
        }),
    };
    unsafe { &*user }.post(Message::Rtc(event));
}

pub struct Rtc<'a> {
    peer: Handle,
    _bus: &'a Bus,
}

impl<'a> Rtc<'a> {
    pub fn new(session: &'a Session, offer: bool) -> Result<Self, &'static str> {
        let config = &session.host.config;
        let bind = config.bind_address.as_deref().map(cstr).transpose()?;
        let stun = config
            .stun
            .iter()
            .map(|s| cstr(&format!("stun:{s}")))
            .collect::<Result<Vec<_>, _>>()?;
        let urls: Vec<_> = stun.iter().map(|s| s.as_ptr()).collect();
        let (begin, end) = config.ports.unwrap_or_default();
        let mut c = RtcConfig {
            version: 1,
            offer: offer.into(),
            label: ptr::null(),
            bind: bind.as_ref().map_or(ptr::null(), |s| s.as_ptr()),
            stun: urls.as_ptr(),
            count: urls.len(),
            begin,
            end,
            high_water: 0,
            event: rtc_event,
            user: &*session.bus,
        };
        let handle = if let Some(server) = session.turn.as_ref().and_then(|t| t.server.as_ref()) {
            c.stun = ptr::null();
            c.count = 0;
            let user = cstr(&server.username)?;
            let password = cstr(&server.credential)?;
            let urls = server
                .urls
                .iter()
                .map(|s| cstr(s))
                .collect::<Result<Vec<_>, _>>()?;
            let entries: Vec<_> = urls
                .iter()
                .map(|url| RtcTurn {
                    url: url.as_ptr(),
                    username: user.as_ptr(),
                    credential: password.as_ptr(),
                })
                .collect();
            unsafe { np2p_rtc_create_turn(&c, entries.as_ptr(), entries.len()) }
        } else {
            unsafe { np2p_rtc_create(&c) }
        };
        let peer = Self {
            peer: handle,
            _bus: &session.bus,
        };
        if peer.peer.is_null() || unsafe { np2p_rtc_start(peer.peer) } != 0 {
            return Err("rtc-start");
        }
        Ok(peer)
    }

    pub fn probe(&self, endpoint: SocketAddr) -> bool {
        let ip = CString::new(endpoint.ip().to_string()).unwrap();
        unsafe { np2p_rtc_probe_stun(self.peer, ip.as_ptr(), endpoint.port()) != 0 }
    }

    pub fn stats(&self) -> Option<Value> {
        let mut s = RtcStats::default();
        if unsafe { np2p_rtc_get_stats(self.peer, &mut s) } != 0 {
            return None;
        }
        let candidate = ["unknown", "host", "srflx", "prflx", "relay"];
        let mapping = [
            "unobserved",
            "single",
            "stable",
            "port-changed",
            "address-changed",
        ];
        Some(
            json!({"kind":"stats","bytesSent":s.sent,"bytesReceived":s.received,
            "checks":s.checks,"checkErrors":s.failed,"unreachable":s.unreachable,
            "requests":s.requests,"responses":s.responses,"pairs":s.pairs,"failedPairs":s.pairs_failed,
            "rttMs":s.rtt_ms,"probes":s.probes,"mappings4":s.mappings_v4,"mappings6":s.mappings_v6,
            "localPort":s.local_port,"remotePort":s.remote_port,
            "candidateType":candidate[s.local_type as usize],"remoteCandidateType":candidate[s.remote_type as usize],
            "family":s.family,"mapping4":mapping[s.mapping_v4 as usize],"mapping6":mapping[s.mapping_v6 as usize]}),
        )
    }

    pub fn signal(&self, signal: Signal) -> Result<(), &'static str> {
        let code = unsafe {
            match signal {
                Signal::Offer { sdp } => np2p_rtc_description(self.peer, 1, cstr(&sdp)?.as_ptr()),
                Signal::Answer { sdp } => np2p_rtc_description(self.peer, 0, cstr(&sdp)?.as_ptr()),
                Signal::Ice { candidate } => np2p_rtc_candidate(
                    self.peer,
                    cstr(&candidate.candidate)?.as_ptr(),
                    cstr(candidate.sdp_mid.as_deref().unwrap_or("0"))?.as_ptr(),
                ),
                _ => return Err("rtc-signal"),
            }
        };
        if code == 0 {
            Ok(())
        } else {
            Err("rtc-signal")
        }
    }

    pub fn send(&self, bytes: &[u8], binary: bool) -> Result<bool, &'static str> {
        match unsafe { np2p_rtc_send(self.peer, bytes.as_ptr(), bytes.len(), binary.into()) } {
            1 => Ok(true),
            0 => Ok(false),
            _ => Err("channel-closed"),
        }
    }
}

impl Drop for Rtc<'_> {
    fn drop(&mut self) {
        unsafe { np2p_rtc_destroy(self.peer) }
    }
}

pub enum QuicEvent {
    Frame(Vec<u8>),
    Pair(String, Option<String>),
    State(String),
    Error(c_int),
    Offer(u64, String, u64, u64),
    Verify(u64, String, bool, u64, u64),
    Prepared(String, String, Result<Step, &'static str>),
    DiskFull(String),
    Progress(u64, u64, u64),
    Paused(u64, bool),
    Complete(u64),
    Failed(u64, bool),
}

extern "C" fn quic_frame(user: User, data: *const u8, size: usize) {
    unsafe { &*user }.post(Message::Quic(QuicEvent::Frame(
        unsafe { bytes(data, size) }.to_vec(),
    )));
}
extern "C" fn quic_confirm(user: User, sas: Str) -> c_int {
    let bus = unsafe { &*user };
    // Only here has Session verified the signature against the pinned key.
    // A key received over the room WebSocket alone never authorizes a peer.
    let fingerprint = bus.fingerprint.get().unwrap();
    let trusted = bus
        .devices
        .trusted
        .lock()
        .unwrap()
        .get(fingerprint)
        .cloned();
    let known = trusted.is_some();
    let sas = unsafe { CStr::from_ptr(sas) }.to_string_lossy();
    bus.post(Message::Quic(QuicEvent::Pair(sas.into_owned(), trusted)));
    if known {
        return (!bus.stopping.load(Ordering::Acquire)).into();
    }
    let (decision, _) = bus
        .confirm
        .wait_timeout_while(
            bus.decision.lock().unwrap(),
            Duration::from_secs(90),
            |answer| answer.is_none(),
        )
        .unwrap();
    (decision.as_ref().is_some_and(|d| d.accepted) && !bus.stopping.load(Ordering::Acquire)).into()
}
extern "C" fn quic_state(user: User, state: Str) {
    let state = unsafe { CStr::from_ptr(state) }
        .to_string_lossy()
        .into_owned();
    unsafe { &*user }.post(Message::Quic(QuicEvent::State(state)));
}
extern "C" fn quic_error(user: User, code: c_int) {
    unsafe { &*user }.post(Message::Quic(QuicEvent::Error(code)));
}
extern "C" fn quic_offer(
    user: User,
    tid: u64,
    name: Str,
    total: u64,
    _: u32,
    _: u64,
    _: Str,
    resume: u64,
) -> c_int {
    let bus = unsafe { &*user };
    let Ok(id) = (unsafe { CStr::from_ptr(name) }).to_str() else {
        return 0;
    };
    if id.len() != 12 || !valid_key(id) || bus.cancelled(id) || total > (1u64 << 53) - 1 {
        return 0;
    }
    if lumen_file_io::check_space(&bus.folder, total.saturating_sub(resume)).is_err() {
        bus.post(Message::Quic(QuicEvent::DiskFull(id.into())));
        return 0;
    }
    bus.post(Message::Quic(QuicEvent::Offer(
        tid,
        id.into(),
        total,
        resume,
    )));
    1
}
extern "C" fn quic_progress(user: User, tid: u64, done: u64, total: u64, _: f64) {
    unsafe { &*user }.post(Message::Quic(QuicEvent::Progress(tid, done, total)));
}
extern "C" fn quic_complete(user: User, tid: u64, _: Str, _: Str) {
    unsafe { &*user }.post(Message::Quic(QuicEvent::Complete(tid)));
}
extern "C" fn quic_pause(user: User, tid: u64, paused: c_int) {
    unsafe { &*user }.post(Message::Quic(QuicEvent::Paused(tid, paused != 0)));
}
extern "C" fn quic_failed(user: User, tid: u64, reason: Str) {
    let cancelled = unsafe { CStr::from_ptr(reason) }
        .to_string_lossy()
        .contains("cancel");
    unsafe { &*user }.post(Message::Quic(QuicEvent::Failed(tid, cancelled)));
}

extern "C" fn quic_verify(user: User, tid: u64, name: Str, resuming: c_int, done: u64, total: u64) {
    if let Ok(id) = (unsafe { CStr::from_ptr(name) }).to_str() {
        if id.len() == 12 && valid_key(id) {
            unsafe { &*user }.post(Message::Quic(QuicEvent::Verify(
                tid,
                id.into(),
                resuming != 0,
                done,
                total,
            )));
        }
    }
}

pub struct Identity(Handle);

// The SDK copies the immutable identity during engine creation. The last
// Devices reference releases it after every consuming worker has stopped.
unsafe impl Send for Identity {}
unsafe impl Sync for Identity {}

impl Identity {
    fn new() -> Result<Self, &'static str> {
        let handle = unsafe { np2p_identity_create() };
        if handle.is_null() {
            return Err("quic-start");
        }
        Ok(Self(handle))
    }
}

impl Drop for Identity {
    fn drop(&mut self) {
        unsafe { np2p_identity_destroy(self.0) }
    }
}

const CHUNK_SIZE: u32 = 1024 * 1024;

pub enum Step {
    More(u64),
    Ready { reused: bool },
}

pub enum Manifest {
    Empty,
    Building(Handle),
    Ready(Handle),
}

// Both handles are engine independent. Source::manifest serializes every step,
// the handoff to the session, reuse by other recipients and destruction.
unsafe impl Send for Manifest {}

impl Manifest {
    pub fn step(&mut self, source: &Source) -> Result<Step, &'static str> {
        let work = match *self {
            Self::Ready(_) => return Ok(Step::Ready { reused: true }),
            Self::Building(work) => work,
            Self::Empty => {
                source.check()?;
                let path = cstr(source.path.to_str().ok_or("disk")?)?;
                let work = unsafe { np2p_file_preparation_create(path.as_ptr(), CHUNK_SIZE) };
                if work.is_null() {
                    return Err("quic-source");
                }
                *self = Self::Building(work);
                work
            }
        };
        let (mut done, mut total, mut file) = (0, 0, ptr::null_mut());
        match unsafe { np2p_file_preparation_step(work, &mut done, &mut total, &mut file) } {
            0 => Ok(Step::More(done)),
            1 => {
                *self = Self::Ready(file);
                Ok(Step::Ready { reused: false })
            }
            _ => {
                *self = Self::Empty;
                source.check()?;
                Err("quic-source")
            }
        }
    }
}

impl Drop for Manifest {
    fn drop(&mut self) {
        match *self {
            Self::Empty => {}
            Self::Building(work) => unsafe { np2p_file_preparation_destroy(work) },
            Self::Ready(file) => unsafe { np2p_prepared_file_destroy(file) },
        }
    }
}

pub struct Quic<'a> {
    engine: Handle,
    transfer: Handle,
    bus: &'a Bus,
}

impl<'a> Quic<'a> {
    pub fn new(session: &'a Session, offer: bool) -> Result<(Self, [u8; 32]), &'static str> {
        let config = &session.host.config;
        let bind = config.bind_address.as_deref().map(cstr).transpose()?;
        let room = cstr(&session.id)?;
        let folder = cstr(session.folder.to_str().ok_or("disk")?)?;
        let stun = config
            .stun
            .iter()
            .map(|s| cstr(s))
            .collect::<Result<Vec<_>, _>>()?;
        let urls: Vec<_> = stun.iter().map(|s| s.as_ptr()).collect();
        let cfg = ExternalConfig {
            version: 1,
            room: room.as_ptr(),
            offer: offer.into(),
            bind: bind.as_ref().map_or(ptr::null(), |s| s.as_ptr()),
            stun: urls.as_ptr(),
            count: urls.len(),
            timeout: 30,
            named_transfer_ids: 1,
            signal: quic_frame,
            confirm: quic_confirm,
            state: quic_state,
            error: quic_error,
            user: &*session.bus,
        };
        let transfer_cfg = TransferConfig {
            save_dir: folder.as_ptr(),
            chunk_size: CHUNK_SIZE,
            relay_limit: 0,
            relay_bulk: 0,
            offer: quic_offer,
            progress: quic_progress,
            complete: quic_complete,
            error: quic_failed,
            user: &*session.bus,
        };
        let identity = session
            .bus
            .devices
            .identity
            .get_or_init(Identity::new)
            .as_ref()
            .map_err(|e| *e)?;
        // Yield only when both hosts advertised a second direct path and ICE
        // has seen no authenticated traffic after finishing candidate exchange.
        let no_response = if session.assist { 8 } else { 0 };
        let mut peer = Self {
            engine: unsafe { np2p_external_create_with_ice_timeout(&cfg, identity.0, no_response) },
            transfer: ptr::null_mut(),
            bus: &session.bus,
        };
        let mut key = [0; 32];
        if peer.engine.is_null()
            || unsafe { np2p_identity_public_key(peer.engine, key.as_mut_ptr()) } != 1
        {
            return Err("quic-start");
        }
        peer.transfer = unsafe {
            np2p_transfer_create_with_events(peer.engine, &transfer_cfg, quic_pause, quic_verify)
        };
        if peer.transfer.is_null() {
            return Err("quic-transfer");
        }
        Ok((peer, key))
    }

    pub fn signal(&self, signal: Signal) -> Result<(), &'static str> {
        let code = unsafe {
            match signal {
                Signal::Key { key } => {
                    let mut digest = lumen_file_io::Digest::new();
                    digest.update(&key);
                    self.bus
                        .fingerprint
                        .set(digest.hex())
                        .map_err(|_| "quic-signal")?;
                    np2p_external_start(self.engine, key.as_ptr())
                }
                Signal::Frame { frame } => {
                    np2p_external_submit(self.engine, frame.as_ptr(), frame.len())
                }
                _ => return Err("quic-signal"),
            }
        };
        if code == 0 {
            Ok(())
        } else {
            Err("quic-signal")
        }
    }

    pub fn send(&self, task: &Outgoing) -> Result<u64, &'static str> {
        let name = cstr(&task.meta.id)?;
        if self.bus.cancelled(&task.meta.id) {
            return Err("cancelled");
        }
        task.source.check()?;
        let manifest = task.source.manifest.lock().unwrap();
        let Manifest::Ready(file) = *manifest else {
            unreachable!()
        };
        let tid = unsafe { np2p_transfer_send_prepared(self.transfer, file, name.as_ptr()) };
        if tid != 0 {
            Ok(tid)
        } else {
            Err("quic-source")
        }
    }

    pub fn stats(&self) -> Option<Value> {
        // Keep addresses and the full diagnostics snapshot inside the host.
        let mut buf = [0u8; 4096];
        let size =
            unsafe { np2p_diagnostics_json(self.engine, buf.as_mut_ptr().cast(), buf.len()) };
        let d: Value = serde_json::from_slice(buf.get(..size as usize)?).ok()?;
        Some(json!({"kind":"quic-stats","rttMs":d["rtt_ema_ms"],
            "bytesSent":d["stream_bytes_sent"],"bytesReceived":d["stream_bytes_received"]}))
    }

    pub fn pause(&self, tid: u64, paused: bool) -> bool {
        unsafe { np2p_transfer_set_paused(self.transfer, tid, paused.into()) == 1 }
    }

    pub fn cancel(&self, tid: u64) {
        unsafe {
            np2p_transfer_cancel(self.transfer, tid);
        }
    }
}

impl Drop for Quic<'_> {
    fn drop(&mut self) {
        unsafe {
            np2p_transfer_destroy(self.transfer);
            np2p_engine_destroy(self.engine);
        }
    }
}
