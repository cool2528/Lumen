// SendShuttle Tauri 桌面端主进程
//
// 职责与原 Electron main.mjs 对齐：
//   · 拉起内置 Node 服务子进程并在其就绪后创建主窗口（注入连接信息给前端）
//   · 连接设置持久化与模式切换（云端/局域网/Tailscale）
//   · 文件接收流式落盘、中转下载、打开已保存文件（白名单）
//   · 诊断日志、设备登录项、全窗口快捷键、托盘
// 已知降级（与 Electron 版的差异）：
//   · 无 setWebRTCUDPPortRange 等价 API：手动转发端口范围不再生效，
//     自动 PCP/NAT-PMP 映射仍按候选实际端口申请和续租
//   · WebView 流量跟随系统代理，原生房间连接和文件下载使用应用设置
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use futures_util::StreamExt;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write as _};
use std::net::{Ipv4Addr, TcpListener, UdpSocket};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
#[cfg(not(target_os = "macos"))]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
use tauri::{
    image::Image, menu::{Menu, MenuItem}, tray::TrayIconBuilder,
    AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_plugin_opener::OpenerExt;
use lumen_file_io::{check_space, cleanup_old_incoming, Digest, Partial};
use tokio::io::{AsyncSeekExt, AsyncWriteExt};

#[cfg(feature = "native-transport")]
mod native_bridge;
mod recovery;
mod room_socket;
mod save;

const DEFAULT_CLOUD_URL: &str = "https://glmd.de5.net";
const AUTO_UDP_MIN: u16 = 48328;
const AUTO_UDP_MAX: u16 = 48583;
const MAPPING_LIFETIME: u32 = 1800;

/* ─────────────────────────── 设置与连接 ─────────────────────────── */

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum MeshMode {
    #[default]
    Auto,
    Easytier,
    Tailscale,
    Akkio,
    Off,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionSettings {
    mode: String,
    cloud_url: String,
    proxy_mode: String,
    proxy_url: String,
    forwarded_ports: String,
    auto_map_ports: bool,
    #[serde(default)]
    auto_save: bool,
    #[serde(default)]
    download_dir: String,
    #[serde(default = "native_default")]
    native_rtc: bool,
    #[serde(default = "native_default")]
    native_quic: bool,
    #[serde(default)]
    native_mesh: MeshMode,
}

fn native_default() -> bool {
    cfg!(feature = "native-transport")
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionSettingsInput {
    mode: String,
    cloud_url: String,
    proxy_mode: String,
    proxy_url: String,
    forwarded_ports: Option<String>,
    auto_map_ports: Option<bool>,
    auto_save: Option<bool>,
    download_dir: Option<String>,
    native_rtc: Option<bool>,
    native_quic: Option<bool>,
    native_mesh: Option<MeshMode>,
}

#[cfg(target_os = "windows")]
fn hide_window_std(cmd: &mut Command) -> &mut Command {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x08000000)
}

#[cfg(not(target_os = "windows"))]
fn hide_window_std(cmd: &mut Command) -> &mut Command {
    cmd
}

#[cfg(target_os = "windows")]
fn hide_window_tokio(cmd: &mut tokio::process::Command) -> &mut tokio::process::Command {
    cmd.creation_flags(0x08000000)
}

#[cfg(not(target_os = "windows"))]
fn hide_window_tokio(cmd: &mut tokio::process::Command) -> &mut tokio::process::Command {
    cmd
}

fn normalize_origin(value: &str) -> Result<String, String> {
    let url = url::Url::parse(value.trim()).map_err(|_| "请输入完整的服务器地址，例如 https://example.com".to_string())?;
    let scheme_ok = matches!(url.scheme(), "http" | "https");
    let path_ok = url.path() == "/" || url.path().is_empty();
    if !scheme_ok || !url.username().is_empty() || url.password().is_some() || !path_ok || url.query().is_some() || url.fragment().is_some() {
        return Err("请输入完整的服务器地址，例如 https://example.com".to_string());
    }
    Ok(url.origin().ascii_serialization())
}

fn normalize_proxy_origin(value: &str) -> Result<String, String> {
    let url = url::Url::parse(value.trim()).map_err(|_| "请输入有效的代理地址，例如 http://127.0.0.1:7890".to_string())?;
    let scheme_ok = matches!(url.scheme(), "http" | "https" | "socks5");
    let path_ok = url.path().is_empty() || url.path() == "/";
    if !scheme_ok || url.host_str().is_none() || !url.username().is_empty() || url.password().is_some() || !path_ok || url.query().is_some() || url.fragment().is_some() {
        return Err("代理地址需使用 HTTP、HTTPS 或 SOCKS5，且不包含账号密码或路径".to_string());
    }
    Ok(url.origin().ascii_serialization())
}

fn parse_forwarded_ports(value: &str) -> Result<(u16, u16), String> {
    let t = value.trim();
    if t.is_empty() {
        return Ok((0, 0));
    }
    let invalid = || "请输入 1024 到 65535 之间的 UDP 端口或连续范围，例如 48200-48215".to_string();
    let parts: Vec<&str> = t.split('-').collect();
    let (min, max) = match parts.len() {
        1 => {
            let p: u16 = parts[0].trim().parse().map_err(|_| invalid())?;
            (p, p)
        }
        2 => (
            parts[0].trim().parse().map_err(|_| invalid())?,
            parts[1].trim().parse().map_err(|_| invalid())?,
        ),
        _ => return Err(invalid()),
    };
    if min < 1024 || max < min {
        return Err(invalid());
    }
    Ok((min, max))
}

fn effective_udp_range(s: &ConnectionSettings) -> (u16, u16) {
    if s.mode == "cloud" && s.auto_map_ports && s.forwarded_ports.trim().is_empty() {
        (AUTO_UDP_MIN, AUTO_UDP_MAX)
    } else if s.mode == "cloud" {
        parse_forwarded_ports(&s.forwarded_ports).unwrap_or((0, 0))
    } else {
        (0, 0)
    }
}

fn lan_address() -> Option<String> {
    for target in ["8.8.8.8:80", "192.168.0.1:80"] {
        if let Ok(socket) = UdpSocket::bind("0.0.0.0:0") {
            if socket.connect(target).is_ok() {
                if let Ok(addr) = socket.local_addr() {
                    let ip = addr.ip().to_string();
                    if ip != "0.0.0.0" {
                        return Some(ip);
                    }
                }
            }
        }
    }
    None
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .ok()
        .and_then(|l| l.local_addr().ok())
        .map(|a| a.port())
        .unwrap_or(8787)
}

fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

fn now_ms() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)
}

/* ─────────────────────────── Tailscale 探测 ─────────────────────────── */

fn tailnet_candidates() -> Vec<String> {
    let mut bins = vec!["tailscale".to_string()];
    #[cfg(target_os = "macos")]
    bins.push("/Applications/Tailscale.app/Contents/MacOS/Tailscale".to_string());
    #[cfg(target_os = "windows")]
    if let Ok(pf) = std::env::var("ProgramFiles") {
        bins.push(format!("{pf}\\Tailscale\\tailscale.exe"));
    }
    bins
}

fn is_tailnet_ipv4(s: &str) -> bool {
    match s.parse::<Ipv4Addr>() {
        Ok(o) => {
            let a = o.octets();
            a[0] == 100 && (64..=127).contains(&a[1])
        }
        Err(_) => false,
    }
}

/** 与原 Electron 版的最终确认方式一致：以 tailscale CLI 的 `ip -4` 输出为准 */
async fn find_tailnet_address() -> Option<String> {
    let bins = tailnet_candidates();
    tokio::task::spawn_blocking(move || {
        for bin in bins {
            let output = hide_window_std(&mut Command::new(&bin))
                .args(["ip", "-4"])
                .env("TERM", "dumb")
                .stdin(Stdio::null())
                .output();
            if let Ok(out) = output {
                if out.status.success() {
                    let text = String::from_utf8_lossy(&out.stdout);
                    let address = text.trim();
                    if is_tailnet_ipv4(address) {
                        return Some(address.to_string());
                    }
                }
            }
        }
        None
    })
    .await
    .ok()
    .flatten()
}

/* ─────────────────────────── 端口映射（PCP / NAT-PMP） ─────────────────────────── */

fn is_public_ipv4(s: &str) -> bool {
    let Ok(ip) = s.parse::<Ipv4Addr>() else { return false };
    let o = ip.octets();
    !(o[0] == 0
        || o[0] == 10
        || (o[0] == 100 && (64..=127).contains(&o[1]))
        || o[0] == 127
        || (o[0] == 169 && o[1] == 254)
        || (o[0] == 172 && (16..=31).contains(&o[1]))
        || (o[0] == 192 && o[1] == 0 && o[2] == 0)
        || (o[0] == 192 && o[1] == 0 && o[2] == 2)
        || (o[0] == 192 && o[1] == 168)
        || (o[0] == 198 && (18..=19).contains(&o[1]))
        || (o[0] == 198 && o[1] == 51 && o[2] == 100)
        || (o[0] == 203 && o[1] == 0 && o[2] == 113)
        || o[0] >= 224)
}

fn find_default_gateway() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let out = Command::new("/sbin/route").args(["-n", "get", "-inet", "default"]).output().ok()?;
        let text = String::from_utf8_lossy(&out.stdout);
        for line in text.lines() {
            let t = line.trim();
            if let Some(rest) = t.strip_prefix("gateway:") {
                return Some(rest.trim().to_string());
            }
        }
        None
    }
    #[cfg(target_os = "linux")]
    {
        let text = std::fs::read_to_string("/proc/net/route").ok()?;
        let mut best: Option<(u32, String)> = None;
        for line in text.lines().skip(1) {
            let f: Vec<&str> = line.split_whitespace().collect();
            if f.len() < 8 || f[1] != "00000000" || f[7] != "00000000" {
                continue;
            }
            let flags = u32::from_str_radix(f[3], 16).unwrap_or(0);
            if flags & 3 != 3 {
                continue;
            }
            let metric: u32 = f[6].parse().unwrap_or(u32::MAX);
            let hex = f[2];
            if hex.len() != 8 {
                continue;
            }
            let bytes: Vec<u8> = (0..4).map(|i| u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).unwrap_or(0)).collect();
            let ip = format!("{}.{}.{}.{}", bytes[3], bytes[2], bytes[1], bytes[0]);
            if best.as_ref().map(|(m, _)| metric < *m).unwrap_or(true) {
                best = Some((metric, ip));
            }
        }
        best.map(|(_, ip)| ip)
    }
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("route.exe");
        hide_window_std(&mut cmd).args(["PRINT", "-4"]);
        let out = cmd.output().ok()?;
        let text = String::from_utf8_lossy(&out.stdout);
        let mut best: Option<(u32, String)> = None;
        for line in text.lines() {
            let f: Vec<&str> = line.split_whitespace().collect();
            // Windows `route PRINT -4` 默认路由行格式: 0.0.0.0 0.0.0.0 <Gateway> <Interface> <Metric>
            if f.len() >= 5 && f[0] == "0.0.0.0" && f[1] == "0.0.0.0" {
                let metric: u32 = f[4].parse().unwrap_or(u32::MAX);
                if best.as_ref().map(|(m, _)| metric < *m).unwrap_or(true) {
                    best = Some((metric, f[2].to_string()));
                }
            }
        }
        best.map(|(_, ip)| ip)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        None
    }
}

