//! Reliable ordered lumen-file protocol. File IO and the cumulative ACK
//! window live on the owning native thread, never on a WebView event loop.
use super::*;
use ffi::RtcEvent;
use lumen_file_io::{check_space, Digest, Partial};
use std::{collections::VecDeque, io::Write};

const CHUNK: usize = 16 * 1024;
const WINDOW: u64 = 1024 * 1024;
const ACK: u64 = WINDOW / 4;
const TURN_ACK: u64 = 32 * 1024;
const TURN_WINDOW: u64 = 256 * 1024;
const TIMEOUT: Duration = Duration::from_secs(60);
const CHECK_TIMEOUT: Duration = Duration::from_secs(300);

// Older WebViews send the displayed error text instead of a protocol code.
fn incoming_abort(reason: &str) -> (&'static str, bool) {
    match reason {
        "cancelled" | "已取消" | "传输已取消" => ("peer-abort", true),
        "source-changed" | "源文件已变化，请重新选择" => ("source-changed", true),
        "integrity" | "文件完整性校验失败，请重新发送" => ("integrity", true),
        _ => ("interrupted", false),
    }
}

// A cumulative ACK advances the right edge immediately. Sample one full
// window before adjusting it, independently of SCTP congestion control.
struct FlowWindow {
    limit: u64,
    adaptive: bool,
    sampled: u64,
    since: Instant,
}

impl FlowWindow {
    fn new() -> Self {
        Self {
            limit: WINDOW,
            adaptive: false,
            sampled: 0,
            since: Instant::now(),
        }
    }

    fn acknowledge(&mut self, received: u64, now: Instant) -> bool {
        if !self.adaptive || received - self.sampled < self.limit {
            return false;
        }
        let elapsed = now.duration_since(self.since);
        let previous = self.limit;
        if elapsed < Duration::from_millis(250) {
            self.limit = (previous + ACK).min(4 * WINDOW);
        } else if elapsed > Duration::from_secs(1) {
            self.limit = (previous / (2 * ACK)).max(2) * ACK;
        }
        self.sampled = received;
        self.since = now;
        self.limit != previous
    }
}

struct Sender {
    task: Outgoing,
    file: File,
    digest: Option<Digest>,
    restarting: bool,
    checking: bool,
    paused: bool,
    ready: bool,
    sent: u64,
    acknowledged: u64,
    window: FlowWindow,
    next_progress: Instant,
    pending: Vec<u8>,
    finishing: bool,
    activity: Instant,
}

struct ReceiverFile {
    meta: Meta,
    attempt: String,
    path: PathBuf,
    file: File,
    digest: Option<Digest>,
    resumable: bool,
    paused: bool,
    written: u64,
    confirmed: u64,
    ack_every: u64,
    next_progress: Instant,
    activity: Instant,
}

// Both channels carry the same ordered file protocol, including cumulative
// acknowledgements, resume, cancellation and the final digest.
enum Peer<'a> {
    Rtc(ffi::Rtc<'a>),
    Mesh(mesh::Peer),
}

impl Peer<'_> {
    fn send(&self, data: &[u8], binary: bool) -> Result<bool, &'static str> {
        match self {
            Self::Rtc(p) => p.send(data, binary),
            Self::Mesh(p) => p.send(data, binary),
        }
    }

    fn signal(&self, data: Signal) -> Result<(), &'static str> {
        match (self, data) {
            (Self::Rtc(p), signal) => p.signal(signal),
            (Self::Mesh(p), Signal::Tunnel { payload }) if p.tunnel && payload.len() <= 27_308 => {
                p.command(json!({"op":"tunnel", "payload":payload}))
            }
            (Self::Mesh(p), Signal::Mesh { hello }) => {
                p.command(json!({"op":"signal", "hello":hello}))
            }
            _ => Err("signal"),
        }
    }
}

