//! 仅用于无路径的 HTML / 剪贴板文件。WebView 将整个 Blob 流式 POST，
//! 文件令牌始终由 Tauri 命令返回，连接上没有文件读取或路径操作。
use super::{random_hex, Room, Shared};
use serde_json::Value;
use std::{io, sync::Arc, time::Duration};
use tauri::{ipc::Channel, State};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, BufWriter},
    net::{TcpListener, TcpStream},
    time::timeout,
};

const HEADER_LIMIT: usize = 8192;

fn valid_request(bytes: &[u8], path: &str, origin: &str, size: u64) -> bool {
    let mut headers = [httparse::EMPTY_HEADER; 48];
    let mut req = httparse::Request::new(&mut headers);
    if !matches!(req.parse(bytes), Ok(httparse::Status::Complete(_)))
        || req.method != Some("POST")
        || req.path != Some(path)
    {
        return false;
    }
    let mut from = None;
    let mut length = None;
    for header in req.headers.iter() {
        if header.name.eq_ignore_ascii_case("origin") {
            if from.replace(header.value).is_some() {
                return false;
            }
        } else if header.name.eq_ignore_ascii_case("content-length") {
            if length.replace(header.value).is_some() {
                return false;
            }
        } else if header.name.eq_ignore_ascii_case("transfer-encoding") {
            return false;
        }
    }
    from == Some(origin.as_bytes()) && length == Some(size.to_string().as_bytes())
}

async fn read_header(socket: &mut TcpStream, buf: &mut [u8]) -> io::Result<(usize, usize)> {
    let mut end = 0;
    loop {
        let n = socket.read(&mut buf[end..]).await?;
        if n == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        let start = end.saturating_sub(3);
        end += n;
        if let Some(pos) = buf[start..end].windows(4).position(|s| s == b"\r\n\r\n") {
            return Ok((start + pos + 4, end));
        }
    }
}

// 只接受一次连接和一个定长请求。系统禁用回环请求或 WebView 不支持时，
// 在写入前返回 None，调用方仍可使用已有的分块 IPC。
#[tauri::command]
pub(crate) async fn native_upload(
    room: State<'_, Room>,
    shared: State<'_, Shared>,
    size: u64,
    endpoint: Channel<String>,
) -> Result<Option<Value>, String> {
    let transport = room.active()?;
    let origin = format!("http://127.0.0.1:{}", shared.conn.lock().unwrap().port);
    let Ok(listener) = TcpListener::bind(("127.0.0.1", 0)).await else {
        return Ok(None);
    };
    let path = format!("/{}", random_hex(24));
    let addr = listener.local_addr().map_err(|e| e.to_string())?;
    endpoint
        .send(format!("http://{addr}{path}"))
        .map_err(|e| e.to_string())?;
    let Ok(Ok((mut socket, _))) = timeout(Duration::from_secs(5), listener.accept()).await else {
        return Ok(None);
    };
    drop(listener);
    let mut header = [0_u8; HEADER_LIMIT];
    let Ok(Ok((body, end))) = timeout(
        Duration::from_secs(5),
        read_header(&mut socket, &mut header),
    )
    .await
    else {
        return Ok(None);
    };
    if !valid_request(&header[..body], &path, &origin, size) || (end - body) as u64 > size {
        return Ok(None);
    }

    let root = &shared.incoming_session_dir;
    tokio::fs::create_dir_all(root)
        .await
        .map_err(|e| e.to_string())?;
    lumen_file_io::check_space(root, size).map_err(|_| "暂存文件的磁盘空间不足")?;
    let (file, temp) = tempfile::Builder::new()
        .prefix("upload-")
        .tempfile_in(root)
        .map_err(|_| "无法创建暂存文件")?
        .into_parts();
    let mut writer = BufWriter::with_capacity(256 * 1024, tokio::fs::File::from_std(file));
    let mut remaining = size - (end - body) as u64;
    const DISK: &str = "暂存文件写入失败，请检查磁盘空间";
    writer
        .write_all(&header[body..end])
        .await
        .map_err(|_| DISK)?;
    let mut buf = vec![0_u8; 128 * 1024];
    while remaining > 0 {
        let len = remaining.min(buf.len() as u64) as usize;
        let Ok(Ok(n @ 1..)) = timeout(Duration::from_secs(15), socket.read(&mut buf[..len])).await
        else {
            return Err("源文件读取中断，请重新选择".into());
        };
        writer.write_all(&buf[..n]).await.map_err(|_| DISK)?;
        remaining -= n as u64;
    }
    writer.flush().await.map_err(|_| DISK)?;
    drop(writer);
    if !Arc::ptr_eq(&room.active()?, &transport) {
        return Err("已退出原房间".into());
    }
    let response = format!("HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: {origin}\r\nConnection: close\r\n\r\n");
    socket
        .write_all(response.as_bytes())
        .await
        .map_err(|_| "暂存连接中断")?;
    let path = temp.keep().map_err(|_| DISK)?;
    transport
        .source(path.clone(), true)
        .map(Some)
        .map_err(|err| {
            let _ = std::fs::remove_file(path);
            err
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accept_only_bound_origin_ticket_and_length() {
        let request =
            "POST /ticket HTTP/1.1\r\nOrigin: http://127.0.0.1:7001\r\nContent-Length: 123\r\n\r\n";
        let valid = |s: &str| valid_request(s.as_bytes(), "/ticket", "http://127.0.0.1:7001", 123);
        assert!(valid(request));
        for (key, change) in [
            ("POST", "GET"),
            ("ticket", "old"),
            ("7001", "7002"),
            ("123", "124"),
            ("123", "123\r\nContent-Length: 0"),
            ("123", "123\r\nTransfer-Encoding: chunked"),
        ] {
            assert!(!valid(&request.replace(key, change)));
        }
    }
}
