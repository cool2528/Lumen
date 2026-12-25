use lumen_native_transport::{Config, Devices, Host, Transport};
use serde_json::{json, Value};
use std::{
    fs,
    path::PathBuf,
    sync::{mpsc, Arc},
    time::Duration,
};

struct Pair {
    peers: [Transport; 2],
    events: mpsc::Receiver<(usize, Value)>,
    root: PathBuf,
    session: String,
}

impl Pair {
    fn new() -> Self {
        Self::with_devices(Default::default())
    }

    fn with_devices(devices: [Arc<Devices>; 2]) -> Self {
        let (tx, events) = mpsc::channel();
        let root = std::env::temp_dir().join(format!("lumen-测试-{:016x}", rand::random::<u64>()));
        let peers = [0, 1].map(|side| {
            let tx = tx.clone();
            let host = Transport::with_devices(
                Host {
                    config: Config {
                        root: root.join(side.to_string()),
                        stun: vec![],
                        bind_address: Some("127.0.0.1".into()),
                        ports: None,
                    },
                    emit: Box::new(move |event| tx.send((side, event)).unwrap()),
                    register: Box::new(|_, path, size| {
                        assert_eq!(path.metadata().unwrap().len(), size)
                    }),
                },
                devices[side].clone(),
            );
            match std::env::var_os("SENDSHUTTLE_TEST_MESH") {
                Some(path) => host.with_mesh(path.into(), None),
                None => host,
            }
        });
        Self {
            peers,
            events,
            root,
            session: String::new(),
        }
    }

    fn command(&self, side: usize, mut cmd: Value) {
        cmd["session"] = json!(self.session);
        self.peers[side]
            .command(serde_json::from_value(cmd).unwrap())
            .unwrap();
    }

    fn next(&self) -> (usize, Value) {
        loop {
            let (side, event) = self.next_event();
            if event["kind"] != "phase" {
                return (side, event);
            }
        }
    }

    fn next_event(&self) -> (usize, Value) {
        loop {
            let (side, event) = self
                .events
                .recv_timeout(Duration::from_secs(25))
                .expect("transport timeout");
            if event["session"] != self.session {
                continue;
            }
            if event["kind"] == "signal" {
                self.command(1 - side, json!({"op":"signal","data":event["data"]}));
            } else if !matches!(
                event["kind"].as_str(),
                Some("stats" | "quic-stats" | "prepared" | "window")
            ) {
                return (side, event);
            }
        }
    }

    fn connect(&mut self, engine: &str) {
        self.pair(engine, false, [false; 2]);
    }

    fn pair(&mut self, engine: &str, remember: bool, trusted: [bool; 2]) {
        self.session = format!("{:016x}", rand::random::<u64>());
        for side in [0, 1] {
            self.command(
                side,
                json!({"op":"open","engine":engine,"offer":side==0,"scope":"sharedscope12345"}),
            );
        }
        let mut codes = [Value::Null, Value::Null];
        let mut ready = [false; 2];
        while ready != [true, true] {
            let (side, event) = self.next();
            match event["kind"].as_str().unwrap() {
                "pair" => {
                    if engine == "quic" {
                        assert_eq!(event["fingerprint"].as_str().unwrap().len(), 64);
                    } else {
                        assert!(event["fingerprint"].is_null());
                        assert_eq!(event["sas"].as_str().unwrap().len(), 6);
                    }
                    assert_eq!(event["trustedName"].is_string(), trusted[side]);
                    codes[side] = event["sas"].clone();
                    if codes.iter().all(|sas| sas.is_string()) {
                        assert!(codes[0] == codes[1]);
                        for i in [0, 1] {
                            if !trusted[i] {
                                self.command(
                                    i,
                                    json!({"op":"confirm","accept":true,
                                    "remember":remember.then_some("工作电脑")}),
                                );
                            }
                        }
                    }
                }
                "state" => ready[side] = event["state"] == "open",
                _ => panic!("negotiation failed: {event}"),
            }
        }
        if engine != "rtc" {
            assert!(codes[0].is_string());
        }
    }

    fn close(&self) {
        for side in [0, 1] {
            self.command(side, json!({"op":"close"}));
        }
    }

    fn start(&self, id: &str, bytes: &[u8]) {
        self.start_from(0, id, bytes);
    }

    fn start_from(&self, side: usize, id: &str, bytes: &[u8]) {
        let source = self.root.join(format!("源文件{side}.bin"));
        fs::write(&source, bytes).unwrap();
        let peer = &self.peers[side];
        let file = peer.source(source, false).unwrap();
        let token = file["token"].as_str().unwrap();
        assert!(peer.read(token, bytes.len() as u64, 1).is_err());
        assert!(peer.read("../unknown", 0, 0).is_err());
        self.command(side,json!({"op":"send","token":token,
            "attempt":format!("{:016x}",rand::random::<u64>()),
            "meta":{"id":id,"name":"源文件.bin","mime":"application/octet-stream","size":bytes.len()}}));
        self.command(side, json!({"op":"release","token":token}));
        assert!(peer.read(token, 0, 0).is_err());
    }

