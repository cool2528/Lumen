//! Tailscale is an explicit, local account action. Room signals can neither
//! register a node nor select the helper path, login URL or state directory.
use super::Room;
use futures_util::future::{select, Either};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Mutex,
    time::Duration,
};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_opener::OpenerExt;
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
    sync::oneshot,
};

pub(crate) fn binary() -> Option<PathBuf> {
    // The app and original transports still support macOS 12. The isolated
    // Go 1.27 helper requires macOS 13, so never advertise it on older Macs.
    #[cfg(target_os = "macos")]
    {
        static SUPPORTED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
        if !*SUPPORTED.get_or_init(|| {
            std::process::Command::new("/usr/bin/sw_vers")
                .arg("-productVersion")
                .output()
                .ok()
                .and_then(|v| String::from_utf8(v.stdout).ok())
                .and_then(|v| v.trim().split('.').next()?.parse::<u32>().ok())
                .is_some_and(|major| major >= 13)
        }) {
            return None;
        }
    }
    let exe = std::env::current_exe().ok()?;
    let path = exe.with_file_name(if cfg!(windows) {
        "sendshuttle-mesh.exe"
    } else {
        "sendshuttle-mesh"
    });
    path.is_file().then_some(path)
}

fn directory(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map(|dir| dir.join("sendshuttle-tsnet"))
        .map_err(|_| "无法打开组网设置".into())
}

pub(crate) fn authorized(app: &AppHandle) -> Option<PathBuf> {
    let dir = directory(app).ok()?;
    (dir.join("authorized").is_file() && dir.join("tailscaled.state").is_file()).then_some(dir)
}

#[derive(Default)]
pub(crate) struct Accounts {
    pub(super) active: tokio::sync::Mutex<()>,
    cancel: Mutex<Option<oneshot::Sender<()>>>,
}

fn command(action: &str, dir: &Path) -> Result<Command, String> {
    let mut cmd = Command::new(binary().ok_or("此安装包不包含应用内组网组件")?);
    crate::hide_window_tokio(&mut cmd);
    cmd.arg(action)
        .arg(dir)
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    Ok(cmd)
}

fn allowed(url: &str) -> bool {
    url.starts_with("https://login.tailscale.com/a/")
        && !url.contains(char::is_whitespace)
        && url.len() < 2048
}

async fn sign_in(app: &AppHandle, dir: &Path) -> Result<(), String> {
    // A cancelled browser login must not silently sign in on the next try.
    let pending = tempfile::Builder::new()
        .prefix("login-")
        .tempdir_in(dir)
        .map_err(|_| "无法创建临时授权目录")?;
    // Keep stdin open while waiting. Losing the parent cancels the helper.
    let mut helper = command("login", pending.path())?
        .spawn()
        .map_err(|_| "无法启动 Tailscale 授权")?;
    let _keepalive = helper.stdin.take();
    let mut lines = BufReader::new(helper.stdout.take().unwrap()).lines();
    while let Some(url) = lines
        .next_line()
        .await
        .map_err(|_| "读取 Tailscale 授权信息失败")?
    {
        if !allowed(&url) {
            return Err("授权地址无效，请重试".into());
        }
        app.opener()
            .open_url(url, None::<&str>)
            .map_err(|_| "无法打开系统浏览器，请检查默认浏览器设置")?;
    }
    if !helper.wait().await.is_ok_and(|exit| exit.success()) {
        return Err("未完成 Tailscale 授权，请检查网络后重试".into());
    }
    fs::rename(
        pending.path().join("tailscaled.state"),
        dir.join("tailscaled.state"),
    )
    .map_err(|_| "无法保存本机 Tailscale 凭据")?;
    fs::write(dir.join("authorized"), b"1").map_err(|_| "无法保存 Tailscale 授权".to_owned())
}

async fn sign_out(dir: &Path) -> bool {
    let Ok(mut cmd) = command("logout", dir) else {
        return false;
    };
    let Ok(mut helper) = cmd.spawn() else {
        return false;
    };
    let _keepalive = helper.stdin.take();
    matches!(tokio::time::timeout(Duration::from_secs(8),helper.wait()).await,Ok(Ok(exit)) if exit.success())
}

#[tauri::command]
pub(crate) async fn native_tailnet(
    app: AppHandle,
    room: State<'_, Room>,
    accounts: State<'_, Accounts>,
    action: String,
) -> Result<Value, String> {
    if action == "cancel" {
        if let Some(cancel) = accounts.cancel.lock().unwrap().take() {
            let _ = cancel.send(());
        }
        return Ok(json!({"authorized":authorized(&app).is_some()}));
    }
    let _exclusive = accounts
        .active
        .try_lock()
        .map_err(|_| "正在处理上一次授权操作")?;
    if room.0.lock().unwrap().is_some() {
        return Err("请离开房间后管理 Tailscale 授权".into());
    }
    let dir = directory(&app)?;
    let mut warning = None;
    match action.as_str() {
        "login" => {
            if authorized(&app).is_some() {
                return Ok(json!({"authorized":true}));
            }
            fs::create_dir_all(&dir).map_err(|_| "无法创建 Tailscale 授权目录")?;
            let (tx, rx) = oneshot::channel();
            *accounts.cancel.lock().unwrap() = Some(tx);
            let login = tokio::time::timeout(Duration::from_secs(185), sign_in(&app, &dir));
            let result = match select(Box::pin(login), rx).await {
                Either::Left((r, _)) => r
                    .map_err(|_| "授权已超时，请重试".to_owned())
                    .and_then(|v| v),
                Either::Right(_) => Err("已取消授权".into()),
            };
            accounts.cancel.lock().unwrap().take();
            result?;
        }
        "logout" => {
            if authorized(&app).is_some() {
                fs::remove_file(dir.join("authorized")).map_err(|_| "无法取消本机授权")?;
                if !sign_out(&dir).await {
                    warning =
                        Some("已移除本地授权。未能通知 Tailscale，请在设备管理页移除此设备。");
                }
            }
            let state = dir.join("tailscaled.state");
            if state.is_file() {
                fs::remove_file(state).map_err(|_| "无法清理本机 Tailscale 凭据")?;
            }
        }
        _ => return Err("无效的授权操作".into()),
    }
    Ok(json!({"authorized":authorized(&app).is_some(),"warning":warning}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_the_login_site_can_be_opened() {
        assert!(allowed("https://login.tailscale.com/a/test"));
        assert!(!allowed("https://login.tailscale.com.evil.example/a/test"));
        assert!(!allowed("https://login.tailscale.com/a/test\nfoo"));
        assert!(!allowed("file:///example"));
    }
}
