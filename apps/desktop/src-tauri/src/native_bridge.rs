//! 桌面原生文件桥。WebView 只能提交令牌，源路径来自系统选择器、拖放或已有的暂存句柄。
use super::{effective_udp_range, random_hex, Incoming, MeshMode, Shared};
use lumen_native_transport::{Action, Config, Devices, Engine, Host, Transport, TrustedDevice};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;

pub(super) mod mesh;
pub(super) mod upload;

#[derive(Default)]
pub(super) struct Room(Mutex<Option<Arc<Transport>>>);

impl Room {
    fn active(&self) -> Result<Arc<Transport>, String> {
        self.0
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| "原生传输未启用".into())
    }

    pub(super) fn shutdown(&self) {
        if let Some(previous) = self.0.lock().unwrap().take() {
            previous.close_all();
        }
        Transport::shutdown_runtime();
    }
}

#[tauri::command]
pub(super) fn native_devices(
    devices: State<'_, Arc<Devices>>,
    forget: Option<String>,
) -> Vec<TrustedDevice> {
    if let Some(key) = forget {
        devices.forget(&key);
    }
    devices.list()
}

#[tauri::command]
pub(super) async fn native_room(
    app: AppHandle,
    shared: State<'_, Shared>,
    room: State<'_, Room>,
    devices: State<'_, Arc<Devices>>,
    accounts: State<'_, mesh::Accounts>,
    enabled: bool,
) -> Result<(), String> {
    let previous = room.0.lock().unwrap().take();
    if let Some(transport) = previous {
        tokio::task::spawn_blocking(move || transport.close_all())
            .await
            .map_err(|e| e.to_string())?;
    }
    if !enabled {
        return Ok(());
    }
    let settings = shared.conn.lock().unwrap().room_settings();
    if settings.mode == "tailnet" || !(settings.native_rtc || settings.native_quic) {
        return Err("此连接未开启原生传输".into());
    }
    let stun = if settings.mode == "cloud" {
        vec![
            "stun.cloudflare.com:3478".into(),
            "stun.l.google.com:19302".into(),
            "stun1.l.google.com:19302".into(),
        ]
    } else {
        Vec::new()
    };
    let account_lock = accounts.active.try_lock().ok();
    let account = if settings.mode == "cloud" && account_lock.is_some() {
        mesh::authorized(&app)
    } else {
        None
    };
    let incoming = shared.incoming.clone();
    let transport = Transport::with_devices(
        Host {
            config: Config {
                root: shared
                    .incoming_session_dir
                    .join(format!("native-{}", random_hex(8))),
                stun,
                bind_address: None,
                ports: Some(effective_udp_range(&settings)),
            },
            emit: Box::new(move |event| {
                let _ = app.emit_to("main", "lumen:transport", event);
            }),
            register: Box::new(move |token, temp, size| {
                incoming.blocking_lock().insert(
                    token,
                    Incoming {
                        digest: None,
                        file: None,
                        temp,
                        size,
                        written: size,
                        complete: true,
                        recovered_name: None,
                    },
                );
            }),
        },
        devices.inner().clone(),
    );
    let transport = match mesh::binary() {
        Some(path) if settings.native_mesh != MeshMode::Off => transport.with_mesh(path, account),
        _ => transport,
    };
    *room.0.lock().unwrap() = Some(Arc::new(transport));
    Ok(())
}

#[tauri::command]
pub(super) async fn native_transport(
    shared: State<'_, Shared>,
    room: State<'_, Room>,
    action: Action,
) -> Result<(), String> {
    if let Action::Open { engine, .. } = &action {
        let settings = shared.conn.lock().unwrap().room_settings();
        let enabled = match engine {
            Engine::Rtc => settings.native_rtc,
            Engine::Quic => settings.native_quic,
            Engine::Akkio => settings.native_mesh == MeshMode::Akkio && settings.mode == "cloud",
            Engine::Easytier => settings.native_mesh != MeshMode::Off,
            Engine::Tailscale | Engine::Room => settings.native_mesh != MeshMode::Off && settings.mode == "cloud",
        };
        if !enabled || settings.mode == "tailnet" {
            return Err("原生传输已停用".into());
        }
    }
    let transport = room.active()?;
    tokio::task::spawn_blocking(move || transport.command(action))
        .await
        .map_err(|e| e.to_string())?
}