    fn exchange_identical(&self, bytes: &[u8]) {
        let ids = ["samefile0001", "samefile0002"];
        let mut sent = [false; 2];
        let mut received = [false; 2];
        for (side, id) in ids.iter().enumerate() {
            self.start_from(side, id, bytes);
        }
        while sent != [true; 2] || received != [true; 2] {
            let (side, event) = self.next();
            match event["kind"].as_str().unwrap() {
                "sent" => {
                    assert_eq!(event["id"], ids[side]);
                    assert!(!sent[side]);
                    sent[side] = true;
                }
                "received" => {
                    assert_eq!(event["meta"]["id"], ids[1 - side]);
                    assert!(!received[side]);
                    let path = self
                        .root
                        .join(side.to_string())
                        .join(format!("ready-{}", event["token"].as_str().unwrap()));
                    assert!(fs::read(path).unwrap() == bytes);
                    received[side] = true;
                }
                "incoming" | "progress" => {}
                _ => panic!("simultaneous transfer failed: {event}"),
            }
        }
    }

    fn preparation_controls(&self, bytes: &[u8]) {
        let source = self.root.join("preparing.bin");
        fs::write(&source, bytes).unwrap();
        let file = self.peers[0].source(source, false).unwrap();
        let id = "prepare00001";
        let start = |attempt: &str| {
            self.command(0, json!({"op":"send","token":file["token"],"attempt":attempt,
                "meta":{"id":id,"name":"preparing.bin","mime":"application/octet-stream","size":bytes.len()}}));
            self.command(0, json!({"op":"pause","id":id,"paused":true}));
            let (side, event) = self.next_event();
            assert_eq!(side, 0);
            assert_eq!(event["stage"], "preparing");
            assert_eq!(event["bytes"], 0);
            assert_eq!(event["total"], bytes.len());
        };
        start("firstattempt");
        // An independent transfer must finish while the first is still paused
        // locally, without advertising a file to the other peer.
        self.start("nextfile0001", b"next");
        self.finish(b"next", false);
        self.command(0, json!({"op":"cancel","id":id,"discard":true}));
        let (side, event) = self.next();
        assert_eq!(side, 0);
        assert_eq!(event["id"], id);
        assert_eq!(event["reason"], "cancelled");
        start("secondattempt");
        self.command(0, json!({"op":"pause","id":id,"paused":false}));
        self.finish(bytes, false);
        self.command(0, json!({"op":"release","token":file["token"]}));
    }

    fn finish(&self, expected: &[u8], resumed: bool) {
        self.finish_with_pause(expected, resumed, None);
    }

    fn finish_with_pause(&self, expected: &[u8], resumed: bool, paused_id: Option<&str>) {
        let mut notices = 0;
        let (mut quic, mut checked_resume, mut checked_final) = (false, false, false);
        let (mut sent, mut received, mut started) = (false, false, false);
        while !sent || !received {
            let (side, event) = self.next_event();
            match event["kind"].as_str().unwrap() {
                "phase" => {
                    assert!(event["bytes"].as_u64().unwrap() <= event["total"].as_u64().unwrap());
                    match event["stage"].as_str().unwrap() {
                        "preparing" | "confirming" => assert_eq!(side, 0),
                        "waiting" => {
                            assert_eq!(side, 0);
                            quic = true;
                            if let Some(id) = paused_id {
                                self.command(0, json!({"op":"pause","id":id,"paused":true}));
                            }
                        }
                        "resuming" => {
                            assert_eq!(side, 1);
                            assert!(!started);
                            checked_resume = event["bytes"] == event["total"];
                        }
                        "verifying" => {
                            assert_eq!(side, 1);
                            assert!(started && !received);
                            assert_eq!(event["total"], expected.len());
                            checked_final = event["bytes"] == event["total"];
                        }
                        _ => panic!("unknown phase: {event}"),
                    }
                }
                "incoming" => {
                    assert_eq!(side, 1);
                    assert_eq!(event["offset"].as_u64().unwrap() > 0, resumed);
                    started = true;
                }
                "progress" => assert!(event["bytes"].as_u64() <= event["total"].as_u64()),
                "pause" => {
                    let id = paused_id.unwrap();
                    assert_eq!(side, 1);
                    assert_eq!(event["id"], id);
                    assert_eq!(event["paused"], notices == 0);
                    if notices == 0 {
                        std::thread::sleep(Duration::from_millis(180));
                        self.command(0, json!({"op":"pause","id":id,"paused":false}));
                    }
                    notices += 1;
                }
                "sent" => {
                    assert_eq!(side, 0);
                    assert!(!sent);
                    sent = true;
                }
                "received" => {
                    assert!(started);
                    assert!(!received);
                    assert_eq!(side, 1);
                    let path = self
                        .root
                        .join("1")
                        .join(format!("ready-{}", event["token"].as_str().unwrap()));
                    assert!(fs::read(path).unwrap() == expected, "payload mismatch");
                    received = true;
                }
                _ => panic!("transfer failed: {event}"),
            }
        }
        assert_eq!(notices, if paused_id.is_some() { 2 } else { 0 });
        if quic {
            assert!(checked_final);
            assert_eq!(checked_resume, resumed);
        }
    }
}

