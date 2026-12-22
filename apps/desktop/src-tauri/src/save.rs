//! Save only after an explicit action. The normal button respects the user's
//! picker preference. The batch action can use Downloads without changing it.
use super::{random_hex, AppHandle, Manager, Shared};
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use tauri_plugin_dialog::DialogExt;

pub(super) fn download_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if "\\/:*?\"<>|\0".contains(c) || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_end_matches(['.', ' ']);
    if trimmed.is_empty() {
        return "file".to_string();
    }
    let mut name = trimmed.to_string();
    // Windows interprets these as device paths, including with an extension.
    #[cfg(windows)]
    {
        let base = trimmed
            .split('.')
            .next()
            .unwrap()
            .trim_end()
            .to_ascii_uppercase();
        if matches!(base.as_str(), "CON" | "PRN" | "AUX" | "NUL")
            || (base.starts_with("COM") || base.starts_with("LPT"))
                && base.len() == 4
                && base.as_bytes()[3].is_ascii_digit()
        {
            name.insert(0, '_');
        }
    }
    // Leave space for a conflict suffix on filesystems with a 255-byte limit.
    if name.len() > 240 {
        let ext = Path::new(&name)
            .extension()
            .and_then(|s| s.to_str())
            .filter(|s| s.len() <= 32)
            .map(|s| format!(".{s}"))
            .unwrap_or_default();
        while name.len() > 240 - ext.len() {
            name.pop();
        }
        name.push_str(&ext);
    }
    name
}

pub(super) struct Destination {
    path: PathBuf,
    automatic: bool,
}

#[derive(serde::Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(super) enum Mode {
    Quick,
    As,
}

pub(super) async fn choose(
    app: &AppHandle,
    shared: &Shared,
    name: &str,
    mode: Option<Mode>,
) -> Result<Option<Destination>, String> {
    let safe = download_name(name);
    let (fixed, directory) = {
        let conn = shared.conn.lock().unwrap();
        (conn.settings.auto_save, conn.settings.download_dir.clone())
    };
    if mode == Some(Mode::As) || (!fixed && mode != Some(Mode::Quick)) {
        let app = app.clone();
        let picked = tokio::task::spawn_blocking(move || {
            app.dialog().file().set_file_name(safe).blocking_save_file()
        })
        .await
        .map_err(|e| e.to_string())?;
        return Ok(picked
            .and_then(|p| p.into_path().ok())
            .map(|path| Destination {
                path,
                automatic: false,
            }));
    }
    let dir = if fixed && !directory.trim().is_empty() {
        PathBuf::from(directory.trim())
    } else {
        app.path()
            .download_dir()
            .map_err(|_| "无法获取系统下载目录，请手动选择保存位置")?
    };
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建下载目录，请检查目录权限。{e}"))?;
    Ok(Some(Destination {
        path: dir.join(safe),
        automatic: true,
    }))
}

impl Destination {
    pub(super) fn temporary(&self) -> PathBuf {
        self.path
            .with_file_name(format!(".lumen-{}.part", random_hex(16)))
    }

    pub(super) fn directory(&self) -> &Path {
        self.path.parent().expect("save target has a file name")
    }

    pub(super) fn commit(&self, source: &Path) -> io::Result<PathBuf> {
        if !self.automatic {
            // The system picker handles replacement confirmation.
            std::fs::rename(source, &self.path)?;
            return Ok(self.path.clone());
        }
        let stem = self.path.file_stem().unwrap().to_str().unwrap();
        let ext = self
            .path
            .extension()
            .map(|s| format!(".{}", s.to_str().unwrap()))
            .unwrap_or_default();
        for n in 0..=9999 {
            let path = if n == 0 {
                self.path.clone()
            } else {
                self.path.with_file_name(format!("{stem} ({n}){ext}"))
            };
            // Reserve at commit time. Two concurrent saves cannot both claim
            // the same name, and even a broken symlink counts as occupied.
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
            {
                Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e),
                Ok(reservation) => drop(reservation),
            }
            if let Err(error) = std::fs::rename(source, &path) {
                let _ = std::fs::remove_file(path);
                return Err(error);
            }
            return Ok(path);
        }
        Err(io::Error::new(
            ErrorKind::AlreadyExists,
            "同名文件过多，请选择其他目录",
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filenames_stay_inside_the_selected_directory() {
        assert_eq!(download_name(".."), "file");
        assert_eq!(download_name("../../a\\b.txt"), ".._.._a_b.txt");
        let long = download_name(&format!("{}.pdf", "文".repeat(150)));
        assert!(long.len() <= 240 && long.ends_with(".pdf"));
        #[cfg(windows)]
        assert_eq!(download_name("con.txt"), "_con.txt");
    }

    #[test]
    fn simultaneous_saves_keep_all_files_and_release_failed_reservations() {
        let dir = std::env::temp_dir().join(format!("lumen-save-{}", random_hex(12)));
        std::fs::create_dir(&dir).unwrap();
        let target = Destination {
            path: dir.join("文件.txt"),
            automatic: true,
        };
        std::fs::write(&target.path, "existing").unwrap();
        assert!(target.commit(&dir.join("missing")).is_err());
        assert!(!dir.join("文件 (1).txt").exists());
        let mut saved = std::thread::scope(|s| {
            let target = &target;
            let jobs = ["a", "b", "c"].map(|value| {
                s.spawn(move || {
                    let source = target.temporary();
                    std::fs::write(&source, value).unwrap();
                    target.commit(&source).unwrap()
                })
            });
            jobs.map(|job| std::fs::read_to_string(job.join().unwrap()).unwrap())
        });
        saved.sort();
        assert_eq!(saved, ["a", "b", "c"]);
        assert_eq!(std::fs::read_to_string(&target.path).unwrap(), "existing");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 4);
        for entry in std::fs::read_dir(&dir).unwrap() {
            std::fs::remove_file(entry.unwrap().path()).unwrap();
        }
        std::fs::remove_dir(dir).unwrap();
    }
}
