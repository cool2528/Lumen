//! 云端 WebSocket 在 WebView 中卡住时，以新的原生 HTTP/1.1 连接重试。
//! 只中转当前房间的一个连接。WebView 仍负责 WebSocket 帧、握手校验和背压。
use super::{random_hex, record_diagnostic, ConnectionSettings, Shared};
use futures_util::future;
use reqwest::{header, Client, StatusCode};
use serde_json::json;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, State};
use tokio::{
    io::{self, AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};

type Failure = &'static str;

fn target(origin: &str, room: &str) -> Result<String, Failure> {
    if !origin.starts_with("https://")
        || !(1..=24).contains(&room.len())
        || !room
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
    {
        return Err("endpoint");
    }
    Ok(format!("{origin}/ws?room={room}"))
}

fn client(settings: &ConnectionSettings) -> Result<Client, Failure> {
    let mut builder = Client::builder()
        .http1_only()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(7));
    match settings.proxy_mode.as_str() {
        "custom" => {
            builder = builder.proxy(reqwest::Proxy::all(&settings.proxy_url).map_err(|_| "proxy")?);
        }
        "direct" => builder = builder.no_proxy(),
        _ => {}
    }
    builder.build().map_err(|_| "client")
}

fn key<'a>(bytes: &'a [u8], path: &str, origin: &str) -> Result<&'a [u8], Failure> {
    let mut headers = [httparse::EMPTY_HEADER; 48];
    let mut req = httparse::Request::new(&mut headers);
    if req.parse(bytes).map_err(|_| "headers")? != httparse::Status::Complete(bytes.len())
        || req.method != Some("GET")
        || req.path != Some(path)
    {
        return Err("local-request");
    }
    let unique = |name: &str| {
        let mut values = req
            .headers
            .iter()
            .filter(|h| h.name.eq_ignore_ascii_case(name));
        let value = values.next().ok_or("header")?.value;
        if values.next().is_some() {
            return Err("duplicate");
        }
        Ok(value)
    };
    if unique("origin")? != origin.as_bytes()
        || !unique("upgrade")?.eq_ignore_ascii_case(b"websocket")
        || unique("sec-websocket-version")? != b"13"
    {
        return Err("local-origin");
    }
    let value = unique("sec-websocket-key")?;
    if value.len() != 24 {
        return Err("key");
    }
    Ok(value)
}

fn upstream_error(error: reqwest::Error) -> Failure {
    if error.is_timeout() {
        return "upstream-timeout";
    }
    // 只记录错误类别。系统错误可能含域名、代理地址、完整 URL 和房间号。
    let mut cause = std::error::Error::source(&error);
    while let Some(err) = cause {
        let message = err.to_string().to_ascii_lowercase();
        if message.contains("dns") || message.contains("lookup address") {
            return "dns";
        }
        if message.contains("certificate") || message.contains("tls") {
            return "tls";
        }
        if message.contains("proxy") || message.contains("tunnel") {
            return "proxy";
        }
        cause = err.source();
    }
    if error.is_connect() {
        "connect"
    } else {
        "upgrade"
    }
}

async fn handshake(
    listener: TcpListener,
    path: &str,
    local_origin: &str,
    url: &str,
    client: Client,
) -> Result<(TcpStream, reqwest::Upgraded), Failure> {
    let (mut local, _) = listener.accept().await.map_err(|_| "accept")?;
    drop(listener);
    let mut bytes = [0; 8192];
    let mut end = 0;
    while !bytes[..end].ends_with(b"\r\n\r\n") {
        let n = local.read(&mut bytes[end..]).await.map_err(|_| "read")?;
        if n == 0 {
            return Err("local-header");
        }
        end += n;
    }
    // 只转交握手随机数。Cookie、扩展、自定义头和请求目标都不能由回环请求指定。
    let nonce = key(&bytes[..end], path, local_origin)?;
    let response = client
        .get(url)
        .header(header::ORIGIN, local_origin)
        .header(header::CONNECTION, "Upgrade")
        .header(header::UPGRADE, "websocket")
        .header(header::SEC_WEBSOCKET_VERSION, "13")
        .header(header::SEC_WEBSOCKET_KEY, nonce)
        .send()
        .await
        .map_err(upstream_error)?;
    match response.status() {
        StatusCode::SWITCHING_PROTOCOLS => {}
        StatusCode::TOO_MANY_REQUESTS => return Err("rate-limit"),
        StatusCode::FORBIDDEN => return Err("forbidden"),
        status if status.is_server_error() => return Err("server"),
        _ => return Err("http"),
    }
    let accept = response
        .headers()
        .get(header::SEC_WEBSOCKET_ACCEPT)
        .and_then(|h| h.to_str().ok())
        .ok_or("accept-key")?;
    let reply = format!("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: {accept}\r\n\r\n");
    let remote = response.upgrade().await.map_err(upstream_error)?;
    local
        .write_all(reply.as_bytes())
        .await
        .map_err(|_| "local-closed")?;
    Ok((local, remote))
}

