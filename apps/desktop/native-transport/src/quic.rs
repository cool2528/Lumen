//! The authenticated TransferManager owns hashing, the resume bitmap and IO.
//! Its wire name is the SendShuttle file ID. The room card carries the display name.
use super::*;
use ffi::QuicEvent as Q;

struct Job {
    source: Arc<Source>,
    bus: Arc<Bus>,
    id: String,
    attempt: String,
}

// One reader per room. A session may enqueue only one chunk per pending file
// at a time, so one large file cannot monopolize the disk or the session loop.
#[derive(Default)]
pub(super) struct Preparer {
    queue: OnceLock<Result<SyncSender<Job>, &'static str>>,
    join: Mutex<Option<JoinHandle<()>>>,
}

impl Preparer {
    fn start(&self) -> Result<SyncSender<Job>, &'static str> {
        let (tx, rx) = mpsc::sync_channel::<Job>(512);
        let reader = thread::Builder::new()
            .name("lumen-prepare".into())
            .spawn(move || {
                for job in rx {
                    if job.bus.cancelled(&job.id) {
                        continue;
                    }
                    let result = job.source.manifest.lock().unwrap().step(&job.source);
                    job.bus
                        .post(Message::Quic(Q::Prepared(job.id, job.attempt, result)));
                }
            })
            .map_err(|_| "quic-source")?;
        *self.join.lock().unwrap() = Some(reader);
        Ok(tx)
    }

    fn schedule(&self, session: &Session, task: &Outgoing) -> Result<(), &'static str> {
        let tx = self
            .queue
            .get_or_init(|| self.start())
            .as_ref()
            .map_err(|e| *e)?;
        tx.try_send(Job {
            source: task.source.clone(),
            bus: session.bus.clone(),
            id: task.meta.id.clone(),
            attempt: task.attempt.clone(),
        })
        .map_err(|_| "overloaded")
    }
}

impl Drop for Preparer {
    fn drop(&mut self) {
        self.queue.take();
        if let Some(reader) = self.join.get_mut().unwrap().take() {
            let _ = reader.join();
        }
    }
}

enum Work {
    Idle,
    Reading,
    Ready(bool),
}

struct Pending {
    task: Outgoing,
    paused: bool,
    work: Work,
    report_at: Instant,
}

#[derive(Default)]
struct PendingFiles(HashMap<String, Pending>);

impl PendingFiles {
    fn advance(
        &mut self,
        id: &str,
        session: &Session,
        peer: &ffi::Quic,
        transfers: &mut HashMap<u64, Transfer>,
    ) -> Result<(), &'static str> {
        let file = self.0.get_mut(id).unwrap();
        if file.paused || session.bus.cancelled(id) {
            return Ok(());
        }
        match file.work {
            Work::Reading => {}
            Work::Idle => {
                if let Err(reason) = session.preparer.schedule(session, &file.task) {
                    self.0.remove(id);
                    session.failed(id, "out", reason);
                } else {
                    file.work = Work::Reading;
                }
            }
            Work::Ready(reused) => {
                let task = self.0.remove(id).unwrap().task;
                let tid = match peer.send(&task) {
                    Ok(tid) => tid,
                    Err(reason) => {
                        session.failed(id, "out", reason);
                        return Ok(());
                    }
                };
                if transfers.contains_key(&tid) {
                    return Err("duplicate-content");
                }
                session.emit(json!({"kind":"prepared","id":id,"reused":reused}));
                session.phase(id, "out", "waiting", 0, task.meta.size);
                transfers.insert(
                    tid,
                    Transfer {
                        meta: task.meta.clone(),
                        outgoing: Some(task),
                        pending_offset: None,
                        paused: false,
                        checking: true,
                        activity: Instant::now(),
                    },
                );
            }
        }
        Ok(())
    }
}

struct Transfer {
    meta: Meta,
    outgoing: Option<Outgoing>,
    pending_offset: Option<u64>,
    paused: bool,
    checking: bool,
    activity: Instant,
}

impl Transfer {
    fn timed_out(&self) -> bool {
        // The peer has to re-read saved chunks before its first ACK, and
        // verify the whole file after the last ACK. Keep the ordinary
        // inactivity limit during data transfer.
        let seconds = if self.checking {
            (30 + self.meta.size / (32 << 20)).clamp(120, 300)
        } else {
            120
        };
        !self.paused && self.activity.elapsed() > Duration::from_secs(seconds)
    }