#[derive(Clone)]
struct Lease {
    local_address: String,
    method: String,
    address: String,
    port: u16,
    lifetime: u32,
    gateway: String,
}

struct LeaseEntry {
    owners: HashSet<String>,
    lease: Option<Lease>,
    task: Option<tokio::task::JoinHandle<()>>,
}

#[derive(Default)]
struct PortMapper {
    entries: StdMutex<HashMap<u16, LeaseEntry>>,
}

fn write_ipv4_mapped(buf: &mut [u8], offset: usize, addr: &str) {
    buf[offset + 10] = 0xff;
    buf[offset + 11] = 0xff;
    if let Ok(ip) = addr.parse::<Ipv4Addr>() {
        buf[offset + 12..offset + 16].copy_from_slice(&ip.octets());
    }
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct MappingTrace {
    stage: &'static str,
    pcp: Option<&'static str>,
    pcp_code: Option<u8>,
    pmp: Option<&'static str>,
    pmp_code: Option<u16>,
}

async fn udp_exchange(socket: &tokio::net::UdpSocket, request: &[u8], outcome: &mut Option<&'static str>) -> Option<Vec<u8>> {
    let mut buf = vec![0u8; 2048];
    for _ in 0..2 {
        *outcome = Some("send-error");
        socket.send(request).await.ok()?;
        match tokio::time::timeout(Duration::from_millis(450), socket.recv_from(&mut buf)).await {
            Ok(Ok((n, _))) => {
                *outcome = Some("invalid-reply");
                buf.truncate(n);
                return Some(buf);
            }
            Ok(Err(e)) if e.kind() == std::io::ErrorKind::ConnectionRefused => *outcome = Some("refused"),
            Ok(Err(_)) => *outcome = Some("receive-error"),
            Err(_) => *outcome = Some("timeout"),
        }
    }
    None
}

fn pcp_request(local: &str, port: u16, nonce: &[u8], lifetime: u32, prev: Option<&Lease>) -> Vec<u8> {
    let mut req = vec![0u8; 60];
    req[0] = 2;
    req[1] = 1;
    req[4..8].copy_from_slice(&lifetime.to_be_bytes());
    write_ipv4_mapped(&mut req, 8, local);
    req[24..36].copy_from_slice(nonce);
    req[36] = 17;
    req[40..42].copy_from_slice(&port.to_be_bytes());
    req[42..44].copy_from_slice(&prev.map(|p| p.port).unwrap_or(port).to_be_bytes());
    write_ipv4_mapped(&mut req, 44, prev.map(|p| p.address.as_str()).unwrap_or("0.0.0.0"));
    req
}

fn parse_pcp_response(pkt: &[u8], nonce: &[u8], port: u16) -> Option<Option<Lease>> {
    // 外层 None = 继续等待；内层 None = 不支持；Some = 结果
    if pkt.len() < 4 || pkt[1] != 0x81 {
        return None;
    }
    if pkt[0] == 0 && u16::from_be_bytes([pkt[2], pkt[3]]) == 1 {
        return Some(None);
    }
    if pkt[0] != 2 || pkt.len() < 24 {
        return None;
    }
    if pkt[3] != 0 {
        return Some(None);
    }
    if pkt.len() < 60 || &pkt[24..36] != nonce || pkt[36] != 17 || u16::from_be_bytes([pkt[40], pkt[41]]) != port {
        return None;
    }
    let is_v4 = pkt[44..54].iter().all(|b| *b == 0) && u16::from_be_bytes([pkt[54], pkt[55]]) == 0xffff;
    let address = if is_v4 {
        format!("{}.{}.{}.{}", pkt[56], pkt[57], pkt[58], pkt[59])
    } else {
        String::new()
    };
    let lifetime = u32::from_be_bytes([pkt[4], pkt[5], pkt[6], pkt[7]]);
    Some(Some(Lease {
        local_address: String::new(),
        method: "pcp".into(),
        address,
        port: u16::from_be_bytes([pkt[42], pkt[43]]),
        lifetime,
        gateway: String::new(),
    }))
}

fn parse_pmp_address(pkt: &[u8]) -> Option<Option<String>> {
    if pkt.len() < 8 || pkt[0] != 0 || pkt[1] != 0x80 {
        return None;
    }
    if u16::from_be_bytes([pkt[2], pkt[3]]) != 0 {
        return Some(None);
    }
    if pkt.len() >= 12 {
        Some(Some(format!("{}.{}.{}.{}", pkt[8], pkt[9], pkt[10], pkt[11])))
    } else {
        None
    }
}

fn parse_pmp_map(pkt: &[u8], port: u16, address: &str) -> Option<Option<Lease>> {
    if pkt.len() < 8 || pkt[0] != 0 || pkt[1] != 0x81 {
        return None;
    }
    if u16::from_be_bytes([pkt[2], pkt[3]]) != 0 {
        return Some(None);
    }
    if pkt.len() < 16 || u16::from_be_bytes([pkt[8], pkt[9]]) != port {
        return None;
    }
    let lifetime = if pkt.len() >= 16 {
        u32::from_be_bytes([pkt[12], pkt[13], pkt[14], pkt[15]])
    } else {
        MAPPING_LIFETIME
    };
    Some(Some(Lease {
        local_address: String::new(),
        method: "nat-pmp".into(),
        address: address.to_string(),
        port: u16::from_be_bytes([pkt[10], pkt[11]]),
        lifetime,
        gateway: String::new(),
    }))
}

async fn map_exchange(gateway: &str, port: u16, lifetime: u32, prev: Option<&Lease>, trace: &mut MappingTrace) -> Option<Lease> {
    trace.stage = "bind";
    let socket = tokio::net::UdpSocket::bind("0.0.0.0:0").await.ok()?;
    trace.stage = "gateway-connect";
    socket.connect((gateway, 5351)).await.ok()?;
    let local = socket.local_addr().ok()?.ip().to_string();
    if let Some(p) = prev {
        if p.local_address != local {
            return None;
        }
    }
    let mut nonce = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut nonce);
    // PCP 优先
    let req = pcp_request(&local, port, &nonce, lifetime, prev);
    let mut method_lease: Option<Lease> = None;
    trace.stage = "pcp-map";
    if let Some(pkt) = udp_exchange(&socket, &req, &mut trace.pcp).await {
        if let Some(parsed) = parse_pcp_response(&pkt, &nonce, port) {
            trace.pcp_code = Some(pkt[3]);
            trace.pcp = Some(if parsed.is_some() { "ok" } else { "rejected" });
            method_lease = parsed;
        }
    }
    if method_lease.is_none() {
        // NAT-PMP：先取网关公网地址再映射
        trace.stage = "nat-pmp-address";
        let pkt = udp_exchange(&socket, &[0, 0], &mut trace.pmp).await?;
        let addr = parse_pmp_address(&pkt)?;
        trace.pmp_code = Some(u16::from_be_bytes([pkt[2], pkt[3]]));
        trace.pmp = Some(if addr.is_some() { "ok" } else { "rejected" });
        let gw_addr = addr?;
        if !is_public_ipv4(&gw_addr) {
            trace.stage = "non-public-address";
            return None;
        }
        let mut req = vec![0u8; 12];
        req[1] = 1;
        req[4..6].copy_from_slice(&port.to_be_bytes());
        let ext = if lifetime == 0 { 0 } else { prev.map(|p| p.port).unwrap_or(port) };
        req[6..8].copy_from_slice(&ext.to_be_bytes());
        req[8..12].copy_from_slice(&lifetime.to_be_bytes());
        trace.stage = "nat-pmp-map";
        trace.pmp_code = None;
        let pkt = udp_exchange(&socket, &req, &mut trace.pmp).await?;
        method_lease = parse_pmp_map(&pkt, port, &gw_addr)?;
        trace.pmp_code = Some(u16::from_be_bytes([pkt[2], pkt[3]]));
        trace.pmp = Some(if method_lease.is_some() { "ok" } else { "rejected" });
    }
    let mut lease = method_lease?;
    lease.local_address = local;
    lease.gateway = gateway.to_string();
    Some(lease)
}

impl PortMapper {
    async fn acquire(self: &Arc<Self>, owner: &str, port: u16, candidate: Option<&str>, trace: &mut MappingTrace) -> Option<Value> {
        {
            let mut entries = self.entries.lock().unwrap();
            let entry = entries.entry(port).or_insert_with(|| LeaseEntry {
                owners: HashSet::new(),
                lease: None,
                task: None,
            });
            entry.owners.insert(owner.to_string());
            if let Some(lease) = &entry.lease {
                if candidate.map(|c| c != lease.local_address).unwrap_or(false) || !is_public_ipv4(&lease.address) {
                    trace.stage = "cached-lease-mismatch";
                    entry.owners.remove(owner);
                    return None;
                }
                trace.stage = "cached";
                return Some(json!({ "address": lease.address, "port": lease.port, "method": lease.method }));
            }
        }
        let rollback_owner = || {
            let mut entries = self.entries.lock().unwrap();
            if let Some(entry) = entries.get_mut(&port) {
                entry.owners.remove(owner);
                if entry.owners.is_empty() && entry.lease.is_none() {
                    entries.remove(&port);
                }
            }
        };
        trace.stage = "gateway-lookup";
        let Some(gateway) = tokio::task::spawn_blocking(find_default_gateway).await.ok().flatten() else {
            rollback_owner();
            return None;
        };
        if gateway.parse::<Ipv4Addr>().is_err() {
            trace.stage = "invalid-gateway";
            rollback_owner();
            return None;
        }
        let Some(lease) = map_exchange(&gateway, port, MAPPING_LIFETIME, None, trace).await else {
            rollback_owner();
            return None;
        };
        if !is_public_ipv4(&lease.address) || lease.port == 0 {
            trace.stage = if lease.port == 0 { "invalid-port" } else { "non-public-address" };
            rollback_owner();
            return None;
        }
        trace.stage = "mapped";
        let mut entries = self.entries.lock().unwrap();
        let entry = entries.entry(port).or_insert_with(|| LeaseEntry {
            owners: HashSet::new(),
            lease: None,
            task: None,
        });
        entry.owners.insert(owner.to_string());
        let fresh = entry.lease.is_none();
        entry.lease = Some(lease.clone());
        if fresh && entry.task.is_none() {
            let mapper = self.clone();
            entry.task = Some(tokio::spawn(async move {
                renewal_loop(mapper, port).await;
            }));
        }
        Some(json!({ "address": lease.address, "port": lease.port, "method": lease.method }))
    }

