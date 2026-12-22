//! The authenticated TransferManager owns hashing, the resume bitmap and IO.
//! Its wire name is the Lumen file ID. The room card carries the display name.
use super::*;
use ffi::QuicEvent as Q;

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
                Q::DiskFull(id) => session.failed(&id, "in", "disk-full"),
                Q::Offer(tid, id, size, offset) => {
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
                match peer.send(&task) {
                    Ok((tid, reused)) => {
                        session.emit(json!({"kind":"prepared","id":task.meta.id,"reused":reused}));
                        if transfers.contains_key(&tid) {
                            return Err("duplicate-content");
                        }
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
                    Err(reason) => session.failed(&task.meta.id, "out", reason),
                }
            }
            Ok(Message::Pause(id, paused)) => {
                if let Some((&tid, tx)) = transfers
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
                if let Some(tid) = transfers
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