    // on_offer runs before TransferManager has registered the receiver.
    // Announce it on the first progress event, when cancellation can reach it.
    // Empty files complete without a progress callback.
    fn announce(&mut self, session: &Session) {
        if let Some(offset) = self.pending_offset.take() {
            session.emit(json!({"kind":"incoming","meta":self.meta,"offset":offset}));
        }
    }

    fn direction(&self) -> &str {
        if self.outgoing.is_some() {
            "out"
        } else {
            "in"
        }
    }
}

fn discard_partial(session: &Session, id: &str) {
    for suffix in [".np2p.part", ".np2p.state", ".np2p.state.tmp"] {
        let _ = fs::remove_file(session.folder.join(format!("{id}{suffix}")));
    }
}

pub(super) fn run(session: &Session, offer: bool) -> Result<(), &'static str> {
    let (peer, key) = ffi::Quic::new(session, offer)?;
    session.emit(json!({"kind":"signal","data":{"kind":"key","key":key}}));
    let mut transfers = HashMap::<u64, Transfer>::new();
    let mut pending = PendingFiles::default();
    let mut resuming = HashMap::<u64, String>::new();
    let mut open = false;
    let mut next_stats = Instant::now();
    while !session.bus.stopping.load(Ordering::Acquire) {
        if session.bus.overloaded.load(Ordering::Acquire) {
            return Err("overloaded");
        }
        match session.rx.recv_timeout(Duration::from_secs(1)) {
            Ok(Message::Stop) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Ok(Message::Signal(data)) => peer.signal(data)?,
            Ok(Message::Quic(q)) => match q {
                Q::Frame(frame) => {
                    session.emit(json!({"kind":"signal","data":{"kind":"frame","frame":frame}}))
                }
                Q::Pair(sas, trusted) => session.emit(json!({"kind":"pair","sas":sas,
                    "fingerprint":session.bus.fingerprint.get(),"trustedName":trusted})),
                Q::State(state) => match state.as_str() {
                    "connected" => {
                        let bus = &session.bus;
                        // Commit only once both ends completed the authenticated session.
                        if let Some(name) = bus
                            .decision
                            .lock()
                            .unwrap()
                            .as_mut()
                            .and_then(|d| d.remember.take())
                        {
                            bus.devices
                                .trusted
                                .lock()
                                .unwrap()
                                .insert(bus.fingerprint.get().unwrap().clone(), name);
                        }
                        open = true;
                        session.state("open");
                    }
                    "closed" | "failed" => return Err("closed"),
                    _ => {}
                },
                Q::Error(code) => {
                    return Err(match code {
                        4 => "authentication",
                        5 => "rejected",
                        6 => "ice",
                        7 => "timeout",
                        _ => "quic",
                    })
                }
                Q::Prepared(id, attempt, result) => {
                    let Some(file) = pending.0.get_mut(&id).filter(|p| p.task.attempt == attempt)
                    else {
                        continue;
                    };
                    file.work = match result {
                        Ok(ffi::Step::More(done)) => {
                            if Instant::now() >= file.report_at {
                                session.phase(&id, "out", "preparing", done, file.task.meta.size);
                                file.report_at = Instant::now() + Duration::from_millis(120);
                            }
                            Work::Idle
                        }
                        Ok(ffi::Step::Ready { reused }) => Work::Ready(reused),
                        Err(reason) => {
                            pending.0.remove(&id);
                            session.failed(&id, "out", reason);
                            continue;
                        }
                    };
                    pending.advance(&id, session, &peer, &mut transfers)?;
                }
                Q::Verify(tid, id, partial, done, total) => {
                    if partial {
                        if done == 0 {
                            resuming.insert(tid, id.clone());
                        }
                        if resuming.contains_key(&tid) {
                            session.phase(&id, "in", "resuming", done, total);
                        }
                    } else if let Some(transfer) = transfers.get_mut(&tid) {
                        transfer.announce(session);
                        transfer.activity = Instant::now();
                        session.phase(&id, "in", "verifying", done, total);
                    }
                }
                Q::DiskFull(id) => {
                    resuming.retain(|_, key| key != &id);
                    session.failed(&id, "in", "disk-full");
                }
                Q::Offer(tid, id, size, offset) => {
                    resuming.remove(&tid);
                    if transfers.contains_key(&tid) {
                        return Err("duplicate-content");
                    }
                    let meta = Meta {
                        name: id.clone(),
                        id,
                        size,
                        mime: "application/octet-stream".into(),
                    };
                    transfers.insert(
                        tid,
                        Transfer {
                            meta,
                            outgoing: None,
                            pending_offset: Some(offset),
                            paused: false,
                            checking: false,
                            activity: Instant::now(),
                        },
                    );
                }
                Q::Paused(tid, paused) => {
                    if let Some(transfer) = transfers.get_mut(&tid).filter(|t| t.outgoing.is_none())
                    {
                        transfer.announce(session);
                        transfer.paused = paused;
                        transfer.activity = Instant::now();
                        session.emit(json!({"kind":"pause","id":transfer.meta.id,"paused":paused}));
                    }
                }
                Q::Progress(tid, done, total) => {
                    if let Some(transfer) = transfers.get_mut(&tid) {
                        transfer.announce(session);
                        transfer.checking = done == total;
                        transfer.activity = Instant::now();
                        session.progress(&transfer.meta.id, transfer.direction(), done, total);
                        if done == total && transfer.outgoing.is_some() {
                            session.phase(&transfer.meta.id, "out", "confirming", done, total);
                        }
                    }
                }
                Q::Complete(tid) => {
                    if let Some(mut transfer) = transfers.remove(&tid) {
                        transfer.announce(session);
                        if let Some(tx) = transfer.outgoing {
                            session
                                .emit(json!({"kind":"sent","id":tx.meta.id,"attempt":tx.attempt}));
                        } else {
                            let path = session.folder.join(&transfer.meta.id);
                            session.received(&transfer.meta, path)?;
                        }
                    }
                }
                Q::Failed(tid, cancelled) => {
                    if let Some(id) = resuming.remove(&tid) {
                        if cancelled {
                            discard_partial(session, &id);
                        }
                        session.failed(
                            &id,
                            "in",
                            if cancelled {
                                "peer-abort"
                            } else {
                                "quic-transfer"
                            },
                        );
                    }
                    if let Some(transfer) = transfers.remove(&tid) {
                        if cancelled && transfer.outgoing.is_none() {
                            discard_partial(session, &transfer.meta.id);
                        }
                        session.failed(
                            &transfer.meta.id,
                            transfer.direction(),
                            if cancelled {
                                "peer-abort"
                            } else {
                                "quic-transfer"
                            },
                        );
                    }
                }
            },
            Ok(Message::Send(task)) => {
                if !open {
                    return Err("not-paired");
                }
                let id = task.meta.id.clone();
                if pending.0.contains_key(&id) {
                    return Err("duplicate-content");
                }
                session.phase(&id, "out", "preparing", 0, task.meta.size);
                pending.0.insert(
                    id.clone(),
                    Pending {
                        task,
                        paused: false,
                        work: Work::Idle,
                        report_at: Instant::now(),
                    },
                );
                pending.advance(&id, session, &peer, &mut transfers)?;
            }
            Ok(Message::Pause(id, paused)) => {
                if let Some(file) = pending.0.get_mut(&id) {
                    file.paused = paused;
                    pending.advance(&id, session, &peer, &mut transfers)?;
                } else if let Some((&tid, tx)) = transfers
                    .iter_mut()
                    .find(|(_, t)| t.meta.id == id && t.outgoing.is_some())
                {
                    if peer.pause(tid, paused) {
                        tx.paused = paused;
                        tx.activity = Instant::now();
                    }
                }
            }
            Ok(Message::Cancel(id, discard)) => {
                if pending.0.remove(&id).is_some() {
                    session.failed(&id, "out", "cancelled");
                } else if let Some((&tid, _)) = resuming.iter().find(|(_, key)| **key == id) {
                    resuming.remove(&tid);
                    peer.cancel(tid);
                    if discard {
                        discard_partial(session, &id);
                    }
                    session.failed(&id, "in", "cancelled");
                } else if let Some(tid) = transfers
                    .iter()
                    .find(|(_, t)| t.meta.id == id)
                    .map(|(t, _)| *t)
                {
                    peer.cancel(tid);
                    let transfer = transfers.remove(&tid).unwrap();
                    if discard && transfer.outgoing.is_none() {
                        discard_partial(session, &id);
                    }
                    session.failed(&id, transfer.direction(), "cancelled");
                }
                session.bus.cancelled.lock().unwrap().remove(&id);
            }
            Ok(Message::Rtc(_)) => unreachable!(),
        }
        if open && Instant::now() >= next_stats {
            if let Some(stats) = peer.stats() {
                session.emit(stats);
            }
            next_stats = Instant::now() + Duration::from_secs(3);
        }
        if transfers.values().any(Transfer::timed_out) {
            return Err("timeout");
        }
    }
    Ok(())
}