    async fn release(&self, owner: &str) {
        let mut to_delete: Vec<(u16, Lease)> = Vec::new();
        {
            let mut entries = self.entries.lock().unwrap();
            for entry in entries.values_mut() {
                entry.owners.remove(owner);
            }
            let empties: Vec<u16> = entries
                .iter()
                .filter(|(_, e)| e.owners.is_empty())
                .map(|(p, _)| *p)
                .collect();
            for p in empties {
                if let Some(mut entry) = entries.remove(&p) {
                    if let Some(task) = entry.task.take() {
                        task.abort();
                    }
                    if let Some(lease) = entry.lease.take() {
                        to_delete.push((p, lease));
                    }
                }
            }
        }
        for (port, lease) in to_delete {
            let _ = map_exchange(&lease.gateway, port, 0, Some(&lease), &mut MappingTrace::default()).await;
        }
    }

    async fn clear(&self) {
        let drained: Vec<(u16, Lease)> = {
            let mut entries = self.entries.lock().unwrap();
            entries
                .drain()
                .filter_map(|(p, mut e)| {
                    if let Some(task) = e.task.take() {
                        task.abort();
                    }
                    e.lease.take().map(|l| (p, l))
                })
                .collect()
        };
        for (port, lease) in drained {
            let _ = map_exchange(&lease.gateway, port, 0, Some(&lease), &mut MappingTrace::default()).await;
        }
    }
}

/// 映射续租：按有效期一半的节奏用同一网关/端口续期，连续失败 3 次放弃并删条目。
async fn renewal_loop(mapper: Arc<PortMapper>, port: u16) {
    let mut failures: u32 = 0;
    loop {
        let snapshot: Option<Lease> = {
            let entries = mapper.entries.lock().unwrap();
            match entries.get(&port) {
                Some(entry) if !entry.owners.is_empty() => entry.lease.clone(),
                _ => None,
            }
        };
        let Some(current) = snapshot else { break };
        let wait_secs = if failures > 0 {
            5
        } else {
            (current.lifetime / 2).max(30) as u64
        };
        tokio::time::sleep(Duration::from_secs(wait_secs)).await;
        // 睡醒后复核仍有 owner 且租约未被替换
        let still = {
            let entries = mapper.entries.lock().unwrap();
            match entries.get(&port) {
                Some(entry) if !entry.owners.is_empty() => entry.lease.clone(),
                _ => None,
            }
        };
        let Some(current) = still else { break };
        match map_exchange(&current.gateway, port, MAPPING_LIFETIME, Some(&current), &mut MappingTrace::default()).await {
            Some(new_lease) if is_public_ipv4(&new_lease.address) && new_lease.port != 0 => {
                failures = 0;
                let mut entries = mapper.entries.lock().unwrap();
                if let Some(entry) = entries.get_mut(&port) {
                    if !entry.owners.is_empty() {
                        entry.lease = Some(new_lease);
                    } else {
                        break;
                    }
                } else {
                    break;
                }
            }
            _ => {
                failures += 1;
                if failures >= 3 {
                    let mut entries = mapper.entries.lock().unwrap();
                    entries.remove(&port);
                    break;
                }
            }
        }
    }
}

/* ─────────────────────────── 共享状态 ─────────────────────────── */

struct ConnState {
    settings: ConnectionSettings,
    visit: Option<RoomEndpoint>,
    port: u16,
    tailnet_host: Option<String>,
    tailnet_available: bool,
}

// 加入他人邀请只覆盖当前房间的端点，不切换本机服务，也不写入 connection.json。
#[derive(Deserialize)]
struct RoomEndpoint {
    origin: String,
    mode: String,
}

impl ConnState {
    fn room_settings(&self) -> ConnectionSettings {
        let mut settings = self.settings.clone();
        if let Some(visit) = &self.visit {
            settings.mode.clone_from(&visit.mode);
            if visit.mode != "cloud" {
                settings.proxy_mode = "direct".into();
            }
        }
        settings
    }

    fn room_origin(&self) -> String {
        if let Some(visit) = &self.visit {
            visit.origin.clone()
        } else if self.settings.mode == "cloud" {
            self.settings.cloud_url.clone()
        } else {
            format!("http://127.0.0.1:{}", self.port)
        }
    }
}

struct Incoming {
    digest: Option<Digest>,
    file: Option<tokio::fs::File>,
    temp: PathBuf,
    size: u64,
    written: u64,
    complete: bool,
    recovered_name: Option<String>,
}

/// NativeP2P 手动配对子进程会话（std 子进程，stdout 由读线程转发为事件）
struct NativeSession {
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    result_path: PathBuf,
}

#[derive(Clone)]
struct Shared {
    conn: Arc<StdMutex<ConnState>>,
    child: Arc<StdMutex<Option<Child>>>,
    saved: Arc<StdMutex<HashSet<PathBuf>>>,
    incoming: Arc<tokio::sync::Mutex<HashMap<String, Incoming>>>,
    mapper: Arc<PortMapper>,
    native: Arc<StdMutex<Option<NativeSession>>>,
    settings_path: PathBuf,
    diagnostics_path: PathBuf,
    theme_path: PathBuf,
    incoming_root: PathBuf,
    incoming_session_dir: PathBuf,
}

fn read_connection(settings_path: &Path) -> ConnectionSettings {
    let mut settings = ConnectionSettings {
        mode: "cloud".into(),
        cloud_url: DEFAULT_CLOUD_URL.into(),
        proxy_mode: "system".into(),
        proxy_url: String::new(),
        forwarded_ports: String::new(),
        auto_map_ports: true,
        auto_save: false,
        download_dir: String::new(),
        native_rtc: native_default(),
        native_quic: native_default(),
        native_mesh: MeshMode::Auto,
    };
    if let Ok(text) = std::fs::read_to_string(settings_path) {
        if let Ok(saved) = serde_json::from_str::<ConnectionSettings>(&text) {
            settings = saved;
        }
    }
    if let Ok(env_url) = std::env::var("SENDSHUTTLE_URL").or_else(|_| std::env::var("LUMEN_URL")) {
        if !env_url.trim().is_empty() {
            if let Ok(origin) = normalize_origin(&env_url) {
                settings.cloud_url = origin;
            }
            settings.mode = "cloud".into();
        }
    }
    if !["cloud", "lan", "tailnet"].contains(&settings.mode.as_str()) {
        settings.mode = "cloud".into();
    }
    settings
}

fn persist_settings(shared: &Shared, settings: &ConnectionSettings) {
    if let Ok(text) = serde_json::to_string(settings) {
        let _ = std::fs::write(&shared.settings_path, text);
    }
}

fn connection_info(app: &AppHandle, shared: &Shared) -> Value {
    #[cfg(feature = "native-transport")]
    let mesh = (native_bridge::mesh::binary().is_some(), native_bridge::mesh::authorized(app).is_some());
    #[cfg(not(feature = "native-transport"))]
    let mesh = (false, false);
    let conn = shared.conn.lock().unwrap();
    let s = &conn.settings;
    let (min, max) = effective_udp_range(s);
    let local_origin = format!("http://127.0.0.1:{}", conn.port);
    let lan_origin = lan_address().filter(|_| conn.port != 0).map(|ip| format!("http://{ip}:{}", conn.port));
    let tailnet_origin = conn.tailnet_host.clone().map(|h| format!("http://{h}:{}", conn.port));
    let default_download_dir = app
        .path()
        .download_dir()
        .ok()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    json!({
        "mode": s.mode,
        "cloudUrl": s.cloud_url,
        "proxyMode": s.proxy_mode,
        "proxyUrl": s.proxy_url,
        "forwardedPorts": s.forwarded_ports,
        "autoMapPorts": s.auto_map_ports,
        "autoSave": s.auto_save,
        "nativeTransport": cfg!(feature = "native-transport"),
        "nativeRtc": cfg!(feature = "native-transport") && s.native_rtc,
        "nativeQuic": cfg!(feature = "native-transport") && s.native_quic,
        "nativeMesh": s.native_mesh,
        "meshAvailable": mesh.0,
        "tailscaleAuthorized": mesh.1,
        "downloadDir": s.download_dir,
        "defaultDownloadDir": default_download_dir,
        "webrtcUdpRange": { "min": min, "max": max },
        "version": env!("CARGO_PKG_VERSION"),
        "localOrigin": local_origin,
        "lanOrigin": lan_origin,
        "tailnetAvailable": conn.tailnet_available,
        "tailnetOrigin": tailnet_origin,
    })
}

// 多个映射任务可同时完成。整条 JSON 和换行一起写，导出也使用同一把锁。
static DIAGNOSTIC_IO: StdMutex<()> = StdMutex::new(());

fn append_diagnostic(path: &Path, event: &str, fields: Value) -> std::io::Result<()> {
    let _guard = DIAGNOSTIC_IO.lock().unwrap();
    let mut line = json!({ "ts": now_ms(), "event": event, "fields": fields }).to_string();
    line.push('\n');
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::OpenOptions::new().create(true).append(true).open(path)?.write_all(line.as_bytes())
}

fn record_diagnostic(shared: &Shared, event: &str, fields: Value) {
    if let Err(e) = append_diagnostic(&shared.diagnostics_path, event, fields) {
        eprintln!("诊断日志写入失败: {e}");
    }
}