impl Drop for Pair {
    fn drop(&mut self) {
        for peer in &self.peers {
            peer.close_all();
        }
        let _ = fs::remove_dir_all(&self.root);
    }
}

#[test]
fn real_transports() {
    let mut pair = Pair::new();
    let bytes: Vec<u8> = (0..8 * 1024 * 1024 + 193)
        .map(|i| (i % 251) as u8)
        .collect();
    let mut engines = vec!["rtc", "quic"];
    if std::env::var_os("SENDSHUTTLE_TEST_MESH").is_some() {
        engines.push("easytier");
    }
    for engine in engines {
        eprintln!("testing {engine}");
        pair.connect(engine);
        let source = pair.root.join("changed.bin");
        fs::write(&source, b"AAAA").unwrap();
        let descriptor = pair.peers[0].source(source.clone(), false).unwrap();
        fs::write(&source, b"BBBB").unwrap();
        fs::File::options()
            .write(true)
            .open(&source)
            .unwrap()
            .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(86400))
            .unwrap();
        let token = descriptor["token"].as_str().unwrap();
        assert!(pair.peers[0].read(token, 0, 4).is_err());
        let send = json!({"op":"send","token":token,"session":pair.session,"attempt":"modifiedfile",
            "meta":{"id":"changed00001","name":"changed.bin","size":4,"mime":"text/plain"}});
        assert!(pair.peers[0]
            .command(serde_json::from_value(send).unwrap())
            .unwrap_err()
            .contains("变化"));
        pair.command(0, json!({"op":"release","token":token}));
        pair.start("emptyfile123", &[]);
        pair.finish(&[], false);
        pair.exchange_identical(&bytes[..(2 * 1024 * 1024 + 7)]);
        if engine == "quic" {
            pair.preparation_controls(&bytes);
        }
        pair.start("pausetest123", &bytes);
        if engine != "quic" {
            pair.command(0, json!({"op":"pause","id":"pausetest123","paused":true}));
        }
        pair.finish_with_pause(&bytes, false, Some("pausetest123"));
        pair.start("largefile123", &bytes);
        loop {
            let (side, event) = pair.next();
            match event["kind"].as_str().unwrap() {
                "progress" if side == 1 && event["bytes"].as_u64().unwrap() > 0 => break,
                "progress" | "incoming" => {}
                _ => panic!("expected progress: {event}"),
            }
        }
        pair.close();
        pair.connect(engine);
        pair.start("largefile123", &bytes);
        pair.finish(&bytes, true);
        // 同一个房间、文件 ID 和大小仍可能指向不同内容。旧前缀必须被丢弃。
        pair.start("replacement1", &bytes);
        loop {
            let (side, event) = pair.next();
            match event["kind"].as_str().unwrap() {
                "progress" if side == 1 && event["bytes"].as_u64().unwrap() > 0 => break,
                "progress" | "incoming" => {}
                _ => panic!("expected partial file: {event}"),
            }
        }
        pair.close();
        pair.connect(engine);
        let replacement = vec![0x5a; bytes.len()];
        pair.start("replacement1", &replacement);
        // 有序通道对已有前缀做一次确认，QUIC 在 offer 前已经校验清单。
        pair.finish(&replacement, engine != "quic");
        pair.start("abortfile123", &bytes);
        loop {
            let (side, event) = pair.next();
            match event["kind"].as_str().unwrap() {
                "incoming" => {
                    pair.command(1, json!({"op":"cancel","id":"abortfile123","discard":true}))
                }
                "progress" => {}
                "failed" if side == 0 => break,
                "failed" => {}
                _ => panic!("expected cancellation: {event}"),
            }
        }
        pair.close();
    }
    // Re-enter the room with the same process identities. Trust must follow
    // the authenticated public key, even when the name and scope are reused.
    let devices: [Arc<Devices>; 2] = Default::default();
    let mut first = Pair::with_devices(devices.clone());
    first.pair("quic", true, [false; 2]);
    first.close();
    let saved = &devices[0].list()[0];
    assert_eq!(saved.name, "工作电脑");
    let mut again = Pair::with_devices(devices.clone());
    again.pair("quic", false, [true; 2]);
    again.close();
    devices[1].forget(&devices[1].list()[0].fingerprint);
    again.pair("quic", false, [true, false]);
    again.close();
    let mut replaced = Pair::with_devices([devices[0].clone(), Arc::default()]);
    replaced.pair("quic", false, [false; 2]);
    replaced.close();
    devices[0].forget(&saved.fingerprint);
    assert!(devices[0].list().is_empty());
    pair.peers[0].shutdown();
}
