//! One lazy, application-owned network process per room. Only the host can
//! select its executable and the dedicated, authorized tsnet state directory.
use super::*;
use ffi::RtcEvent;
use std::io::{self, Write};
use std::process::{Child, ChildStdin, Command, Stdio};

const MAX_FRAME: usize = 64 * 1024;
const SESSION_LEN: usize = 16;
const LIMIT: usize = 8;
type Subscribers = Arc<Mutex<HashMap<String, Arc<Bus>>>>;

pub(super) struct Mesh {
    executable: PathBuf,
    account: Option<PathBuf>,
    process: Mutex<Option<Arc<Process>>>,
}

struct Process {
    child: Mutex<Child>,
    writer: Mutex<Option<ChildStdin>>,
    subscribers: Subscribers,
    reader: Option<JoinHandle<()>>,
}

pub(super) struct Peer {
    id: String,
    pub(super) tunnel: bool,
    process: Arc<Process>,
}

impl Mesh {
    pub(super) fn new(executable: PathBuf, account: Option<PathBuf>) -> Self {
        Self {
            executable,
            account,
            process: Mutex::new(None),
        }
    }

    fn spawn(&self) -> io::Result<Process> {
        let mut cmd = Command::new(&self.executable);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        if let Some(dir) = &self.account {
            cmd.arg("room").arg(dir);
        }
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let writer = child.stdin.take().unwrap();
        let mut output = child.stdout.take().unwrap();
        let subscribers = Subscribers::default();
        let sessions = subscribers.clone();
        let reader = thread::spawn(move || {
            while read_frame(&mut output, &sessions).is_ok() {}
            for (_, bus) in sessions.lock().unwrap().drain() {
                bus.post(Message::Rtc(RtcEvent::Error("mesh-closed")));
            }
        });
        Ok(Process {
            child: Mutex::new(child),
            writer: Mutex::new(Some(writer)),
            subscribers,
            reader: Some(reader),
        })
    }

    pub(super) fn open(
        &self,
        session: &Session,
        engine: Engine,
        offer: bool,
    ) -> Result<Peer, &'static str> {
        if matches!(engine, Engine::Tailscale) && self.account.is_none() {
            return Err("mesh-unavailable");
        }
        let mut running = self.process.lock().unwrap();
        if let Some(proc) = running.as_ref() {
            if proc
                .child
                .lock()
                .unwrap()
                .try_wait()
                .map_err(|_| "mesh-closed")?
                .is_some()
            {
                *running = None;
            }
        }
        if running.is_none() {
            *running = Some(Arc::new(self.spawn().map_err(|_| "mesh-unavailable")?));
        }
        let process = running.as_ref().unwrap().clone();
        let mut sessions = process.subscribers.lock().unwrap();
        if sessions.len() >= LIMIT {
            return Err("overloaded");
        }
        sessions.insert(session.id.clone(), session.bus.clone());
        drop(sessions);
        let peer = Peer {
            tunnel: matches!(engine, Engine::Room) || session.assist,
            id: session.id.clone(),
            process,
        };
        let cfg = &session.host.config;
        peer.command(json!({
            "op":"open", "engine":engine, "server":offer, "assist":session.assist,
            "options":{"stun":cfg.stun, "ports":cfg.ports, "bind":cfg.bind_address}
        }))?;
        Ok(peer)
    }

    pub(super) fn close(&self) {
        let process = self.process.lock().unwrap().take();
        drop(process);
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        // EOF asks the helper to tear down its virtual stacks and tsnet.
        self.writer.get_mut().unwrap().take();
        let child = self.child.get_mut().unwrap();
        let until = Instant::now() + Duration::from_millis(500);
        while matches!(child.try_wait(), Ok(None)) && Instant::now() < until {
            thread::sleep(Duration::from_millis(10));
        }
        if !matches!(child.try_wait(), Ok(Some(_))) {
            let _ = child.kill();
            let _ = child.wait();
        }
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
    }
}

fn read_frame(r: &mut impl Read, sessions: &Subscribers) -> io::Result<()> {
    let mut header = [0; 5 + SESSION_LEN];
    r.read_exact(&mut header)?;
    let size = u32::from_be_bytes(header[..4].try_into().unwrap()) as usize;
    if size == 0 || size > MAX_FRAME {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let id = std::str::from_utf8(&header[5..]).map_err(|_| io::ErrorKind::InvalidData)?;
    let mut data = vec![0; size];
    r.read_exact(&mut data)?;
    let Some(bus) = sessions.lock().unwrap().get(id).cloned() else {
        return Ok(());
    };
    let event = match header[4] {
        0 => {
            let ev: Value = serde_json::from_slice(&data)?;
            match ev["kind"].as_str() {
                Some("signal") => RtcEvent::Signal(ev["data"].clone()),
                Some("path") if ev["stage"] == "assisting" => RtcEvent::Assisting,
                Some("pair") => {
                    RtcEvent::Pair(ev["sas"].as_str().ok_or(io::ErrorKind::InvalidData)?.into())
                }
                Some("state") if ev["state"] == "open" => RtcEvent::State("open".into()),
                Some("error") if ev["reason"] == "authentication" => {
                    RtcEvent::Error("authentication")
                }
                _ => RtcEvent::Error("mesh-closed"),
            }
        }
        1 => RtcEvent::Text(data),
        2 => RtcEvent::Binary(data),
        _ => return Err(io::ErrorKind::InvalidData.into()),
    };
    bus.post(Message::Rtc(event));
    Ok(())
}

impl Peer {
    fn write(&self, kind: u8, body: &[u8]) -> Result<(), &'static str> {
        if body.is_empty() || body.len() > MAX_FRAME {
            return Err("mesh-format");
        }
        let mut frame = Vec::with_capacity(5 + SESSION_LEN + body.len());
        frame.extend_from_slice(&(body.len() as u32).to_be_bytes());
        frame.push(kind);
        frame.extend_from_slice(self.id.as_bytes());
        frame.extend_from_slice(body);
        self.process
            .writer
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .write_all(&frame)
            .map_err(|_| "mesh-closed")
    }

    pub(super) fn command(&self, cmd: Value) -> Result<(), &'static str> {
        self.write(0, cmd.to_string().as_bytes())
    }

    pub(super) fn send(&self, data: &[u8], binary: bool) -> Result<bool, &'static str> {
        self.write(if binary { 2 } else { 1 }, data)?;
        Ok(true)
    }
}

impl Drop for Peer {
    fn drop(&mut self) {
        self.process.subscribers.lock().unwrap().remove(&self.id);
        let _ = self.command(json!({"op":"close"}));
    }
}