struct Channel<'a> {
    peer: Peer<'a>,
    session: &'a Session,
    outgoing: Option<Sender>,
    incoming: Option<ReceiverFile>,
    controls: VecDeque<Vec<u8>>,
}

impl Channel<'_> {
    fn stats(&self) {
        if let Peer::Rtc(peer) = &self.peer {
            if let Some(event) = peer.stats() {
                self.session.emit(event);
            }
        }
    }

    fn control(&mut self, msg: Value) {
        self.controls.push_back(msg.to_string().into_bytes());
    }

    fn send(&mut self, task: Outgoing) -> Result<(), &'static str> {
        if self
            .session
            .turn
            .as_ref()
            .is_some_and(|t| t.server.is_none() || t.file_id != task.meta.id)
        {
            return Err("turn-file");
        }
        if self.outgoing.is_some() {
            return Err("busy");
        }
        let file = File::open(&task.source.path).map_err(|_| "source")?;
        let m = &task.meta;
        self.control(
            json!({"k":"meta","id":m.id,"name":m.name,"mime":m.mime,"size":m.size,
                            "flow":1,"window":if self.session.turn.is_none() {1} else {0},
                            "integrity":"sha256","attempt":task.attempt}),
        );
        self.outgoing = Some(Sender {
            task,
            file,
            digest: None,
            restarting: false,
            checking: false,
            paused: false,
            ready: false,
            sent: 0,
            acknowledged: 0,
            window: FlowWindow::new(),
            next_progress: Instant::now(),
            pending: Vec::with_capacity(CHUNK),
            finishing: false,
            activity: Instant::now(),
        });
        Ok(())
    }

    fn flush_controls(&mut self) -> Result<bool, &'static str> {
        if self.controls.len() > 64 {
            return Err("control-overflow");
        }
        while let Some(control) = self.controls.front() {
            if !self.peer.send(control, false)? {
                return Ok(false);
            }
            self.controls.pop_front();
        }
        Ok(true)
    }

    fn pump(&mut self) -> Result<(), &'static str> {
        if !self.flush_controls()? {
            return Ok(());
        }
        let Some(tx) = &mut self.outgoing else {
            return Ok(());
        };
        if !tx.ready || tx.finishing || tx.paused {
            return Ok(());
        }
        let total = tx.task.meta.size;
        let end = total.min(tx.acknowledged + tx.window.limit);
        while tx.sent < end {
            if self.session.bus.cancelled(&tx.task.meta.id) {
                return Ok(());
            }
            if tx.pending.is_empty() {
                tx.pending
                    .resize((end - tx.sent).min(CHUNK as u64) as usize, 0);
                if tx.file.read_exact(&mut tx.pending).is_err() {
                    self.abort_send("source");
                    return Ok(());
                }
            }
            if !self.peer.send(&tx.pending, true)? {
                return Ok(());
            }
            if let Some(digest) = &mut tx.digest {
                digest.update(&tx.pending);
            }
            tx.sent += tx.pending.len() as u64;
            tx.pending.clear();
        }
        if tx.acknowledged == total {
            if let Err(reason) = tx.task.source.check() {
                self.abort_send(reason);
                return Ok(());
            }
            let mut done =
                json!({"k":"done","id":tx.task.meta.id,"attempt":tx.task.attempt,"size":total});
            if let Some(digest) = &tx.digest {
                done["sha256"] = json!(digest.hex());
            }
            if self.peer.send(done.to_string().as_bytes(), false)? {
                tx.finishing = true;
            }
        }
        Ok(())
    }

    fn abort_send(&mut self, reason: &str) {
        if let Some(tx) = self.outgoing.take() {
            self.control(
                json!({"k":"abort","id":tx.task.meta.id,"attempt":tx.task.attempt,"reason":reason}),
            );
            self.session.failed(&tx.task.meta.id, "out", reason);
        }
    }

    fn abort_receive(&mut self, reason: &str, discard: bool) {
        if let Some(rx) = self.incoming.take() {
            self.control(json!({"k":"abort","id":rx.meta.id,"attempt":rx.attempt,"reason":reason}));
            drop(rx.file);
            if discard {
                let _ = fs::remove_file(rx.path);
            }
            self.session.failed(&rx.meta.id, "in", reason);
        }
    }

    fn begin(
        &mut self,
        meta: Meta,
        attempt: String,
        integrity: bool,
        adaptive: bool,
    ) -> Result<(), &'static str> {
        let flow = !attempt.is_empty();
        if self
            .session
            .turn
            .as_ref()
            .is_some_and(|t| t.server.is_some() || t.file_id != meta.id || !flow)
        {
            return Err("turn-file");
        }
        if !meta.valid() || (flow && !valid_key(&attempt)) {
            return Err("metadata");
        }
        if !flow && meta.size > 25 * 1024 * 1024 {
            return Err("legacy-limit");
        }
        if self.incoming.is_some() {
            self.abort_receive("interrupted", false);
        }
        let path = self
            .session
            .folder
            .join(format!("{}-{}.part", meta.id, meta.size));
        if integrity && path.exists() {
            self.control(json!({"k":"checking","id":meta.id,"attempt":attempt}));
            self.flush_controls()?;
            self.session.phase(&meta.id, "in", "resuming", 0, meta.size);
        }
        let partial = Partial::open(&path, meta.size, integrity, || {
            self.session.bus.cancelled(&meta.id)
        });
        if matches!(partial, Err("cancelled"))
            && self.session.bus.cancelled.lock().unwrap().get(&meta.id) == Some(&true)
        {
            let _ = fs::remove_file(&path);
        }
        let Partial {
            file,
            offset,
            digest,
        } = partial?;
        self.session
            .emit(json!({"kind":"incoming","meta":meta,"offset":offset}));
        let ack_every = if self.session.turn.is_some() {
            TURN_ACK
        } else if adaptive {
            ACK
        } else {
            WINDOW
        };
        if flow {
            let mut ready = json!({"k":"ready","id":meta.id,"attempt":attempt,"offset":offset,"ackEvery":ack_every});
            if let Some(hash) = &digest {
                ready["integrity"] = json!("sha256");
                if offset != 0 {
                    ready["prefixSha256"] = json!(hash.hex());
                }
            }
            self.control(ready);
        }
        self.incoming = Some(ReceiverFile {
            meta,
            attempt,
            path,
            file,
            digest,
            resumable: offset > 0,
            paused: false,
            written: offset,
            confirmed: offset,
            ack_every,
            next_progress: Instant::now(),
            activity: Instant::now(),
        });
        Ok(())
    }

    fn restart(&mut self) {
        let rx = self.incoming.as_mut().unwrap();
        if !rx.resumable {
            return self.abort_receive("bad-offset", true);
        }
        if Partial::restart(&mut rx.file).is_err() {
            return self.abort_receive("disk", true);
        }
        if let Err(reason) = check_space(&self.session.folder, rx.meta.size) {
            return self.abort_receive(reason, true);
        }
        rx.digest = Some(Digest::new());
        rx.resumable = false;
        rx.written = 0;
        rx.confirmed = 0;
        rx.activity = Instant::now();
        self.session.progress(&rx.meta.id, "in", 0, rx.meta.size);
        let ready = json!({"k":"ready","id":rx.meta.id,"attempt":rx.attempt,"offset":0,"integrity":"sha256","ackEvery":rx.ack_every});
        self.control(ready);
    }

    fn binary(&mut self, data: &[u8]) {
        let Some(rx) = &mut self.incoming else {
            return;
        };
        if data.len() > CHUNK || data.len() as u64 > rx.meta.size - rx.written {
            return self.abort_receive("bad-length", true);
        }
        if rx.file.write_all(data).is_err() {
            return self.abort_receive("disk", false);
        }
        if let Some(digest) = &mut rx.digest {
            digest.update(data);
        }
        rx.resumable = false;
        rx.written += data.len() as u64;
        rx.activity = Instant::now();
        if rx.written - rx.confirmed >= rx.ack_every || rx.written == rx.meta.size {
            rx.confirmed = rx.written;
            if rx.activity >= rx.next_progress || rx.written == rx.meta.size {
                self.session
                    .progress(&rx.meta.id, "in", rx.written, rx.meta.size);
                rx.next_progress = rx.activity + Duration::from_millis(100);
            }
            if !rx.attempt.is_empty() {
                let ack =
                    json!({"k":"ack","id":rx.meta.id,"attempt":rx.attempt,"received":rx.written});
                self.control(ack);
            }
        }
    }

    fn finish(&mut self, expected: Option<&str>) {
        let rx = self.incoming.as_mut().unwrap();
        let hash = rx.digest.as_ref().map(Digest::hex);
        if rx.written != rx.meta.size || (hash.is_some() && hash.as_deref() != expected) {
            return self.abort_receive("integrity", true);
        }
        let ok =
            rx.file.flush().is_ok() && rx.file.metadata().is_ok_and(|m| m.len() == rx.meta.size);
        let rx = self.incoming.take().unwrap();
        drop(rx.file);
        if !ok || self.session.received(&rx.meta, rx.path).is_err() {
            self.session.failed(&rx.meta.id, "in", "disk");
            self.control(json!({"k":"abort","id":rx.meta.id,"attempt":rx.attempt,"reason":"disk"}));
        } else if !rx.attempt.is_empty() {
            self.control(
                json!({"k":"complete","id":rx.meta.id,"attempt":rx.attempt,"sha256":hash}),
            );
        }
    }

    fn text(&mut self, data: &[u8]) -> Result<(), &'static str> {
        let msg: Value = serde_json::from_slice(data).map_err(|_| "control")?;
        let id = msg["id"].as_str().ok_or("metadata")?;
        let kind = msg["k"].as_str().ok_or("control")?;
        let attempt = msg["attempt"].as_str().unwrap_or_default();
        if kind == "meta" {
            let meta: Meta = serde_json::from_value(msg.clone()).map_err(|_| "metadata")?;
            let attempt = if msg["flow"] == 1 { attempt } else { "" };
            let integrity = !attempt.is_empty() && msg["integrity"] == "sha256";
            if let Err(reason) = self.begin(meta, attempt.into(), integrity, msg["window"] == 1) {
                self.session.failed(id, "in", reason);
                self.control(json!({"k":"abort","id":id,"attempt":attempt,"reason":reason}));
            }
            return Ok(());
        }
        if self
            .incoming
            .as_ref()
            .is_some_and(|rx| rx.meta.id == id && (rx.attempt.is_empty() || rx.attempt == attempt))
        {
            match kind {
                "done" => self.finish(msg["sha256"].as_str()),
                "restart" => self.restart(),
                "pause" if !attempt.is_empty() => {
                    if let Some(paused) = msg["paused"].as_bool() {
                        let rx = self.incoming.as_mut().unwrap();
                        rx.paused = paused;
                        rx.activity = Instant::now();
                        self.session
                            .emit(json!({"kind":"pause","id":id,"paused":paused}));
                    }
                }
                "abort" => {
                    let (reason, discard) =
                        incoming_abort(msg["reason"].as_str().unwrap_or_default());
                    self.abort_receive(reason, discard);
                }
                _ => {}
            }
        }
        let Some(tx) = &mut self.outgoing else {
            return Ok(());
        };
        if tx.task.meta.id != id || tx.task.attempt != attempt {
            return Ok(());
        }
        let total = tx.task.meta.size;
        match kind {
            "checking" if !tx.ready && !tx.checking => {
                tx.checking = true;
                tx.activity = Instant::now();
            }
            "ready" if !tx.ready => {
                let offset = msg["offset"].as_u64().unwrap_or(0);
                let integrity = msg["integrity"] == "sha256";
                if offset > 0 && (!integrity || offset >= total || tx.restarting) {
                    self.abort_send("bad-offset");
                    return Ok(());
                }
                if integrity {
                    let Ok(hash) =
                        Digest::prefix(&mut tx.file, offset, || self.session.bus.cancelled(id))
                    else {
                        if !self.session.bus.cancelled(id) {
                            self.abort_send("source");
                        }
                        return Ok(());
                    };
                    if offset > 0 && msg["prefixSha256"] != hash.hex() {
                        tx.file.rewind().map_err(|_| "source")?;
                        tx.restarting = true;
                        tx.activity = Instant::now();
                        self.control(json!({"k":"restart","id":id,"attempt":attempt}));
                        return Ok(());
                    }
                    tx.digest = Some(hash);
                }
                tx.sent = offset;
                tx.acknowledged = offset;
                tx.ready = true;
                tx.activity = Instant::now();
                if self.session.turn.is_some() && msg["ackEvery"] == TURN_ACK {
                    tx.window.limit = TURN_WINDOW;
                } else if self.session.turn.is_none() && msg["ackEvery"] == ACK {
                    tx.window.adaptive = true;
                    tx.window.sampled = offset;
                    tx.window.since = tx.activity;
                }
                // A ready receiver owns this attempt, including one starting
                // at byte zero. The UI must keep retries on this protocol.
                self.session.progress(id, "out", offset, total);
            }
            "ack" if tx.ready => {
                let received = msg["received"].as_u64().ok_or("bad-ack")?;
                if received > tx.sent {
                    return Err("bad-ack");
                }
                if received > tx.acknowledged {
                    if let Err(reason) = tx.task.source.check() {
                        self.abort_send(reason);
                        return Ok(());
                    }
                    tx.acknowledged = received;
                    tx.activity = Instant::now();
                    if tx.window.acknowledge(received, tx.activity) {
                        self.session
                            .emit(json!({"kind":"window","bytes":tx.window.limit,"id":id}));
                    }
                    if tx.activity >= tx.next_progress || received == total {
                        self.session.progress(id, "out", received, total);
                        tx.next_progress = tx.activity + Duration::from_millis(100);
                    }
                }
            }
            "complete" if tx.finishing => {
                if tx
                    .digest
                    .as_ref()
                    .is_some_and(|hash| msg["sha256"] != hash.hex())
                {
                    self.abort_send("integrity");
                    return Ok(());
                }
                self.session
                    .emit(json!({"kind":"sent","id":id,"attempt":attempt}));
                self.outgoing = None;
            }
            "abort" => {
                let reason = match msg["reason"].as_str().unwrap_or_default() {
                    "cancelled" | "对方已取消接收" => "peer-declined",
                    "disk-full" => "disk-full",
                    "integrity" => "integrity",
                    s if s.contains("200 MiB") => "browser-limit",
                    s if s.contains("校验") => "integrity",
                    s if s.contains("磁盘空间") => "disk-full",
                    _ => "peer-abort",
                };
                self.outgoing = None;
                self.session.failed(id, "out", reason);
            }
            _ => {}
        }
        Ok(())
    }

    fn process(&mut self, msg: Message) -> Result<(), &'static str> {
        match msg {
            Message::Rtc(event) => match event {
                RtcEvent::Assisting => self.session.emit(json!({"kind":"assisting"})),
                RtcEvent::Pair(sas) => self.session.emit(json!({"kind":"pair", "sas":sas})),
                RtcEvent::Confirm(accept) => {
                    if let Peer::Mesh(peer) = &self.peer {
                        peer.command(json!({"op":"confirm","accept":accept}))?;
                    }
                }
                RtcEvent::Signal(data) => self.session.emit(json!({"kind":"signal","data":data})),
                RtcEvent::State(state) => {
                    if state == "closed" {
                        return Err("closed");
                    }
                    if state == "open" {
                        self.stats();
                        self.session.state("open");
                    }
                }
                RtcEvent::Error(reason) => {
                    self.stats();
                    return Err(reason);
                }
                RtcEvent::Text(data) => self.text(&data)?,
                RtcEvent::Binary(data) => self.binary(&data),
                RtcEvent::Writable => {}
            },
            Message::Signal(data) => self.peer.signal(data)?,
            Message::Send(task) => {
                let id = task.meta.id.clone();
                if let Err(reason) = self.send(task) {
                    self.session.failed(&id, "out", reason);
                }
            }
            Message::Pause(id, paused) => {
                if let Some(tx) = self
                    .outgoing
                    .as_mut()
                    .filter(|t| t.task.meta.id == id && !t.finishing)
                {
                    tx.paused = paused;
                    tx.activity = Instant::now();
                    let msg =
                        json!({"k":"pause","id":id,"attempt":tx.task.attempt,"paused":paused});
                    self.control(msg);
                }
            }
            Message::Cancel(id, discard) => {
                if self.outgoing.as_ref().is_some_and(|t| t.task.meta.id == id) {
                    self.abort_send("cancelled");
                }
                if self.incoming.as_ref().is_some_and(|r| r.meta.id == id) {
                    self.abort_receive("cancelled", discard);
                }
                self.session.bus.cancelled.lock().unwrap().remove(&id);
            }
            _ => unreachable!(),
        }
        Ok(())
    }
}