fn files(transport: &Transport, paths: Vec<PathBuf>) -> Result<Vec<Value>, String> {
    let mut selected: Vec<Value> = Vec::new();
    for path in paths {
        match transport.source(path, false) {
            Ok(file) => selected.push(file),
            Err(error) => {
                for file in selected {
                    transport.command(Action::Release {
                        token: file["token"].as_str().unwrap().into(),
                    })?;
                }
                return Err(error);
            }
        }
    }
    Ok(selected)
}

// Match the web drop handler's limits. Never follow directory links into
// files outside the folder the user dropped.
fn collect_drop(path: &Path, depth: usize, paths: &mut Vec<PathBuf>) -> Result<(), String> {
    if paths.len() >= 500 || depth > 12 {
        return Ok(());
    }
    let kind = path
        .symlink_metadata()
        .map_err(|_| "无法读取拖入的文件")?
        .file_type();
    if kind.is_dir() {
        for child in path.read_dir().map_err(|_| "无法打开拖入的文件夹")? {
            if paths.len() >= 500 {
                break;
            }
            collect_drop(
                &child.map_err(|_| "无法读取文件夹内容")?.path(),
                depth + 1,
                paths,
            )?;
        }
    } else if kind.is_file() {
        let name = path
            .file_name()
            .unwrap()
            .to_string_lossy()
            .to_ascii_lowercase();
        if !matches!(name.as_str(), ".ds_store" | "thumbs.db" | "desktop.ini") {
            paths.push(path.to_owned());
        }
    }
    Ok(())
}

#[tauri::command]
pub(super) async fn native_pick(
    app: AppHandle,
    room: State<'_, Room>,
) -> Result<Vec<Value>, String> {
    let transport = room.active()?;
    tokio::task::spawn_blocking(move || {
        let selected = app
            .dialog()
            .file()
            .blocking_pick_files()
            .unwrap_or_default();
        let paths = selected
            .into_iter()
            .map(|p| p.into_path().map_err(|_| "无法访问所选文件"))
            .collect::<Result<_, _>>()?;
        files(&transport, paths)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(super) fn files_dropped(app: &AppHandle, paths: &[PathBuf]) {
    let Ok(transport) = app.state::<Room>().active() else {
        return;
    };
    let app = app.clone();
    let paths = paths.to_vec();
    tauri::async_runtime::spawn_blocking(move || {
        let mut collected = Vec::new();
        let result = paths
            .iter()
            .try_for_each(|path| collect_drop(path, 0, &mut collected))
            .and_then(|()| files(&transport, collected));
        // The previous room can close while a dropped folder is being read.
        if app
            .state::<Room>()
            .active()
            .is_ok_and(|active| Arc::ptr_eq(&active, &transport))
        {
            let payload = match result {
                Ok(dropped) => json!(dropped),
                Err(error) => json!({ "error": error }),
            };
            let _ = app.emit_to("main", "lumen:files", payload);
        }
    });
}

#[tauri::command]
pub(super) async fn native_read(
    room: State<'_, Room>,
    token: String,
    offset: u64,
    length: usize,
) -> Result<tauri::ipc::Response, String> {
    let transport = room.active()?;
    let bytes = tokio::task::spawn_blocking(move || transport.read(&token, offset, length))
        .await
        .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Clipboard and HTML file inputs supply bytes instead of a native path.
/// The caller has already streamed them to a bounded receive_* writer.
#[tauri::command]
pub(super) async fn native_stage(
    shared: State<'_, Shared>,
    room: State<'_, Room>,
    token: String,
) -> Result<Value, String> {
    let transport = room.active()?;
    let mut incoming = shared.incoming.lock().await;
    let entry = incoming
        .get(&token)
        .filter(|entry| entry.complete)
        .ok_or("源文件尚未准备好")?;
    let result = transport.source(entry.temp.clone(), true)?;
    incoming.remove(&token);
    Ok(result)
}
