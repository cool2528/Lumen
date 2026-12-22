//! 共享的接收文件约束，适用于原生传输线程和 WebView 写入器。
use ring::digest::{Context, SHA256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom},
    path::Path,
};

pub struct Digest(Context);

impl Digest {
    pub fn new() -> Self {
        Self(Context::new(&SHA256))
    }

    pub fn update(&mut self, data: &[u8]) {
        self.0.update(data);
    }

    pub fn hex(&self) -> String {
        use std::fmt::Write;
        let mut hex = String::with_capacity(64);
        for byte in self.0.clone().finish().as_ref() {
            write!(hex, "{byte:02x}").unwrap();
        }
        hex
    }

    /// 两端各自重新读取已有前缀，保留上下文以便继续校验余下数据。
    pub fn prefix(file: &mut File, mut len: u64, cancelled: impl Fn() -> bool) -> io::Result<Self> {
        let mut digest = Self::new();
        if len == 0 {
            return Ok(digest);
        }
        let mut buf = vec![0; 256 * 1024];
        while len > 0 {
            if cancelled() {
                return Err(io::ErrorKind::Interrupted.into());
            }
            let bytes = len.min(buf.len() as u64) as usize;
            file.read_exact(&mut buf[..bytes])?;
            digest.update(&buf[..bytes]);
            len -= bytes as u64;
        }
        Ok(digest)
    }
}

impl Default for Digest {
    fn default() -> Self {
        Self::new()
    }
}

pub fn key(name: &str) -> String {
    let mut digest = Digest::new();
    digest.update(name.as_bytes());
    digest.hex()
}

#[cfg(windows)]
fn available(path: &Path) -> Option<u64> {
    use std::{os::windows::ffi::OsStrExt, ptr::null_mut};
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let path: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut bytes = 0;
    let ok = unsafe { GetDiskFreeSpaceExW(path.as_ptr(), &mut bytes, null_mut(), null_mut()) };
    (ok != 0).then_some(bytes)
}

#[cfg(unix)]
fn available(path: &Path) -> Option<u64> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let path = CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut info = std::mem::MaybeUninit::uninit();
    if unsafe { libc::statvfs(path.as_ptr(), info.as_mut_ptr()) } != 0 {
        return None;
    }
    let info = unsafe { info.assume_init() };
    Some((info.f_bavail as u64).saturating_mul(info.f_frsize as u64))
}

/// 某些虚拟文件系统不提供可用空间。写入时仍要处理磁盘错误。
pub fn check_space(dir: &Path, needed: u64) -> Result<(), &'static str> {
    if available(dir).is_some_and(|free| free < needed) {
        return Err("disk-full");
    }
    Ok(())
}

pub struct Partial {
    pub file: File,
    pub offset: u64,
    pub digest: Option<Digest>,
}

impl Partial {
    pub fn open(
        path: &Path,
        total: u64,
        integrity: bool,
        cancelled: impl Fn() -> bool,
    ) -> Result<Self, &'static str> {
        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(!integrity)
            .open(path)
            .map_err(|_| "disk")?;
        let mut offset = file.metadata().map_err(|_| "disk")?.len();
        if offset >= total && offset != 0 {
            file.set_len(0).map_err(|_| "disk")?;
            offset = 0;
        }
        check_space(path.parent().unwrap(), total - offset)?;
        let digest = if integrity {
            Some(Digest::prefix(&mut file, offset, cancelled).map_err(|err| {
                if err.kind() == io::ErrorKind::Interrupted {
                    "cancelled"
                } else {
                    "disk"
                }
            })?)
        } else {
            None
        };
        Ok(Self {
            file,
            offset,
            digest,
        })
    }

    pub fn restart(file: &mut File) -> io::Result<()> {
        file.set_len(0)?;
        file.seek(SeekFrom::Start(0))?;
        Ok(())
    }
}

#[cfg(windows)]
fn process_alive(pid: u32) -> bool {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, GetLastError, ERROR_INVALID_PARAMETER, WAIT_OBJECT_0},
        System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
    };
    unsafe {
        let process = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if process.is_null() {
            return GetLastError() != ERROR_INVALID_PARAMETER;
        }
        let alive = WaitForSingleObject(process, 0) != WAIT_OBJECT_0;
        CloseHandle(process);
        alive
    }
}

#[cfg(unix)]
fn process_alive(pid: u32) -> bool {
    let Ok(pid) = i32::try_from(pid) else {
        return true;
    };
    unsafe {
        libc::kill(pid, 0) == 0 || io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }
}

/// Only reclaim a previous process's private session once its completed
/// downloads have been moved to the active inbox. Leave it intact on IO errors.
pub fn cleanup_old_incoming(
    root: &Path,
    keep: &Path,
    mut recover: impl FnMut(&Path) -> io::Result<()>,
) -> io::Result<()> {
    let Ok(entries) = fs::read_dir(root) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path == keep || !entry.file_type().is_ok_and(|ty| ty.is_dir()) {
            continue;
        }
        let name = entry.file_name();
        let Some((pid, suffix)) = name.to_str().and_then(|name| name.split_once('-')) else {
            continue;
        };
        let Ok(pid) = pid.parse::<u32>() else {
            continue;
        };
        if pid != 0
            && suffix.len() == 16
            && suffix.bytes().all(|b| b.is_ascii_hexdigit())
            && !process_alive(pid)
        {
            recover(&path)?;
            let _ = fs::remove_dir_all(path);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn verify_partial_and_free_space() {
        let dir = std::env::temp_dir().join(format!("lumen-io-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("incoming.part");
        fs::write(&path, b"ab").unwrap();
        let mut part = Partial::open(&path, 3, true, || false).unwrap();
        assert_eq!(part.offset, 2);
        let mut digest = part.digest.take().unwrap();
        assert_eq!(digest.hex(), key("ab"));
        part.file.write_all(b"c").unwrap();
        digest.update(b"c");
        assert_eq!(
            digest.hex(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(fs::read(&path).unwrap(), b"abc");
        drop(part);
        assert_eq!(Partial::open(&path, 4, false, || false).unwrap().offset, 0);
        assert_eq!(check_space(&dir, u64::MAX), Err("disk-full"));
        let kept = dir.join(format!("{}-0123456789abcdef", std::process::id()));
        let unknown = dir.join("123-files");
        fs::create_dir(&kept).unwrap();
        fs::create_dir(&unknown).unwrap();
        cleanup_old_incoming(&dir, &dir.join("new"), |_| panic!("live session")).unwrap();
        assert!(kept.is_dir() && unknown.is_dir());
        fs::remove_dir_all(dir).unwrap();
    }
}