fn diagnostic_snapshot(path: &Path) -> Result<String, String> {
    let content = {
        let _guard = DIAGNOSTIC_IO.lock().unwrap();
        std::fs::read_to_string(path).map_err(|e| format!("读取诊断日志失败: {e}"))?
    };
    // 旧版可能把两个并发事件写在同一行。只修复导出副本，保留原日志。
    if !content.contains("}{") {
        return Ok(content);
    }
    let mut output = String::with_capacity(content.len());
    for line in content.lines().filter(|s| !s.trim().is_empty()) {
        if line.contains("}{") {
            let records = serde_json::Deserializer::from_str(line).into_iter::<Value>();
            if let Ok(events) = records.collect::<Result<Vec<_>, _>>() {
                for event in events {
                    output.push_str(&event.to_string());
                    output.push('\n');
                }
                continue;
            }
        }
        output.push_str(line);
        output.push('\n');
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn automatic_transport_respects_saved_choices() {
        let fresh = read_connection(&std::env::temp_dir().join(random_hex(12)));
        let expected = cfg!(feature = "native-transport");
        assert_eq!((fresh.native_rtc, fresh.native_quic), (expected, expected));
        let mut legacy = serde_json::to_value(fresh).unwrap();
        legacy.as_object_mut().unwrap().remove("nativeRtc");
        legacy.as_object_mut().unwrap().remove("nativeQuic");
        let migrated: ConnectionSettings = serde_json::from_value(legacy.clone()).unwrap();
        assert_eq!((migrated.native_rtc, migrated.native_quic), (expected, expected));
        legacy["nativeRtc"] = json!(false);
        legacy["nativeQuic"] = json!(false);
        let saved: ConnectionSettings = serde_json::from_value(legacy).unwrap();
        assert!(!saved.native_rtc && !saved.native_quic);
    }

    #[test]
    fn room_invitation_is_temporary_and_local_only() {
        let mut settings = read_connection(&std::env::temp_dir().join(random_hex(12)));
        settings.mode = "cloud".into();
        settings.proxy_mode = "custom".into();
        let mut conn = ConnState {
            settings,
            port: 8787,
            tailnet_host: None,
            tailnet_available: false,
            visit: None,
        };
        let home = conn.room_origin();
        conn.visit = Some(RoomEndpoint { origin: "http://192.168.0.23:8787".into(), mode: "lan".into() });
        assert_eq!(conn.room_origin(), "http://192.168.0.23:8787");
        assert_eq!(conn.room_settings().proxy_mode, "direct");
        assert_eq!(effective_udp_range(&conn.room_settings()), (0, 0));
        assert_eq!(conn.settings.mode, "cloud");
        conn.visit = None;
        assert_eq!(conn.room_origin(), home);
        assert_eq!(conn.room_settings().proxy_mode, "custom");
        conn.settings.mode = "lan".into();
        assert_eq!(conn.room_origin(), "http://127.0.0.1:8787");
    }

    #[test]
    fn diagnostics_export_one_record_per_line() {
        let path = std::env::temp_dir().join(format!("lumen-log-{}.log", random_hex(8)));
        let old = r#"{"event":"old-a"}{"event":"old-b"}"#;
        std::fs::write(&path, format!("{old}\n\n")).unwrap();
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    for i in 0..25 {
                        append_diagnostic(&path, "rtc.router-map", json!({ "index": i })).unwrap();
                    }
                });
            }
        });
        let raw = std::fs::read_to_string(&path).unwrap();
        let snapshot = diagnostic_snapshot(&path).unwrap();
        std::fs::remove_file(path).unwrap();
        assert!(raw.starts_with(old));
        assert_eq!(raw.lines().skip(2).filter(|s| serde_json::from_str::<Value>(s).is_ok()).count(), 100);
        let events: Vec<Value> = snapshot.lines().map(|s| serde_json::from_str(s).unwrap()).collect();
        assert_eq!(events.len(), 102);
        assert_eq!(events[1]["event"], "old-b");
    }
}

/* ─────────────────────────── 服务子进程 ─────────────────────────── */

fn server_paths(app: &AppHandle) -> (PathBuf, PathBuf) {
    let resource_dir = app.path().resource_dir().unwrap_or_default();
    let bundled_script = resource_dir.join("server/server.mjs");
    let bundled_web = resource_dir.join("web");
    if bundled_script.exists() {
        return (bundled_script, bundled_web);
    }
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    (
        manifest.join("../../server/dist/index.mjs"),
        manifest.join("../../web/dist"),
    )
}

fn node_binary(app: &AppHandle) -> PathBuf {
    let arch = std::env::consts::ARCH;
    let os = std::env::consts::OS;
    let triple = match (arch, os) {
        ("aarch64", "macos") => "aarch64-apple-darwin",
        ("x86_64", "macos") => "x86_64-apple-darwin",
        ("x86_64", "windows") => "x86_64-pc-windows-msvc",
        ("x86_64", "linux") => "x86_64-unknown-linux-gnu",
        ("aarch64", "linux") => "aarch64-unknown-linux-gnu",
        _ => "unknown",
    };
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .unwrap_or_default();
    #[cfg(feature = "native-transport")]
    {
        let bundled = exe_dir.join(format!("lumen-native-node{}", std::env::consts::EXE_SUFFIX));
        if bundled.is_file() {
            return bundled;
        }
    }
    for name in [format!("node-{triple}.exe"), format!("node-{triple}"), format!("node.exe"), "node".to_string()] {
        let candidate = exe_dir.join(&name);
        if candidate.exists() {
            return candidate;
        }
    }
    let _ = app;
    if cfg!(windows) {
        PathBuf::from("node.exe")
    } else {
        PathBuf::from("node")
    }
}

