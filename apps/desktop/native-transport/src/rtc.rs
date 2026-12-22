//! Reliable ordered lumen-file protocol. File IO and the cumulative ACK
//! window live on the owning native thread, never on a WebView event loop.
use super::*;
use ffi::RtcEvent;
use std::{collections::VecDeque, fs::OpenOptions, io::Write};

const CHUNK: usize = 16 * 1024;
const WINDOW: u64 = 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(60);

struct Sender {
    task: Outgoing,
    file: File,
    ready: bool,
    sent: u64,
    acknowledged: u64,
    pending: Vec<u8>,
    finishing: bool,
    activity: Instant,
}

struct ReceiverFile {
    meta: Meta,
    attempt: String,
    path: PathBuf,
    file: File,
    written: u64,
    confirmed: u64,
    activity: Instant,
}

struct Channel<'a> {
    peer: ffi::Rtc<'a>,
    session: &'a Session,
    outgoing: Option<Sender>,
    incoming: Option<ReceiverFile>,
    controls: VecDeque<Vec<u8>>,
}

impl Channel<'_> {
    fn control(&mut self, msg: Value) {
        self.controls.push_back(msg.to_string().into_bytes());
    }

    fn send(&mut self, task: Outgoing) -> Result<(), &'static str> {
        if self.outgoing.is_some() {
            return Err("busy");
        }
        let file = File::open(&task.source.path).map_err(|_| "source")?;
        let m = &task.meta;
        self.control(
            json!({"k":"meta","id":m.id,"name":m.name,"mime":m.mime,"size":m.size,
                            "flow":1,"attempt":task.attempt}),
        );
        self.outgoing = Some(Sender {
            task,
            file,
            ready: false,
            sent: 0,
            acknowledged: 0,
            pending: Vec::with_capacity(CHUNK),
            finishing: false,
            activity: Instant::now(),
        });
        Ok(())
    }

    fn pump(&mut self) -> Result<(), &'static str> {
        if self.controls.len() > 64 {
            return Err("control-overflow");
        }
        while let Some(control) = self.controls.front() {
            if !self.peer.send(control, false)? {
                return Ok(());
            }
            self.controls.pop_front();
        }
        let Some(tx) = &mut self.outgoing else {
            return Ok(());
        };
        if !tx.ready || tx.finishing {
            return Ok(());
        }
        let total = tx.task.meta.size;
        let end = total.min(tx.acknowledged + WINDOW);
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
            tx.sent += tx.pending.len() as u64;
            tx.pending.clear();
        }
        if tx.acknowledged == total {
            let done =
                json!({"k":"done","id":tx.task.meta.id,"attempt":tx.task.attempt,"size":total});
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
            self.session.failed(&rx.meta.id, "in", reason);
            drop(rx.file);
            if discard {
                let _ = fs::remove_file(rx.path);
            }
        }
    }

    fn begin(&mut self, meta: Meta, attempt: String) -> Result<(), &'static str> {
        let flow = !attempt.is_empty();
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
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open(&path)
            .map_err(|_| "disk")?;
        let existing = file.metadata().map_err(|_| "disk")?.len();
        let offset = if flow && existing < meta.size {
            existing
        } else {
            0
        };
        file.set_len(offset)
            .and_then(|_| file.seek(SeekFrom::Start(offset)))
            .map_err(|_| "disk")?;
        self.session
            .emit(json!({"kind":"incoming","meta":meta,"offset":offset}));
        if flow {
            self.control(json!({"k":"ready","id":meta.id,"attempt":attempt,"offset":offset}));
        }
        self.incoming = Some(ReceiverFile {
            meta,
            attempt,
            path,
            file,
            written: offset,
            confirmed: offset,
            activity: Instant::now(),
        });
        Ok(())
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
        rx.written += data.len() as u64;
        rx.activity = Instant::now();
        if rx.written - rx.confirmed >= WINDOW || rx.written == rx.meta.size {
            rx.confirmed = rx.written;
            self.session
                .progress(&rx.meta.id, "in", rx.written, rx.meta.size);
            if !rx.attempt.is_empty() {
                let ack =
                    json!({"k":"ack","id":rx.meta.id,"attempt":rx.attempt,"received":rx.written});
                self.control(ack);
            }
        }
    }

    fn finish(&mut self) {
        let Some(mut rx) = self.incoming.take() else {
            return;
        };
        let ok = rx.written == rx.meta.size && rx.file.flush().is_ok();
        drop(rx.file);
        if !ok || self.session.received(&rx.meta, rx.path).is_err() {
            self.session.failed(&rx.meta.id, "in", "disk");
            self.control(json!({"k":"abort","id":rx.meta.id,"attempt":rx.attempt,"reason":"disk"}));
        } else if !rx.attempt.is_empty() {
            self.control(json!({"k":"complete","id":rx.meta.id,"attempt":rx.attempt}));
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
            if let Err(reason) = self.begin(meta, attempt.into()) {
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
                "done" => self.finish(),
                "abort" => self.abort_receive("peer-abort", msg["reason"] == "cancelled"),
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
            "ready" if !tx.ready => {
                let offset = msg["offset"].as_u64().unwrap_or(0);
                if offset > total {
                    return Err("bad-offset");
                }
                tx.file
                    .seek(SeekFrom::Start(offset))
                    .map_err(|_| "source")?;
                tx.sent = offset;
                tx.acknowledged = offset;
                tx.ready = true;
                tx.activity = Instant::now();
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
                    tx.acknowledged = received;
                    tx.activity = Instant::now();
                    self.session.progress(id, "out", received, total);
                }
            }
            "complete" if tx.finishing => {
                self.session
                    .emit(json!({"kind":"sent","id":id,"attempt":attempt}));
                self.outgoing = None;
            }
            "abort" => {
                let reason = if msg["reason"]
                    .as_str()
                    .is_some_and(|s| s.contains("200 MiB"))
                {
                    "browser-limit"
                } else {
                    "peer-abort"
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
                RtcEvent::Signal(data) => self.session.emit(json!({"kind":"signal","data":data})),
                RtcEvent::State(state) => {
                    if state == "closed" {
                        return Err("closed");
                    }
                    if state == "open" {
                        self.session.state("open");
                    }
                }
                RtcEvent::Error => return Err("rtc"),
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

pub(super) fn run(session: &Session, offer: bool) -> Result<(), &'static str> {
    let peer = ffi::Rtc::new(session, offer)?;
    let mut link = Channel {
        peer,
        session,
        outgoing: None,
        incoming: None,
        controls: VecDeque::new(),
    };
    while !session.bus.stopping.load(Ordering::Acquire) {
        if session.bus.overloaded.load(Ordering::Acquire) {
            return Err("overloaded");
        }
        match session.rx.recv_timeout(Duration::from_secs(1)) {
            Ok(Message::Stop) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Ok(msg) => link.process(msg)?,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        if link
            .outgoing
            .as_ref()
            .is_some_and(|s| s.activity.elapsed() > TIMEOUT)
        {
            link.abort_send("timeout");
        }
        if link
            .incoming
            .as_ref()
            .is_some_and(|r| r.activity.elapsed() > TIMEOUT)
        {
            link.abort_receive("timeout", false);
        }
        link.pump()?;
    }
    Ok(())
}
