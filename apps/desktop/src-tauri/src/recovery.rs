//! A completed, unsaved download can survive an unexpected exit. Receipts
//! live beside the temporary data and contain no peer or room identifiers.
//! Never recover outgoing staging files or an unverified partial download.
use super::{random_hex, save, Incoming, Shared};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::State;

const MAX_AGE: u64 = 24 * 60 * 60;

#[derive(Serialize, Deserialize)]
struct Receipt {
    name: String,
    size: u64,
    received_at: u64,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn mark(path: &Path, receipt: &Receipt) -> io::Result<()> {
    let temp = path.with_extension("receipt.tmp");
    fs::write(&temp, serde_json::to_vec(receipt)?)?;
    fs::rename(temp, path.with_extension("receipt"))
}

#[tauri::command]
pub(super) async fn receive_ready(
    shared: State<'_, Shared>,
    token: String,
    name: String,
) -> Result<(), String> {
    let files = shared.incoming.lock().await;
    let entry = files
        .get(&token)
        .filter(|e| e.complete)
        .ok_or("文件尚未接收完成")?;
    mark(
        &entry.temp,
        &Receipt {
            name: save::download_name(&name),
            size: entry.size,
            received_at: now(),
        },
    )
    .map_err(|_| "无法记录待保存文件，请在退出前保存到本机".to_owned())
}

#[tauri::command]
pub(super) async fn receive_recovered(shared: State<'_, Shared>) -> Result<Vec<Value>, String> {
    let files = shared.incoming.lock().await;
    Ok(files
        .iter()
        .filter_map(|(token, file)| {
            file.recovered_name
                .as_ref()
                .map(|name| json!({"token":token, "name":name, "size":file.size}))
        })
        .collect())
}

fn hex_id(value: &str, length: usize) -> bool {
    value.len() == length && value.bytes().all(|c| c.is_ascii_hexdigit())
}

pub(super) fn restore(
    old: &Path,
    active: &Path,
    files: &mut HashMap<String, Incoming>,
) -> io::Result<()> {
    // The WebView writes directly to the session directory. Each native
    // transport has its own native-<16 hex> folder one level below it.
    let mut dirs = vec![old.to_path_buf()];
    for entry in fs::read_dir(old)? {
        let entry = entry?;
        if entry.file_type()?.is_dir()
            && entry
                .file_name()
                .to_str()
                .and_then(|n| n.strip_prefix("native-"))
                .is_some_and(|id| hex_id(id, 16))
        {
            dirs.push(entry.path());
        }
    }
    for dir in dirs {
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let path = entry.path();
            let Some(id) = path
                .file_name()
                .and_then(|n| n.to_str())
                .and_then(|n| n.strip_prefix("ready-"))
                .and_then(|n| n.strip_suffix(".receipt"))
            else {
                continue;
            };
            if !hex_id(id, 32) || !entry.file_type()?.is_file() || entry.metadata()?.len() > 2048 {
                continue;
            }
            let Ok(receipt) = serde_json::from_slice::<Receipt>(&fs::read(&path)?) else {
                continue;
            };
            if now().saturating_sub(receipt.received_at) >= MAX_AGE {
                continue;
            }
            // Derive the source from the marker, never from its contents.
            let source = path.with_extension("");
            let info = match fs::symlink_metadata(&source) {
                Ok(info) => info,
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e),
            };
            if !info.is_file() || info.len() != receipt.size {
                continue;
            }
            fs::create_dir_all(active)?;
            let token = random_hex(16);
            let temp = active.join(format!("ready-{token}"));
            mark(&temp, &receipt)?;
            fs::rename(source, &temp)?;
            files.insert(
                token,
                Incoming {
                    temp,
                    digest: None,
                    file: None,
                    complete: true,
                    written: receipt.size,
                    size: receipt.size,
                    recovered_name: Some(save::download_name(&receipt.name)),
                },
            );
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_recent_completed_inbox_files_survive_an_interrupted_session() {
        let root = std::env::temp_dir().join(format!("lumen-recovery-{}", random_hex(12)));
        let old = root.join("old");
        let native = old.join("native-1234567890abcdef");
        let active = root.join("active");
        fs::create_dir_all(&native).unwrap();
        let write = |dir: &Path, data: &[u8]| {
            let file = dir.join(format!("ready-{}", random_hex(16)));
            fs::write(&file, data).unwrap();
            file
        };
        let receipt = Receipt {
            name: "资料.txt".to_owned(),
            size: 4,
            received_at: now(),
        };
        let original = write(&native, b"test");
        mark(&original, &receipt).unwrap();
        mark(&write(&old, b"also"), &receipt).unwrap();
        mark(&write(&old, b"cut"), &receipt).unwrap();
        mark(
            &write(&old, b"late"),
            &Receipt {
                received_at: now() - MAX_AGE,
                ..receipt
            },
        )
        .unwrap();
        let staged = write(&old, b"paste");
        let mut files = HashMap::new();
        restore(&old, &active, &mut files).unwrap();
        assert_eq!(files.len(), 2);
        assert!(staged.is_file() && !original.exists());
        let mut bytes = files
            .values()
            .map(|e| {
                assert_eq!(e.recovered_name.as_deref(), Some("资料.txt"));
                assert!(e.complete && e.temp.parent() == Some(active.as_path()));
                fs::read(&e.temp).unwrap()
            })
            .collect::<Vec<_>>();
        bytes.sort();
        assert_eq!(bytes, [b"also", b"test"]);
        fs::remove_dir_all(root).unwrap();
    }
}