async fn wait_health(shared: &Shared, port: u16) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(2))
        .build()
        .map_err(|e| format!("无法初始化本地服务检查: {e}"))?;
    for _ in 0..60 {
        let status = shared.child.lock().unwrap().as_mut()
            .ok_or("本地服务已停止")?
            .try_wait()
            .map_err(|e| format!("无法检查本地服务进程: {e}"))?;
        if let Some(status) = status {
            return Err(format!("内置 Node 服务在启动时退出（{status}）"));
        }
        if let Ok(resp) = client.get(format!("http://127.0.0.1:{port}/api/health")).send().await {
            if resp.status().is_success() {
                return Ok(());
            }
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    Err("本地服务启动超时".into())
}

async fn kill_child(child: Option<Child>) {
    if let Some(mut child) = child {
        let _ = tokio::task::spawn_blocking(move || {
            let _ = child.kill();
            let _ = child.wait();
        })
        .await;
    }
}

async fn stop_server(shared: &Shared) {
    let child = shared.child.lock().unwrap().take();
    kill_child(child).await;
}

async fn spawn_server(app: &AppHandle, shared: &Shared, tailnet_host: Option<String>) -> Result<String, String> {
    stop_server(shared).await;
    let (port, mode) = {
        let mut conn = shared.conn.lock().unwrap();
        if conn.port == 0 {
            conn.port = free_port();
        }
        (conn.port, conn.settings.mode.clone())
    };
    let (script, web_dist) = server_paths(app);
    let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("relay");
    std::fs::create_dir_all(&data_dir).map_err(|e| e.to_string())?;
    let host = if mode == "lan" { "0.0.0.0" } else { "127.0.0.1" };
    let mut cmd = Command::new(node_binary(app));
    hide_window_std(&mut cmd)
        .arg(&script)
        .env("PORT", port.to_string())
        .env("SENDSHUTTLE_HOST", host)
        .env("SENDSHUTTLE_TAILNET_HOST", tailnet_host.clone().unwrap_or_default())
        .env("SENDSHUTTLE_WEB_DIST", &web_dist)
        .env("SENDSHUTTLE_DATA", &data_dir)
        .stdin(Stdio::null());
    let child = cmd
        .spawn()
        .map_err(|e| format!("无法启动本地服务: {e}"))?;
    let displaced = shared.child.lock().unwrap().replace(child);
    kill_child(displaced).await;
    if let Err(e) = wait_health(shared, port).await {
        stop_server(shared).await;
        return Err(e);
    }
    {
        let mut conn = shared.conn.lock().unwrap();
        conn.tailnet_host = tailnet_host;
    }
    Ok(format!("http://127.0.0.1:{port}"))
}

/* ─────────────────────────── Tauri 命令 ─────────────────────────── */

#[tauri::command]
fn get_connection(app: AppHandle, shared: State<'_, Shared>) -> Value {
    connection_info(&app, &shared)
}

#[tauri::command]
fn set_room_endpoint(shared: State<'_, Shared>, mut endpoint: Option<RoomEndpoint>) -> Result<(), String> {
    if let Some(visit) = &mut endpoint {
        if !matches!(visit.mode.as_str(), "lan" | "tailnet" | "cloud") {
            return Err("无法识别邀请来源".into());
        }
        visit.origin = normalize_origin(&visit.origin)?;
    }
    shared.conn.lock().unwrap().visit = endpoint;
    Ok(())
}

#[tauri::command]
async fn set_connection(app: AppHandle, shared: State<'_, Shared>, settings: ConnectionSettingsInput) -> Result<Value, String> {
    if !["cloud", "lan", "tailnet"].contains(&settings.mode.as_str()) {
        return Err("请选择有效的连接方式".into());
    }
    let (prev_settings, prev_tailnet) = {
        let conn = shared.conn.lock().unwrap();
        (conn.settings.clone(), conn.tailnet_host.clone())
    };
    let prev_mode = prev_settings.mode.clone();
    let mut next = ConnectionSettings {
        mode: settings.mode.clone(),
        cloud_url: settings.cloud_url.clone(),
        proxy_mode: settings.proxy_mode.clone(),
        proxy_url: settings.proxy_url.clone(),
        forwarded_ports: settings.forwarded_ports.clone().unwrap_or_default(),
        auto_map_ports: settings.auto_map_ports.unwrap_or(true),
        auto_save: settings.auto_save.unwrap_or(prev_settings.auto_save),
        native_rtc: settings.native_rtc.unwrap_or(prev_settings.native_rtc),
        native_quic: settings.native_quic.unwrap_or(prev_settings.native_quic),
        native_mesh: settings.native_mesh.unwrap_or(prev_settings.native_mesh),
        download_dir: settings
            .download_dir
            .clone()
            .unwrap_or_else(|| prev_settings.download_dir.clone())
            .trim()
            .to_string(),
    };
    if next.mode == "cloud" {
        next.cloud_url = normalize_origin(&next.cloud_url)?;
        if next.proxy_mode == "custom" {
            next.proxy_url = normalize_proxy_origin(&next.proxy_url)?;
        }
        parse_forwarded_ports(&next.forwarded_ports)?;
    }
    if !["system", "direct", "custom"].contains(&next.proxy_mode.as_str()) {
        next.proxy_mode = "system".into();
    }
    let tailnet_host = if next.mode == "tailnet" {
        let host = find_tailnet_address().await;
        match host {
            Some(h) => Some(h),
            None => return Err("Tailscale 当前未连接，可以选择云端模式直接入房".into()),
        }
    } else {
        None
    };
    {
        let mut conn = shared.conn.lock().unwrap();
        if next.mode == "tailnet" {
            conn.tailnet_available = true;
        }
        conn.settings = next.clone();
    }
    let server_changed = next.mode != prev_mode || tailnet_host != prev_tailnet;
    if server_changed {
        match spawn_server(&app, &shared, tailnet_host.clone()).await {
            Ok(_) => {}
            Err(e) => {
                // 回滚到上一完整设置
                let prev_settings = {
                    let mut conn = shared.conn.lock().unwrap();
                    conn.settings = prev_settings.clone();
                    prev_settings.clone()
                };
                let _ = spawn_server(&app, &shared, prev_tailnet).await;
                persist_settings(&shared, &prev_settings);
                return Err(e);
            }
        }
    }
    let prev_range = effective_udp_range(&prev_settings);
    if server_changed || prev_range != effective_udp_range(&next) {
        shared.mapper.clear().await;
    }
    persist_settings(&shared, &next);
    record_diagnostic(&shared, "connection.updated", json!({ "mode": next.mode, "proxyMode": next.proxy_mode }));
    Ok(connection_info(&app, &shared))
}

#[tauri::command]
async fn check_tailnet(shared: State<'_, Shared>) -> Result<bool, String> {
    let found = find_tailnet_address().await;
    let ok = found.is_some();
    shared.conn.lock().unwrap().tailnet_available = ok;
    Ok(ok)
}

#[tauri::command]
fn diagnostic(shared: State<'_, Shared>, name: String, fields: Value) {
    record_diagnostic(&shared, &name, fields);
}

async fn export_diagnostics_inner(app: &AppHandle, shared: &Shared) -> Result<bool, String> {
    let stamp = chrono_stamp();
    let name = format!("SendShuttle-{}-{}-{}.log", env!("CARGO_PKG_VERSION"), std::env::consts::OS, stamp);
    let dest = app.dialog().file().set_file_name(name).blocking_save_file();
    let Some(dest) = dest.and_then(|p| p.into_path().ok()) else {
        return Ok(false);
    };
    let content = diagnostic_snapshot(&shared.diagnostics_path)?;
    std::fs::write(&dest, content).map_err(|e| format!("导出诊断日志失败: {e}"))?;
    Ok(true)
}

#[tauri::command]
async fn export_diagnostics(app: AppHandle, shared: State<'_, Shared>) -> Result<bool, String> {
    export_diagnostics_inner(&app, &shared).await
}

fn chrono_stamp() -> String {
    // 秒级时间戳字符串（诊断文件名用，无需日期格式化依赖）
    now_ms().to_string()
}

#[tauri::command]
async fn set_theme_pref(app: AppHandle, shared: State<'_, Shared>, theme: String) -> Result<(), String> {
    if theme != "dark" && theme != "light" {
        return Err("无效的主题".into());
    }
    let _ = std::fs::write(&shared.theme_path, json!({ "theme": theme }).to_string());
    if let Some(window) = app.get_webview_window("main") {
        let color = if theme == "light" {
            tauri::window::Color(237, 241, 246, 255)
        } else {
            tauri::window::Color(7, 11, 20, 255)
        };
        let _ = window.set_background_color(Some(color));
    }
    Ok(())
}

#[tauri::command]
fn get_login_item() -> bool {
    make_launcher().map(|l| l.is_enabled().unwrap_or(false)).unwrap_or(false)
}

fn make_launcher() -> Result<auto_launch::AutoLaunch, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    auto_launch::AutoLaunchBuilder::new()
        // 保留已安装版本的登录项键，避免升级后出现重复启动项。
        .set_app_name("Lumen")
        .set_app_path(&exe.to_string_lossy())
        .set_args(&[] as &[&str])
        .build()
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn set_login_item(enabled: bool) -> Result<bool, String> {
    // 开发版的 exe 是 cargo 产物，注册登录项会指向错误路径，与 Electron 版一致地拒绝
    if cfg!(debug_assertions) {
        return Err("开发模式下无法设置开机自启，请在打包版中设置".into());
    }
    let launcher = make_launcher()?;
    if enabled {
        launcher.enable().map_err(|e| e.to_string())?;
    } else {
        launcher.disable().map_err(|e| e.to_string())?;
    }
    Ok(launcher.is_enabled().unwrap_or(false))
}

#[tauri::command]
async fn map_rtc_udp(shared: State<'_, Shared>, owner: String, port: u16, address: Option<String>) -> Result<Option<Value>, String> {
    let started = Instant::now();
    let mut trace = MappingTrace::default();
    let result = shared.mapper.acquire(&owner, port, address.as_deref(), &mut trace).await;
    record_diagnostic(&shared, "rtc.router-map", json!({
        "link": owner, "localPort": port, "durationMs": started.elapsed().as_millis(),
        "ok": result.is_some(), "port": result.as_ref().and_then(|v| v.get("port")),
        "method": result.as_ref().and_then(|v| v.get("method")), "probe": trace,
    }));
    Ok(result)
}

#[tauri::command]
async fn release_rtc_udp(shared: State<'_, Shared>, owner: String) -> Result<(), String> {
    shared.mapper.release(&owner).await;
    Ok(())
}

#[tauri::command]
async fn download(app: AppHandle, shared: State<'_, Shared>, id: String, url: String, name: String, size: i64) -> Result<Value, String> {
    let (expected_origin, proxy_mode, proxy_url) = {
        let conn = shared.conn.lock().unwrap();
        let settings = conn.room_settings();
        (conn.room_origin(), settings.proxy_mode, settings.proxy_url)
    };
    let parsed = url::Url::parse(&url).map_err(|_| "无效的文件下载地址".to_string())?;
    let path_ok = parsed.path().starts_with("/api/file/");
    if parsed.origin().ascii_serialization() != expected_origin || !path_ok || !parsed.username().is_empty()
        || parsed.password().is_some() || parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("无效的文件下载地址".into());
    }
    if size < 0 {
        return Err("无效的文件信息".into());
    }
    let Some(target) = save::choose(&app, &shared, &name, None).await? else {
        return Ok(json!({ "cancelled": true }));
    };
    // 不设总超时：大文件中转下载的 body 流式读取可能持续数分钟。
    // 代理按设置生效（自定义走 reqwest Proxy，直连强制不走代理，系统默认走环境代理）。
    let mut client_builder = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none());
    if proxy_mode == "custom" && !proxy_url.trim().is_empty() {
        if let Ok(proxy) = reqwest::Proxy::all(proxy_url.trim().trim_end_matches('/')) {
            client_builder = client_builder.proxy(proxy);
        }
    } else if proxy_mode == "direct" {
        client_builder = client_builder.no_proxy();
    }
    let client = client_builder.build().map_err(|e| e.to_string())?;
    let resp = client.get(&url).send().await.map_err(|e| format!("下载失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("下载失败（{}）", resp.status().as_u16()));
    }
    let tmp = target.temporary();
    let mut file = tokio::fs::File::create_new(&tmp).await.map_err(|e| e.to_string())?;
    let mut stream = resp.bytes_stream();
    let mut received: u64 = 0;
    let mut last_emit = Instant::now();
    while let Some(chunk) = stream.next().await {
        let chunk = match chunk {
            Ok(c) => c,
            Err(e) => {
                drop(file);
                let _ = std::fs::remove_file(&tmp);
                return Err(format!("下载失败: {e}"));
            }
        };
        if let Err(e) = file.write_all(&chunk).await {
            drop(file);
            let _ = std::fs::remove_file(&tmp);
            return Err(e.to_string());
        }
        received += chunk.len() as u64;
        if last_emit.elapsed() >= Duration::from_millis(100) || (size > 0 && received >= size as u64) {
            let _ = app.emit("lumen:download-progress", json!({ "id": id, "received": received, "total": size }));
            last_emit = Instant::now();
        }
    }
    if let Err(e) = file.flush().await {
        drop(file);
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    drop(file);
    if size > 0 && received != size as u64 {
        let _ = std::fs::remove_file(&tmp);
        return Err("下载数据不完整，请重试".into());
    }
    let dest = target.commit(&tmp).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("保存失败，请检查下载目录和剩余空间。{e}")
    })?;
    shared.saved.lock().unwrap().insert(dest.clone());
    Ok(json!({ "cancelled": false, "path": dest.to_string_lossy() }))
}

#[tauri::command]
async fn receive_start(
    shared: State<'_, Shared>, id: String, size: i64, integrity: Option<bool>,
) -> Result<Value, String> {
    if size < 0 || id.is_empty() || id.len() > 512 {
        return Err("无效的接收文件信息".into());
    }
    let size = size as u64;
    let integrity = integrity.unwrap_or(false);
    let token = random_hex(16);
    let dir = &shared.incoming_session_dir;
    tokio::fs::create_dir_all(dir).await.map_err(|e| e.to_string())?;
    let temp = if integrity {
        dir.join(format!("resume-{}-{size}.part", lumen_file_io::key(&id)))
    } else {
        dir.join(format!("{token}.part"))
    };
    {
        let mut incoming = shared.incoming.lock().await;
        if incoming.values().any(|entry| entry.temp == temp) {
            return Err("正在接收同一文件".into());
        }
        incoming.insert(token.clone(), Incoming {
            file: None, temp: temp.clone(), size, written: 0, complete: false, digest: None,
            recovered_name: None,
        });
    }
    let result = tokio::task::spawn_blocking(move || Partial::open(&temp, size, integrity, || false))
        .await.map_err(|e| e.to_string())
        .and_then(|result| result.map_err(|reason| match reason {
            "disk-full" => "接收磁盘空间不足".to_string(),
            _ => "无法打开接收文件".to_string(),
        }));
    let mut incoming = shared.incoming.lock().await;
    let part = match result {
        Ok(part) => part,
        Err(err) => {
            if let Some(entry) = incoming.remove(&token) {
                if std::fs::metadata(&entry.temp).is_ok_and(|m| m.len() == 0) {
                    let _ = std::fs::remove_file(entry.temp);
                }
            }
            return Err(err);
        }
    };
    let entry = incoming.get_mut(&token).unwrap();
    let prefix = part.digest.as_ref().filter(|_| part.offset > 0).map(Digest::hex);
    entry.written = part.offset;
    entry.file = Some(tokio::fs::File::from_std(part.file));
    entry.digest = part.digest;
    Ok(json!({ "token": token, "offset": part.offset, "integrity": integrity, "prefixSha256": prefix }))
}

