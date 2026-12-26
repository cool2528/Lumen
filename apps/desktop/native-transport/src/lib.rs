//! SendShuttle desktop transports. Only trusted host code supplies local paths.
//! WebView commands carry opaque tokens, room signaling and transfer metadata.
mod ffi;
mod mesh;
mod quic;
mod rtc;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    net::{SocketAddr, ToSocketAddrs},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, SyncSender},
        Arc, Condvar, Mutex, OnceLock,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

pub struct Config {
    pub root: PathBuf,
    pub stun: Vec<String>,
    pub bind_address: Option<String>,
    pub ports: Option<(u16, u16)>,
}

pub struct Host {
    pub config: Config,
    pub emit: Box<dyn Fn(Value) + Send + Sync>,
    pub register: Box<dyn Fn(String, PathBuf, u64) + Send + Sync>,
}

/// Shared by this desktop process only. The WebView can list or forget
/// verified devices, but never supply a public key to trust.
#[derive(Default)]
pub struct Devices {
    identity: OnceLock<Result<ffi::Identity, &'static str>>,
    trusted: Mutex<BTreeMap<String, String>>,
}

#[derive(Serialize)]
pub struct TrustedDevice {
    pub fingerprint: String,
    pub name: String,
}

impl Devices {
    pub fn list(&self) -> Vec<TrustedDevice> {
        self.trusted
            .lock()
            .unwrap()
            .iter()
            .map(|(fingerprint, name)| TrustedDevice {
                fingerprint: fingerprint.clone(),
                name: name.clone(),
            })
            .collect()
    }