async fn forward(mut local: TcpStream, mut remote: reqwest::Upgraded) -> io::Result<u64> {
    let (mut lr, mut lw) = local.split();
    let (mut rr, mut rw) = io::split(&mut remote);
    // 心跳失败时 WebView 会丢弃旧连接。任意一端断开即释放另一端，不等网络半开超时。
    let outgoing = io::copy(&mut lr, &mut rw);
    let incoming = io::copy(&mut rr, &mut lw);
    tokio::pin!(outgoing, incoming);
    match future::select(outgoing, incoming).await {
        future::Either::Left((result, _)) | future::Either::Right((result, _)) => result,
    }
}

#[tauri::command]
pub(crate) async fn open_room_socket(
    app: AppHandle,
    shared: State<'_, Shared>,
    origin: String,
    room: String,
) -> Result<String, Failure> {
    let (settings, local_origin) = {
        let conn = shared.conn.lock().unwrap();
        let settings = conn.room_settings();
        if settings.mode != "cloud" || origin != conn.room_origin() {
            return Err("endpoint");
        }
        (settings, format!("http://127.0.0.1:{}", conn.port))
    };
    let url = target(&origin, &room)?;
    let client = client(&settings)?;
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|_| "bind")?;
    let addr = listener.local_addr().map_err(|_| "address")?;
    let path = format!("/{}", random_hex(24));
    let endpoint = format!("ws://{addr}{path}");
    tauri::async_runtime::spawn(async move {
        let start = Instant::now();
        let result = timeout(
            Duration::from_secs(10),
            handshake(listener, &path, &local_origin, &url, client),
        )
        .await
        .unwrap_or(Err("handshake-timeout"));
        record_diagnostic(
            &app.state::<Shared>(),
            "socket.native",
            json!({
                "durationMs": start.elapsed().as_millis(), "ok": result.is_ok(),
                "reason": result.as_ref().err(),
            }),
        );
        if let Ok((local, remote)) = result {
            let _ = forward(local, remote).await;
        }
    });
    Ok(endpoint)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ORIGIN: &str = "http://127.0.0.1:8080";
    const KEY: &str = "dGhlIHNhbXBsZSBub25jZQ==";
    const ACCEPT: &str = "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=";

    fn request() -> String {
        format!("GET /nonce HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: {ORIGIN}\r\nCookie: private\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: {KEY}\r\n\r\n")
    }

    #[test]
    fn restrict_room_and_local_handshake() {
        assert!(target("https://example.test", "ABC123").is_ok());
        assert!(target("http://example.test", "ABC123").is_err());
        assert!(target("https://example.test", "ABC&to=other").is_err());
        let packet = request();
        assert_eq!(
            key(packet.as_bytes(), "/nonce", ORIGIN).unwrap(),
            KEY.as_bytes()
        );
        assert!(key(packet.as_bytes(), "/other", ORIGIN).is_err());
        assert!(key(packet.as_bytes(), "/nonce", "http://localhost:8080").is_err());
        let extra = packet.replace("Cookie:", "origin: https://other.test\r\nCookie:");
        assert!(key(extra.as_bytes(), "/nonce", ORIGIN).is_err());
    }

    async fn header(socket: &mut TcpStream) -> String {
        let mut bytes = Vec::new();
        while !bytes.ends_with(b"\r\n\r\n") {
            bytes.push(socket.read_u8().await.unwrap());
        }
        String::from_utf8(bytes).unwrap()
    }

    #[test]
    fn relay_websocket_frames_and_release_both_ends() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async { timeout(Duration::from_secs(5), async {
            let loopback = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = loopback.local_addr().unwrap();
            let service = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}/ws?room=ABC123", service.local_addr().unwrap());
            let proxy = tokio::spawn(async move {
                let client = Client::builder().no_proxy().http1_only().build().unwrap();
                let (local, remote) = handshake(loopback, "/nonce", ORIGIN, &url, client).await.unwrap();
                forward(local, remote).await.unwrap();
            });
            let room = tokio::spawn(async move {
                let (mut socket, _) = service.accept().await.unwrap();
                let req = header(&mut socket).await;
                assert!(req.starts_with("GET /ws?room=ABC123 HTTP/1.1\r\n"));
                assert!(req.contains(KEY));
                assert!(!req.contains("private"));
                let reply = format!("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: {ACCEPT}\r\n\r\n");
                socket.write_all(reply.as_bytes()).await.unwrap();
                socket.write_all(b"\x81\x02ok").await.unwrap();
                let mut frame = [0; 8];
                socket.read_exact(&mut frame).await.unwrap();
                assert_eq!(&frame, b"\x82\x82abcdxy");
                socket.write_all(b"\x82\x02\x00\xff").await.unwrap();
                assert_eq!(socket.read(&mut frame).await.unwrap(), 0);
            });
            let mut browser = TcpStream::connect(address).await.unwrap();
            browser.write_all(request().as_bytes()).await.unwrap();
            assert!(header(&mut browser).await.contains(ACCEPT));
            let mut frame = [0; 4];
            browser.read_exact(&mut frame).await.unwrap();
            assert_eq!(&frame, b"\x81\x02ok");
            browser.write_all(b"\x82\x82abcdxy").await.unwrap();
            browser.read_exact(&mut frame).await.unwrap();
            assert_eq!(&frame, b"\x82\x02\x00\xff");
            drop(browser);
            proxy.await.unwrap();
            room.await.unwrap();
        }).await.unwrap() });
    }
}