#[tauri::command]
async fn receive_restart(shared: State<'_, Shared>, token: String) -> Result<(), String> {
    let mut map = shared.incoming.lock().await;
    let entry = map.get_mut(&token).ok_or("无效的文件令牌")?;
    if entry.complete || entry.digest.is_none() || entry.written == 0 {
        return Err("无效的续传请求".into());
    }
    let file = entry.file.as_mut().ok_or("无法重置临时文件")?;
    file.set_len(0).await.map_err(|e| e.to_string())?;
    file.rewind().await.map_err(|e| e.to_string())?;
    check_space(&shared.incoming_session_dir, entry.size).map_err(|_| "接收磁盘空间不足")?;
    entry.written = 0;
    entry.digest = Some(Digest::new());
    Ok(())
}

#[tauri::command]
async fn receive_write(shared: State<'_, Shared>, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let token = request
        .headers()
        .get("x-lumen-token")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| "无效的文件分块".to_string())?;
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
        return Err("无效的文件分块".into());
    };
    if data.len() > 2 * 1024 * 1024 {
        return Err("无效的文件分块".into());
    }
    let mut map = shared.incoming.lock().await;
    let entry = map.get_mut(token).ok_or_else(|| "无效的文件分块".to_string())?;
    if entry.complete {
        return Err("无效的文件分块".into());
    }
    if entry.written + data.len() as u64 > entry.size {
        return Err("无效的文件分块".into());
    }
    let file = entry.file.as_mut().ok_or_else(|| "无效的文件分块".to_string())?;
    file.write_all(data).await.map_err(|e| format!("接收文件写入失败，请检查磁盘空间。{e}"))?;
    if let Some(digest) = &mut entry.digest {
        digest.update(data);
    }
    entry.written += data.len() as u64;
    Ok(())
}

#[tauri::command]
async fn receive_finish(shared: State<'_, Shared>, token: String, sha256: Option<String>) -> Result<(), String> {
    let mut map = shared.incoming.lock().await;
    let entry = map.get_mut(&token).ok_or_else(|| "无效的文件分块".to_string())?;
    if entry.complete || entry.written != entry.size {
        return Err("接收的文件不完整".into());
    }
    if entry.digest.as_ref().map(Digest::hex) != sha256 {
        return Err("文件完整性校验失败，请重新发送".into());
    }
    let mut file = entry.file.take().ok_or("文件尚未准备就绪")?;
    file.flush().await.map_err(|e| e.to_string())?;
    if file.metadata().await.map_err(|e| e.to_string())?.len() != entry.size {
        return Err("接收的文件不完整".into());
    }
    drop(file);
    let ready = shared.incoming_session_dir.join(format!("ready-{token}"));
    tokio::fs::rename(&entry.temp, &ready).await.map_err(|e| e.to_string())?;
    entry.temp = ready;
    entry.digest = None;
    entry.complete = true;
    Ok(())
}

#[tauri::command]
async fn receive_discard(shared: State<'_, Shared>, token: String, keep_part: Option<bool>) -> Result<(), String> {
    if let Some(entry) = shared.incoming.lock().await.remove(&token) {
        drop(entry.file);
        if entry.complete {
            let _ = std::fs::remove_file(entry.temp.with_extension("receipt"));
        }
        if entry.complete || entry.digest.is_none() || !keep_part.unwrap_or(false) {
            let _ = std::fs::remove_file(&entry.temp);
        }
    }
    Ok(())
}

#[tauri::command]
async fn receive_save(app: AppHandle, shared: State<'_, Shared>, id: String, token: String,
                      name: String, mode: Option<save::Mode>) -> Result<Value, String> {
    let (temp, size) = {
        let map = shared.incoming.lock().await;
        let entry = map.get(&token).ok_or_else(|| "文件尚未接收完成或已失效".to_string())?;
        if !entry.complete {
            return Err("文件尚未接收完成或已失效".into());
        }
        (entry.temp.clone(), entry.size)
    };
    let Some(target) = save::choose(&app, &shared, &name, mode).await? else {
        return Ok(json!({ "cancelled": true }));
    };
    let dest = match target.commit(&temp) {
        Ok(path) => path,
        Err(_) => {
            // 跨盘先在目标目录写完临时文件。失败时保留接收令牌供重试。
            check_space(target.directory(), size).map_err(|_| "保存目录磁盘空间不足")?;
            let pending = target.temporary();
            let copy = async {
                let mut source = tokio::fs::File::open(&temp).await?;
                let mut file = tokio::fs::File::create_new(&pending).await?;
                let mut buffer = vec![0; 1024 * 1024];
                let mut received = 0u64;
                let mut last_emit = Instant::now();
                loop {
                    let count = tokio::io::AsyncReadExt::read(&mut source, &mut buffer).await?;
                    if count == 0 { break; }
                    file.write_all(&buffer[..count]).await?;
                    received += count as u64;
                    if last_emit.elapsed() >= Duration::from_millis(150) {
                        let _ = app.emit("lumen:download-progress", json!({ "id": id, "received": received, "total": size }));
                        last_emit = Instant::now();
                    }
                }
                if received != size {
                    return Err(std::io::ErrorKind::UnexpectedEof.into());
                }
                file.flush().await?;
                drop(file);
                target.commit(&pending)
            }.await;
            let path = match copy {
                Ok(path) => path,
                Err(error) => {
                    let _ = tokio::fs::remove_file(pending).await;
                    return Err(format!("保存失败，请检查磁盘空间和目录权限。{error}"));
                }
            };
            let _ = tokio::fs::remove_file(&temp).await;
            path
        }
    };
    shared.incoming.lock().await.remove(&token);
    let _ = std::fs::remove_file(temp.with_extension("receipt"));
    shared.saved.lock().unwrap().insert(dest.clone());
    Ok(json!({ "cancelled": false, "path": dest.to_string_lossy() }))
}

#[tauri::command]
async fn pick_download_dir(app: AppHandle) -> Result<Option<String>, String> {
    let app_for_dialog = app.clone();
    let picked = tokio::task::spawn_blocking(move || app_for_dialog.dialog().file().blocking_pick_folder())
        .await
        .map_err(|e| e.to_string())?;
    Ok(picked.and_then(|p| p.into_path().ok()).map(|p| p.to_string_lossy().to_string()))
}

#[tauri::command]
fn open_saved(app: AppHandle, shared: State<'_, Shared>, path: String, kind: String) -> Result<bool, String> {
    let target = PathBuf::from(&path);
    if !shared.saved.lock().unwrap().contains(&target) {
        return Err("只能打开本次会话中通过 SendShuttle 保存的文件".into());
    }
    if kind == "folder" {
        app.opener().reveal_item_in_dir(&target).map_err(|e| e.to_string())?;
    } else {
        app.opener().open_path(target.to_string_lossy().to_string(), None::<&str>).map_err(|e| e.to_string())?;
    }
    Ok(true)
}

/* ─────────────────────────── NativeP2P 桥 ─────────────────────────── */

fn native_triple() -> &'static str {
    match (std::env::consts::ARCH, std::env::consts::OS) {
        ("aarch64", "macos") => "aarch64-apple-darwin",
        ("x86_64", "macos") => "x86_64-apple-darwin",
        ("x86_64", "windows") => "x86_64-pc-windows-msvc",
        ("x86_64", "linux") => "x86_64-unknown-linux-gnu",
        ("aarch64", "linux") => "aarch64-unknown-linux-gnu",
        _ => "unknown",
    }
}

fn resolve_native_peer() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("SENDSHUTTLE_NATIVE_P2P_BIN").or_else(|_| std::env::var("LUMEN_NATIVE_P2P_BIN")) {
        let pb = PathBuf::from(&p);
        if pb.exists() {
            return Some(pb);
        }
    }
    let exe_dir = std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.to_path_buf()));
    let triple = native_triple();
    if let Some(dir) = exe_dir {
        #[cfg(feature = "native-transport")]
        {
            let bundled = dir.join(format!("lumen-native-peer{}", std::env::consts::EXE_SUFFIX));
            if bundled.is_file() {
                return Some(bundled);
            }
        }
        for name in [format!("p2p-peer-{triple}.exe"), format!("p2p-peer-{triple}"), "p2p-peer.exe".to_string(), "p2p-peer".to_string()] {
            let candidate = dir.join(&name);
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }
    // 开发环境回退 PATH
    let bin_name = if cfg!(windows) { "p2p_peer.exe" } else { "p2p_peer" };
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join(bin_name);
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }
    None
}

fn stop_native_session(shared: &Shared) {
    let session = shared.native.lock().unwrap().take();
    if let Some(mut session) = session {
        drop(session.stdin.take());
        if let Some(mut child) = session.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = std::fs::remove_file(&session.result_path);
    }
}

#[tauri::command]
async fn native_p2p_status() -> Value {
    let Some(bin) = resolve_native_peer() else {
        return json!({ "available": false });
    };
    let version = tokio::task::spawn_blocking({
        let bin = bin.clone();
        move || {
            let mut cmd = Command::new(&bin);
            hide_window_std(&mut cmd).arg("--version");
            cmd.output()
                .ok()
                .map(|o| {
                    let text = String::from_utf8_lossy(&o.stdout).to_string();
                    let text = if text.trim().is_empty() {
                        String::from_utf8_lossy(&o.stderr).to_string()
                    } else {
                        text
                    };
                    text.lines().next().unwrap_or("").trim().to_string()
                })
        }
    })
    .await
    .ok()
    .flatten();
    json!({ "available": true, "path": bin.to_string_lossy(), "version": version })
}