    pub fn forget(&self, fingerprint: &str) {
        self.trusted.lock().unwrap().remove(fingerprint);
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Turn {
    file_id: String,
    server: Option<TurnServer>,
}

#[derive(Deserialize)]
pub struct TurnServer {
    urls: Vec<String>,
    username: String,
    credential: String,
}

// Resolve only the local host's configured STUN pool. A single background
// lookup per room leaves host ICE candidates and local transfers unblocked.
type StunDestinations = Arc<OnceLock<Vec<SocketAddr>>>;

fn resolve_stun(servers: Vec<String>) -> StunDestinations {
    let result = Arc::new(OnceLock::new());
    let dest = result.clone();
    thread::spawn(move || {
        let mut addresses = Vec::new();
        for server in servers {
            if let Ok(resolved) = server.to_socket_addrs() {
                let ips: Vec<_> = resolved.collect();
                for v6 in [false, true] {
                    if let Some(addr) = ips
                        .iter()
                        .find(|addr| addr.is_ipv6() == v6 && !addresses.contains(*addr))
                    {
                        addresses.push(*addr);
                    }
                }
            }
        }
        addresses.truncate(8);
        let _ = dest.set(addresses);
    });
    result
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum Action {
    Open {
        session: String,
        scope: String,
        engine: Engine,
        offer: bool,
        turn: Option<Turn>,
        #[serde(default)]
        assist: bool,
    },
    Signal {
        session: String,
        data: Signal,
    },
    Confirm {
        session: String,
        accept: bool,
        remember: Option<String>,
    },
    Send {
        session: String,
        token: String,
        meta: Meta,
        attempt: String,
    },
    Cancel {
        session: String,
        id: String,
        discard: bool,
    },
    Pause {
        session: String,
        id: String,
        paused: bool,
    },
    Close {
        session: String,
    },
    Release {
        token: String,
    },
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Engine {
    Rtc,
    Quic,
    Easytier,
    Tailscale,
    Akkio,
    Room,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Signal {
    Offer { sdp: String },
    Answer { sdp: String },
    Ice { candidate: Ice },
    Key { key: [u8; 32] },
    Frame { frame: Vec<u8> },
    Mesh { hello: Value },
    Tunnel { payload: String },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ice {
    candidate: String,
    sdp_mid: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Meta {
    id: String,
    name: String,
    size: u64,
    mime: String,
}

impl Meta {
    fn valid(&self) -> bool {
        (6..=64).contains(&self.id.len())
            && self
                .id
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
            && self.size <= (1u64 << 53) - 1
            && self.name.len() <= 1024
            && self.mime.len() <= 256
    }
}

fn valid_key(key: &str) -> bool {
    (12..=32).contains(&key.len())
        && key
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

fn random_token() -> String {
    format!("{:032x}", rand::random::<u128>())
}

struct Source {
    path: PathBuf,
    size: u64,
    modified: std::time::SystemTime,
    staged: bool,
    manifest: Mutex<ffi::Manifest>,
}

impl Source {
    fn check(&self) -> Result<(), &'static str> {
        let info = fs::metadata(&self.path).map_err(|_| "source")?;
        if info.len() != self.size || info.modified().ok() != Some(self.modified) {
            return Err("source-changed");
        }
        Ok(())
    }
}

impl Drop for Source {
    fn drop(&mut self) {
        if self.staged {
            *self.manifest.get_mut().unwrap() = ffi::Manifest::Empty;
            let _ = fs::remove_file(&self.path);
        }
    }
}

struct Outgoing {
    source: Arc<Source>,
    meta: Meta,
    attempt: String,
}

enum Message {
    Rtc(ffi::RtcEvent),
    Quic(ffi::QuicEvent),
    Signal(Signal),
    Send(Outgoing),
    Pause(String, bool),
    Cancel(String, bool),
    Stop,
}

struct Decision {
    accepted: bool,
    remember: Option<String>,
}

struct Bus {
    folder: PathBuf,
    tx: SyncSender<Message>,
    stopping: AtomicBool,
    overloaded: AtomicBool,
    devices: Arc<Devices>,
    fingerprint: OnceLock<String>,
    decision: Mutex<Option<Decision>>,
    confirm: Condvar,
    // A prefix check runs on the session thread and can finish before it
    // processes Message::Cancel. Keep the requested discard policy here too.
    cancelled: Mutex<HashMap<String, bool>>,
}

impl Bus {
    // Never stall an ICE, QUIC or SCTP callback on disk or a slow WebView.
    fn post(&self, msg: Message) {
        if self.tx.try_send(msg).is_err() {
            self.overloaded.store(true, Ordering::Release);
        }
    }

    fn decide(&self, accepted: bool, remember: Option<String>) {
        self.decision
            .lock()
            .unwrap()
            .get_or_insert(Decision { accepted, remember });
        self.confirm.notify_one();
    }

    fn cancelled(&self, id: &str) -> bool {
        self.stopping.load(Ordering::Acquire) || self.cancelled.lock().unwrap().contains_key(id)
    }
}

struct Session {
    id: String,
    folder: PathBuf,
    host: Arc<Host>,
    preparer: Arc<quic::Preparer>,
    bus: Arc<Bus>,
    rx: Receiver<Message>,
    start: Instant,
    probes: Option<StunDestinations>,
    mesh: Option<Arc<mesh::Mesh>>,
    assist: bool,
    turn: Option<Turn>,
}

impl Session {
    fn emit(&self, mut data: Value) {
        data["session"] = json!(self.id);
        (self.host.emit)(data);
    }

    fn state(&self, state: &str) {
        self.emit(
            json!({"kind":"state","state":state,"elapsedMs":self.start.elapsed().as_millis()}),
        );
    }

    fn progress(&self, id: &str, direction: &str, done: u64, total: u64) {
        self.emit(
            json!({"kind":"progress","id":id,"direction":direction,"bytes":done,"total":total}),
        );
    }

    fn phase(&self, id: &str, direction: &str, stage: &str, done: u64, total: u64) {
        self.emit(json!({"kind":"phase","id":id,"direction":direction,
            "stage":stage,"bytes":done,"total":total}));
    }

    fn failed(&self, id: &str, direction: &str, reason: &str) {
        self.emit(json!({"kind":"failed","direction":direction,"id":id,"reason":reason}));
    }

    fn received(&self, meta: &Meta, path: PathBuf) -> Result<(), &'static str> {
        let token = random_token();
        let dest = self.host.config.root.join(format!("ready-{token}"));
        fs::rename(path, &dest).map_err(|_| "disk")?;
        (self.host.register)(token.clone(), dest, meta.size);
        self.emit(json!({"kind":"received","meta":meta,"token":token}));
        Ok(())
    }

    fn run(&self, engine: Engine, offer: bool) {
        let result = fs::create_dir_all(&self.folder)
            .map_err(|_| "disk")
            .and_then(|_| match engine {
                Engine::Rtc
                | Engine::Easytier
                | Engine::Tailscale
                | Engine::Akkio
                | Engine::Room => rtc::run(self, offer, engine),
                Engine::Quic => quic::run(self, offer),
            });
        if let Err(reason) = result {
            self.emit(json!({"kind":"error","reason":reason}));
        }
    }
}

struct Worker {
    bus: Arc<Bus>,
    engine: Engine,
    join: Option<JoinHandle<()>>,
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.bus.stopping.store(true, Ordering::Release);
        self.bus.decide(false, None);
        self.bus.post(Message::Stop);
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }
}

pub struct Transport {
    host: Arc<Host>,
    devices: Arc<Devices>,
    partials: PathBuf,
    peers: Mutex<HashMap<String, Worker>>,
    sources: Mutex<HashMap<String, Arc<Source>>>,
    preparer: Arc<quic::Preparer>,
    probes: OnceLock<StunDestinations>,
    mesh: Option<Arc<mesh::Mesh>>,
}

impl Transport {
    pub fn new(host: Host) -> Self {
        Self::with_devices(host, Arc::new(Devices::default()))
    }

    pub fn with_devices(host: Host, devices: Arc<Devices>) -> Self {
        Self {
            devices,
            partials: host.config.root.join(format!("partial-{}", random_token())),
            host: Arc::new(host),
            peers: Mutex::new(HashMap::new()),
            sources: Mutex::new(HashMap::new()),
            preparer: Arc::default(),
            probes: OnceLock::new(),
            mesh: None,
        }
    }

    /// The executable and optional account are selected by the trusted desktop host.
    pub fn with_mesh(mut self, executable: PathBuf, account: Option<PathBuf>) -> Self {
        self.mesh = Some(Arc::new(mesh::Mesh::new(executable, account)));
        self
    }

    /// Only call from a system picker/drop handler, or with a host-owned staging file.
    pub fn source(&self, path: PathBuf, staged: bool) -> Result<Value, String> {
        let info = fs::metadata(&path).map_err(|_| "无法读取所选文件")?;
        if !info.is_file() {
            return Err("请选择普通文件".into());
        }
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or("文件名不是有效的 UTF-8")?;
        let token = random_token();
        let descriptor = json!({"name":name,"token":token,"size":info.len()});
        self.sources.lock().unwrap().insert(
            token,
            Arc::new(Source {
                path,
                size: info.len(),
                modified: info.modified().map_err(|_| "无法读取文件修改时间")?,
                staged,
                manifest: Mutex::new(ffi::Manifest::Empty),
            }),
        );
        Ok(descriptor)
    }

    fn lookup(&self, token: &str) -> Result<Arc<Source>, String> {
        self.sources
            .lock()
            .unwrap()
            .get(token)
            .cloned()
            .ok_or_else(|| "文件令牌已失效".into())
    }

    /// Limited reads allow existing inline, WebView, TURN and relay paths to
    /// access a user-selected file without exposing filesystem access to JS.
    pub fn read(&self, token: &str, offset: u64, length: usize) -> Result<Vec<u8>, String> {
        let source = self.lookup(token)?;
        if length > 1024 * 1024 || offset > source.size || length as u64 > source.size - offset {
            return Err("文件读取范围无效".into());
        }
        let mut bytes = vec![0; length];
        source.check().map_err(|_| "源文件已变化，请重新选择")?;
        let mut file = File::open(&source.path).map_err(|_| "无法打开文件")?;
        file.seek(SeekFrom::Start(offset))
            .and_then(|_| file.read_exact(&mut bytes))
            .map_err(|_| "文件读取失败")?;
        source.check().map_err(|_| "源文件已变化，请重新选择")?;
        Ok(bytes)
    }

    pub fn command(&self, action: Action) -> Result<(), String> {
        match action {
            Action::Open {
                session,
                scope,
                engine,
                offer,
                turn,
                assist,
            } => {
                if !valid_key(&session) || !valid_key(&scope) {
                    return Err("无效的会话标识".into());
                }
                if matches!(
                    engine,
                    Engine::Easytier | Engine::Tailscale | Engine::Akkio | Engine::Room
                ) && (session.len() != 16 || self.mesh.is_none())
                {
                    return Err("应用内组网不可用".into());
                }
                if let Some(relay) = &turn {
                    if !matches!(engine, Engine::Rtc)
                        || relay.file_id.len() != 12
                        || !valid_key(&relay.file_id)
                        || offer != relay.server.is_some()
                    {
                        return Err("无效的中继会话".into());
                    }
                }
                let mut peers = self.peers.lock().unwrap();
                if peers.contains_key(&session) || peers.len() >= 128 {
                    return Err("会话重复或已达上限".into());
                }
                let protocol = match engine {
                    Engine::Rtc if turn.is_some() => "turn",
                    Engine::Rtc => "rtc",
                    Engine::Quic => "quic",
                    Engine::Easytier => "easytier",
                    Engine::Tailscale => "tailscale",
                    Engine::Akkio => "akkio",
                    Engine::Room => "room",
                };
                let folder = self.partials.join(protocol).join(scope);
                let (tx, rx) = mpsc::sync_channel(512);
                let bus = Arc::new(Bus {
                    folder: folder.clone(),
                    tx,
                    stopping: AtomicBool::new(false),
                    overloaded: AtomicBool::new(false),
                    devices: self.devices.clone(),
                    fingerprint: OnceLock::new(),
                    decision: Mutex::new(None),
                    confirm: Condvar::new(),
                    cancelled: Mutex::new(HashMap::new()),
                });
                let owner = Session {
                    id: session.clone(),
                    folder,
                    host: self.host.clone(),
                    preparer: self.preparer.clone(),
                    bus: bus.clone(),
                    rx,
                    start: Instant::now(),
                    mesh: self.mesh.clone(),
                    assist: assist && matches!(engine, Engine::Easytier | Engine::Quic),
                    probes: (matches!(engine, Engine::Rtc)
                        && turn.is_none()
                        && !self.host.config.stun.is_empty())
                    .then(|| {
                        self.probes
                            .get_or_init(|| resolve_stun(self.host.config.stun.clone()))
                            .clone()
                    }),
                    turn,
                };
                let join = thread::Builder::new()
                    .name(format!("lumen-{protocol}"))
                    .spawn(move || owner.run(engine, offer))
                    .map_err(|_| "无法启动传输线程")?;
                peers.insert(
                    session,
                    Worker {
                        bus,
                        engine,
                        join: Some(join),
                    },
                );
            }
            Action::Close { session } => {
                let worker = self.peers.lock().unwrap().remove(&session);
                drop(worker);
            }
            Action::Release { token } => {
                self.sources.lock().unwrap().remove(&token);
            }
            Action::Signal { session, data } => self.bus(&session)?.post(Message::Signal(data)),
            Action::Confirm {
                session,
                accept,
                remember,
            } => {
                let label = remember.filter(|s| accept && !s.is_empty() && s.len() <= 160);
                let peers = self.peers.lock().unwrap();
                let peer = peers.get(&session).ok_or("传输会话已关闭")?;
                match peer.engine {
                    Engine::Easytier | Engine::Tailscale | Engine::Akkio | Engine::Room => {
                        peer.bus.post(Message::Rtc(ffi::RtcEvent::Confirm(accept)))
                    }
                    Engine::Quic => peer.bus.decide(accept, label),
                    Engine::Rtc => return Err("当前连接不需要确认".into()),
                }
            }
            Action::Pause {
                session,
                id,
                paused,
            } => self.bus(&session)?.post(Message::Pause(id, paused)),
            Action::Cancel {
                session,
                id,
                discard,
            } => {
                let bus = self.bus(&session)?;
                bus.cancelled.lock().unwrap().insert(id.clone(), discard);
                bus.post(Message::Cancel(id, discard));
            }
            Action::Send {
                session,
                token,
                meta,
                attempt,
            } => {
                let source = self.lookup(&token)?;
                if !meta.valid()
                    || !valid_key(&attempt)
                    || source.size != meta.size
                    || source.check().is_err()
                {
                    return Err("文件信息已变化，请重新选择".into());
                }
                self.bus(&session)?.post(Message::Send(Outgoing {
                    source,
                    meta,
                    attempt,
                }));
            }
        }
        Ok(())
    }

    fn bus(&self, session: &str) -> Result<Arc<Bus>, String> {
        self.peers
            .lock()
            .unwrap()
            .get(session)
            .map(|p| p.bus.clone())
            .ok_or_else(|| "传输会话已关闭".into())
    }

    pub fn close_all(&self) {
        let peers = std::mem::take(&mut *self.peers.lock().unwrap());
        drop(peers);
        if let Some(mesh) = &self.mesh {
            mesh.close();
        }
        self.sources.lock().unwrap().clear();
        // Reconnects close individual sessions. Leaving the room ends resume
        // eligibility, but ready-* files still belong to the host's save UI.
        let _ = fs::remove_dir_all(&self.partials);
    }

    pub fn shutdown(&self) {
        self.close_all();
        Self::shutdown_runtime();
    }

    /// Call once at process exit after all room workers have stopped.
    pub fn shutdown_runtime() {
        ffi::cleanup();
    }
}