pub(super) fn run(session: &Session, offer: bool, engine: Engine) -> Result<(), &'static str> {
    let peer = match engine {
        Engine::Rtc => Peer::Rtc(ffi::Rtc::new(session, offer)?),
        Engine::Easytier | Engine::Tailscale | Engine::Akkio | Engine::Room => Peer::Mesh(
            session
                .mesh
                .as_ref()
                .unwrap()
                .open(session, engine, offer)?,
        ),
        Engine::Quic => unreachable!(),
    };
    let mut link = Channel {
        peer,
        session,
        outgoing: None,
        incoming: None,
        controls: VecDeque::new(),
    };
    let mut next_stats = Instant::now() + Duration::from_secs(2);
    let mut probe_index = 0;
    let mut probing = session.probes.is_some();
    while !session.bus.stopping.load(Ordering::Acquire) {
        if session.bus.overloaded.load(Ordering::Acquire) {
            return Err("overloaded");
        }
        let wait = if probing {
            Duration::from_millis(100)
        } else {
            Duration::from_secs(1)
        };
        match session.rx.recv_timeout(wait) {
            Ok(Message::Stop) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Ok(msg) => link.process(msg)?,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        if probing {
            if let (Peer::Rtc(peer), Some(servers)) = (
                &link.peer,
                session.probes.as_ref().and_then(|pool| pool.get()),
            ) {
                while probe_index < servers.len() && peer.probe(servers[probe_index]) {
                    probe_index += 1;
                }
                probing = probe_index < servers.len();
            }
            probing &= session.start.elapsed() < Duration::from_secs(12);
        }
        if Instant::now() >= next_stats {
            link.stats();
            next_stats = Instant::now() + Duration::from_secs(3);
        }
        if link.outgoing.as_ref().is_some_and(|s| {
            !s.paused
                && s.activity.elapsed()
                    > if !s.ready && s.checking {
                        CHECK_TIMEOUT
                    } else {
                        TIMEOUT
                    }
        }) {
            link.abort_send("timeout");
        }
        if link.incoming.as_ref().is_some_and(|r| {
            !r.paused && r.activity.elapsed() > if r.resumable { CHECK_TIMEOUT } else { TIMEOUT }
        }) {
            link.abort_receive("timeout", false);
        }
        link.pump()?;
    }
    Ok(())
}