#[tauri::command]
async fn native_p2p_stun_test(stun_server: Option<String>) -> Result<Value, String> {
    let bin = resolve_native_peer().ok_or_else(|| "未找到 NativeP2P 组件（请确认已随应用打包，或设置 SENDSHUTTLE_NATIVE_P2P_BIN）".to_string())?;
    let result_path = std::env::temp_dir().join(format!("lumen-native-stun-{}.json", random_hex(6)));
    let result_arg = result_path.to_string_lossy().to_string();
    let stun = match stun_server.filter(|s| !s.trim().is_empty()) {
        Some(s) => validate_server_addr(&s)?,
        None => "stun.cloudflare.com:3478".to_string(),
    };
    let mut cmd = tokio::process::Command::new(&bin);
    hide_window_tokio(&mut cmd)
        .kill_on_drop(true)
        .args(["--stun-test", "--stun", &stun, "--timeout", "10", "--result", &result_arg]);
    let output = tokio::time::timeout(Duration::from_secs(25), cmd.output()).await;
    let output = match output {
        Ok(Ok(o)) => o,
        Ok(Err(e)) => {
            let _ = std::fs::remove_file(&result_path);
            return Err(format!("NativeP2P 组件启动失败: {e}"));
        }
        Err(_) => {
            let _ = std::fs::remove_file(&result_path);
            return Err("NativeP2P STUN 自检超时".to_string());
        }
    };
    let text = std::fs::read_to_string(&result_path);
    let _ = std::fs::remove_file(&result_path);
    let text = match text {
        Ok(t) => t,
        Err(_) => {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(if stderr.is_empty() {
                "NativeP2P 未返回自检结果".to_string()
            } else {
                format!("NativeP2P 自检失败: {stderr}")
            });
        }
    };
    serde_json::from_str::<Value>(&text).map_err(|_| "NativeP2P 自检结果解析失败".to_string())
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ManualConfigInput {
    preset: String,
    stun_servers: Vec<String>,
    turn_servers: Vec<String>,
    turn_username: String,
    turn_password: String,
    relay_only: bool,
    mode: String,
    linear_budget: Option<u32>,
    random_budget: Option<u32>,
    bind: String,
    pairing_timeout: u32,
    gather_timeout: u32,
    timeout: u32,
    rounds: u32,
}

fn validate_server_addr(s: &str) -> Result<String, String> {
    let t = s.trim();
    if t.starts_with('-') || t.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(format!("服务器地址格式不正确（应为 host:port）: {s}"));
    }
    let (host, port) = t.rsplit_once(':').ok_or_else(|| format!("服务器地址格式不正确（应为 host:port）: {s}"))?;
    if host.is_empty() || port.parse::<u16>().map(|p| p == 0).unwrap_or(true) {
        return Err(format!("服务器地址格式不正确（应为 host:port）: {s}"));
    }
    Ok(t.to_string())
}

#[tauri::command]
async fn native_p2p_manual_start(app: AppHandle, shared: State<'_, Shared>, role: String, config: ManualConfigInput) -> Result<Value, String> {
    if role != "offer" && role != "answer" {
        return Err("无效的配对角色".into());
    }
    let bin = resolve_native_peer().ok_or_else(|| "未找到 NativeP2P 组件（请确认已随应用打包，或设置 SENDSHUTTLE_NATIVE_P2P_BIN）".to_string())?;
    stop_native_session(&shared);
    let result_path = std::env::temp_dir().join(format!("lumen-native-manual-{}-{}.json", role, random_hex(6)));

    let mut args: Vec<String> = vec!["--manual".into(), "--role".into(), role.clone()];
    // p2p_peer 手动模式拒绝 --preset（信令模式专用），manual-noserver 预置在手动模式下
    // 等价于单 Cloudflare STUN + lite + 无 TURN/中继/预测，这里直接展开为等价参数。
    let use_preset = config.preset == "manual-noserver";
    if use_preset {
        args.push("--stun".into());
        args.push("stun.cloudflare.com:3478".into());
    } else {
        if config.stun_servers.len() > 8 {
            return Err("STUN 服务器最多填写 8 个".into());
        }
        for s in &config.stun_servers {
            args.push("--stun".into());
            args.push(validate_server_addr(s)?);
        }
        for s in &config.turn_servers {
            args.push("--turn".into());
            args.push(validate_server_addr(s)?);
        }
        if !config.turn_servers.is_empty() && (config.turn_username.trim().is_empty() || config.turn_password.is_empty()) {
            return Err("已填写 TURN 服务器时必须同时填写 TURN 用户名和密码".into());
        }
        if config.relay_only && config.turn_servers.is_empty() {
            return Err("强制中继（relay-only）必须至少填写一个 TURN 服务器".into());
        }
        if config.relay_only {
            args.push("--relay-only".into());
        }
        if config.mode == "full" {
            args.push("--mode".into());
            args.push("full".into());
            if let Some(n) = config.linear_budget {
                if !(1..=50).contains(&n) { return Err("线性预测预算应在 1..50".into()); }
                args.push("--linear-budget".into());
                args.push(n.to_string());
            }
            if let Some(n) = config.random_budget {
                if !(1..=100).contains(&n) { return Err("随机预测预算应在 1..100".into()); }
                args.push("--random-budget".into());
                args.push(n.to_string());
            }
        }
    }
    if !config.bind.trim().is_empty() {
        let bind = config.bind.trim();
        if bind.starts_with('-') || bind.chars().any(|c| c.is_control() || c.is_whitespace()) {
            return Err("本地绑定地址格式不正确".into());
        }
        args.push("--bind".into());
        args.push(bind.to_string());
    }
    let pairing = if config.pairing_timeout == 0 { 600 } else { config.pairing_timeout };
    let gather = if config.gather_timeout == 0 { 30 } else { config.gather_timeout };
    let timeout = if config.timeout == 0 { 60 } else { config.timeout };
    if !(15..=1800).contains(&pairing) { return Err("配对等待时间应在 15..1800 秒".into()); }
    if !(1..=60).contains(&gather) { return Err("收集候选时间应在 1..60 秒".into()); }
    if !(3..=300).contains(&timeout) { return Err("连接/数据窗口应在 3..300 秒".into()); }
    args.push("--pairing-timeout".into());
    args.push(pairing.to_string());
    args.push("--gather-timeout".into());
    args.push(gather.to_string());
    args.push("--timeout".into());
    args.push(timeout.to_string());
    if role == "offer" {
        let rounds = if config.rounds == 0 { 5 } else { config.rounds };
        if !(1..=1000).contains(&rounds) { return Err("回显轮数应在 1..1000".into()); }
        args.push("--rounds".into());
        args.push(rounds.to_string());
    }
    args.push("--result".into());
    args.push(result_path.to_string_lossy().to_string());

    let mut command = Command::new(&bin);
    hide_window_std(&mut command)
        .args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if !config.turn_username.trim().is_empty() {
        command.env("P2P_TURN_USER", config.turn_username.trim());
    }
    if !config.turn_password.is_empty() {
        command.env("P2P_TURN_PASS", &config.turn_password);
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("NativeP2P 组件启动失败: {e}"))?;
    let stdin = child.stdin.take();
    let stdout = child.stdout.take().ok_or_else(|| "无法读取子进程输出".to_string())?;
    let displaced = {
        let mut guard = shared.native.lock().unwrap();
        guard.replace(NativeSession {
            child: Some(child),
            stdin,
            result_path: result_path.clone(),
        })
    };
    if let Some(mut old) = displaced {
        drop(old.stdin.take());
        if let Some(mut old_child) = old.child.take() {
            let _ = old_child.kill();
            let _ = old_child.wait();
        }
        let _ = std::fs::remove_file(&old.result_path);
    }
    let app_handle = app.clone();
    let shared_clone = shared.inner().clone();
    let role_thread = role.clone();
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        let mut block: Vec<String> = Vec::new();
        let mut in_block = false;
        for line in reader.lines() {
            let Ok(line) = line else { break };
            let text = line.trim_end().to_string();
            if text.starts_with("-----BEGIN NATIVEP2P ") {
                in_block = true;
                block.clear();
            }
            if in_block {
                block.push(text.clone());
                if text.starts_with("-----END NATIVEP2P ") {
                    let _ = app_handle.emit("native://event", json!({ "type": "code", "role": role_thread, "code": block.join("\n") }));
                    in_block = false;
                    continue;
                }
                continue;
            }
            let _ = app_handle.emit("native://event", json!({ "type": "line", "role": role_thread, "text": text }));
        }
        // 子进程退出：读取并清理结果文件、通知前端、清会话
        let result: Option<Value> = std::fs::read_to_string(&result_path)
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok());
        let _ = std::fs::remove_file(&result_path);
        {
            let mut guard = shared_clone.native.lock().unwrap();
            let is_ours = matches!(&*guard, Some(s) if s.result_path == result_path);
            if is_ours {
                if let Some(mut session) = guard.take() {
                    if let Some(mut child) = session.child.take() {
                        let _ = child.wait();
                    }
                }
            }
        }
        let _ = app_handle.emit("native://event", json!({ "type": "done", "role": role_thread, "result": result }));
    });
    Ok(json!({ "started": true, "role": role }))
}

#[tauri::command]
async fn native_p2p_manual_submit(shared: State<'_, Shared>, code: String) -> Result<(), String> {
    let (mut stdin, session_key) = {
        let mut guard = shared.native.lock().unwrap();
        let session = guard.as_mut().ok_or_else(|| "当前没有进行中的配对会话".to_string())?;
        let key = session.result_path.clone();
        let stdin = session.stdin.take().ok_or_else(|| "配对会话通道已关闭".to_string())?;
        (stdin, key)
    };
    let payload = if code.ends_with('\n') { code } else { format!("{code}\n") };
    let write_result = stdin.write_all(payload.as_bytes()).and_then(|_| stdin.flush());
    // 写回会话（仅当仍是同一会话时写回，否则丢弃）
    {
        let mut guard = shared.native.lock().unwrap();
        if let Some(session) = guard.as_mut() {
            if session.result_path == session_key {
                session.stdin = Some(stdin);
            }
        }
    }
    write_result.map_err(|e| format!("写入配对码失败: {e}"))?;
    Ok(())
}

#[tauri::command]
async fn native_p2p_manual_cancel(shared: State<'_, Shared>) -> Result<(), String> {
    let shared_clone = shared.inner().clone();
    tokio::task::spawn_blocking(move || stop_native_session(&shared_clone)).await.ok();
    Ok(())
}

/* ─────────────────────────── 窗口初始化 ─────────────────────────── */

fn platform_slug() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "windows",
        _ => "linux",
    }
}

