//! Local integration fixture. Only argv selects files. Stdio bridges metadata
//! and signaling so a browser test can drive the same Rust host as Tauri.
use lumen_native_transport::{Action, Config, Host, Transport};
use serde_json::{json, Value};
use std::{
    io::{self, BufRead},
    path::PathBuf,
};

fn main() {
    let mut args = std::env::args_os().skip(1);
    let root = PathBuf::from(args.next().expect("missing temporary directory"));
    let transport = Transport::new(Host {
        config: Config {
            root,
            stun: std::env::var("LUMEN_TEST_STUN")
                .ok()
                .map(|servers| servers.split(',').map(str::to_owned).collect())
                .unwrap_or_default(),
            ports: None,
            // Loopback by default. A test can select a specific LAN interface
            // or use the system's interfaces for Firefox interoperability.
            bind_address: Some(
                std::env::var("LUMEN_TEST_BIND").unwrap_or_else(|_| "127.0.0.1".into()),
            ),
        },
        emit: Box::new(|event| println!("{}", json!({"event":event}))),
        register: Box::new(|_, _, _| {}),
    });
    let transport = match std::env::var_os("SENDSHUTTLE_TEST_MESH") {
        Some(path) => transport.with_mesh(path.into(), None),
        None => transport,
    };
    let files: Vec<_> = args
        .map(|p| transport.source(p.into(), false).unwrap())
        .collect();
    println!("{}", json!({"files":files}));
    for line in io::stdin().lock().lines() {
        let msg: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let result = serde_json::from_value::<Action>(msg["action"].clone())
            .map_err(|_| String::from("invalid action"))
            .and_then(|action| transport.command(action));
        println!("{}", json!({"ack":msg["request"],"error":result.err()}));
    }
    transport.shutdown();
}