async fn init_and_show(app: &AppHandle) -> Result<(), String> {
    let shared = app.state::<Shared>().inner().clone();
    let mut restored = HashMap::new();
    let active = &shared.incoming_session_dir;
    if cleanup_old_incoming(&shared.incoming_root, active, |old| recovery::restore(old, active, &mut restored)).is_err() {
        record_diagnostic(&shared, "inbox.restore-failed", json!({}));
    }
    shared.incoming.lock().await.extend(restored);

    let uses_tailnet = shared.conn.lock().unwrap().settings.mode == "tailnet";
    let detected_tailnet = if uses_tailnet { find_tailnet_address().await } else { None };
    {
        let mut conn = shared.conn.lock().unwrap();
        conn.tailnet_available = detected_tailnet.is_some();
        if conn.settings.mode == "tailnet" && detected_tailnet.is_none() {
            conn.settings.mode = "cloud".into();
        }
    }
    let (mode, tailnet_host) = {
        let conn = shared.conn.lock().unwrap();
        (conn.settings.mode.clone(), if conn.settings.mode == "tailnet" { detected_tailnet.clone() } else { None })
    };
    let started = spawn_server(app, &shared, tailnet_host).await;
    let local_origin = if started.is_err() && mode == "tailnet" {
        {
            let mut conn = shared.conn.lock().unwrap();
            conn.settings.mode = "cloud".into();
        }
        record_diagnostic(&shared, "socket.tailnet-unavailable", json!({ "reason": "listen-failed" }));
        spawn_server(app, &shared, None).await?
    } else {
        started?
    };

    let info = connection_info(app, &shared);
    let url = local_origin.parse().map_err(|e| format!("本地服务地址无效: {e}"))?;
    let init_script = format!(
        "window.__LUMEN_CONNECTION__ = {}; window.__LUMEN_PLATFORM__ = {};",
        serde_json::to_string(&info).unwrap_or_else(|_| "null".into()),
        serde_json::to_string(platform_slug()).unwrap_or_else(|_| "\"linux\"".into())
    );
    let theme_light = std::fs::read_to_string(&shared.theme_path)
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.get("theme").and_then(|x| x.as_str()).map(|s| s == "light"))
        .unwrap_or(false);
    let bg = if theme_light {
        tauri::window::Color(237, 241, 246, 255)
    } else {
        tauri::window::Color(7, 11, 20, 255)
    };
    WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
        .title("SendShuttle 传梭")
        .inner_size(1180.0, 780.0)
        .min_inner_size(660.0, 520.0)
        .decorations(false)
        .background_color(bg)
        .initialization_script(&init_script)
        .build()
        .map_err(|e| format!("窗口创建失败: {e}"))?;
    record_diagnostic(&shared, "app.start", json!({
        "mode": info["mode"], "platform": std::env::consts::OS, "arch": std::env::consts::ARCH,
        "version": env!("CARGO_PKG_VERSION"), "proxyMode": info["proxyMode"], "autoMapPorts": info["autoMapPorts"],
    }));
    Ok(())
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn toggle_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let visible = window.is_visible().unwrap_or(false);
        let focused = window.is_focused().unwrap_or(false);
        if visible && focused {
            let _ = window.hide();
        } else {
            show_main_window(app);
        }
    }
}

fn main() {
    let session_dir_name = format!("{}-{}", std::process::id(), random_hex(8));

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| show_main_window(app)))
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            get_connection,
            set_connection,
            set_room_endpoint,
            room_socket::open_room_socket,
            check_tailnet,
            diagnostic,
            export_diagnostics,
            set_theme_pref,
            get_login_item,
            set_login_item,
            map_rtc_udp,
            release_rtc_udp,
            download,
            receive_start,
            receive_restart,
            receive_write,
            receive_finish,
            recovery::receive_ready,
            recovery::receive_recovered,
            receive_discard,
            receive_save,
            pick_download_dir,
            open_saved,
            native_p2p_status,
            native_p2p_stun_test,
            native_p2p_manual_start,
            native_p2p_manual_submit,
            native_p2p_manual_cancel,
            #[cfg(feature = "native-transport")]
            native_bridge::native_room,
            #[cfg(feature = "native-transport")]
            native_bridge::mesh::native_tailnet,
            #[cfg(feature = "native-transport")]
            native_bridge::native_devices,
            #[cfg(feature = "native-transport")]
            native_bridge::native_transport,
            #[cfg(feature = "native-transport")]
            native_bridge::native_pick,
            #[cfg(feature = "native-transport")]
            native_bridge::native_read,
            #[cfg(feature = "native-transport")]
            native_bridge::native_stage,
            #[cfg(feature = "native-transport")]
            native_bridge::upload::native_upload,
        ])
        .on_window_event(|window, event| {
            #[cfg(feature = "native-transport")]
            if let WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
                native_bridge::files_dropped(window.app_handle(), paths);
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                if !cfg!(debug_assertions) {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .setup(move |app| {
            let app_data = app.path().app_data_dir()?;
            let incoming_root = app_data.join("incoming");
            let shared = Shared {
                conn: {
                    let settings_path = app_data.join("connection.json");
                    Arc::new(StdMutex::new(ConnState {
                        settings: read_connection(&settings_path),
                        visit: None,
                        port: 0,
                        tailnet_host: None,
                        tailnet_available: false,
                    }))
                },
                child: Arc::new(StdMutex::new(None)),
                saved: Arc::new(StdMutex::new(HashSet::new())),
                incoming: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
                mapper: Arc::new(PortMapper::default()),
                native: Arc::new(StdMutex::new(None)),
                settings_path: app_data.join("connection.json"),
                diagnostics_path: app_data.join("diagnostics").join("lumen.log"),
                theme_path: app_data.join("ui-theme.json"),
                incoming_root: incoming_root.clone(),
                incoming_session_dir: incoming_root.join(&session_dir_name),
            };
            app.manage(shared.clone());
            #[cfg(feature = "native-transport")]
            app.manage(native_bridge::Room::default());
            #[cfg(feature = "native-transport")]
            app.manage(native_bridge::mesh::Accounts::default());
            #[cfg(feature = "native-transport")]
            app.manage(Arc::new(lumen_native_transport::Devices::default()));
            let _ = std::fs::create_dir_all(&app_data);

            // Windows：WebView2 在创建环境时读取该环境变量，自定义/直连代理在浏览器层生效（需重启应用切换）
            #[cfg(windows)]
            {
                let (pm, pu) = {
                    let conn = shared.conn.lock().unwrap();
                    (conn.settings.proxy_mode.clone(), conn.settings.proxy_url.clone())
                };
                let arg = if pm == "custom" && !pu.trim().is_empty() {
                    Some(format!("--proxy-server={}", pu.trim().trim_end_matches('/')))
                } else if pm == "direct" {
                    Some("--proxy-server=direct://".to_string())
                } else {
                    None
                };
                if let Some(a) = arg {
                    std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", a);
                }
            }

            // 托盘菜单
            let handle = app.handle().clone();
            let open_item = MenuItem::with_id(app, "open", "打开 SendShuttle", true, None::<&str>)?;
            let export_item = MenuItem::with_id(app, "export-diagnostics", "导出连接诊断日志…", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let tray_menu = Menu::new(app)?;
            tray_menu.append(&open_item)?;
            tray_menu.append(&export_item)?;
            tray_menu.append(&quit_item)?;
            let tray = TrayIconBuilder::new()
                .menu(&tray_menu)
                .tooltip("SendShuttle 传梭")
                .on_menu_event(move |app, event| match event.id().as_ref() {
                    "open" => show_main_window(app),
                    "export-diagnostics" => {
                        let app_clone = app.clone();
                        tauri::async_runtime::spawn(async move {
                            let shared = app_clone.state::<Shared>().inner().clone();
                            if let Err(e) = export_diagnostics_inner(&app_clone, &shared).await {
                                app_clone.dialog().message(e).title("导出诊断日志失败")
                                    .kind(tauri_plugin_dialog::MessageDialogKind::Error).show(|_| {});
                            }
                        });
                    }
                    "quit" => {
                        let handle = app.clone();
                        tauri::async_runtime::spawn(async move {
                            let count = handle.state::<Shared>().incoming.lock().await.values()
                                .filter(|file| file.complete).count();
                            if count == 0 {
                                handle.exit(0);
                                return;
                            }
                            show_main_window(&handle);
                            let exit = handle.clone();
                            handle.dialog().message(format!("还有 {count} 个文件未保存。退出后将清除这些临时文件。"))
                                .title("退出 SendShuttle？")
                                .buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancelCustom(
                                    "仍然退出".into(), "返回保存".into()))
                                .show(move |confirmed| { if confirmed { exit.exit(0); } });
                        });
                    }
                    _ => {}
                });
            // macOS 点击图标只弹出菜单，避免选中「打开」后又切换窗口可见性。
            #[cfg(target_os = "macos")]
            let tray = tray.icon_templated(Image::from_bytes(include_bytes!("../icons/tray-template.png"))?);
            #[cfg(not(target_os = "macos"))]
            let tray = tray
                .icon(Image::from_bytes(include_bytes!("../icons/icon.png"))?)
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                        toggle_main_window(tray.app_handle());
                    }
                });
            tray.build(app)?;

            // 全局快捷键：显示/隐藏主窗口
            let shortcut_handle = handle.clone();
            if let Err(e) = shortcut_handle.global_shortcut().on_shortcut("CommandOrCtrl+Shift+L", move |app, _shortcut, event| {
                if event.state() == ShortcutState::Pressed {
                    toggle_main_window(app);
                }
            }) {
                eprintln!("全局快捷键注册失败: {e}");
            }

            let init_handle = handle.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(e) = init_and_show(&init_handle).await {
                    eprintln!("SendShuttle 启动失败: {e}");
                    init_handle.dialog().message(e)
                        .title("SendShuttle 启动失败")
                        .kind(tauri_plugin_dialog::MessageDialogKind::Error)
                        .show(move |_| init_handle.exit(1));
                }
            });
            Ok(())
        });

    builder
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|app_handle, event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                show_main_window(app_handle);
            }
            if let tauri::RunEvent::ExitRequested { .. } = event {
                if let Some(shared) = app_handle.try_state::<Shared>() {
                    stop_native_session(&shared);
                    #[cfg(feature = "native-transport")]
                    app_handle.state::<native_bridge::Room>().shutdown();
                    if let Some(mut child) = shared.child.lock().unwrap().take() {
                        let _ = child.kill();
                        let _ = child.wait();
                    }
                    let _ = std::fs::remove_dir_all(&shared.incoming_session_dir);
                    let mapper = shared.mapper.clone();
                    tauri::async_runtime::spawn(async move {
                        mapper.clear().await;
                    });
                }
            }
        });
}
