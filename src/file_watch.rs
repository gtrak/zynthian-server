//! Minimal Linux inotify file watcher used for the ctrldev state snapshot and
//! scene metadata documents.  Watching the parent directory catches the
//! atomic `.tmp` + rename writes the driver uses (the file's inode changes,
//! so watching the file itself would miss the next replace).

use std::ffi::{CString, OsStr};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Spawn a blocking thread that calls `on_change` whenever `path` is created,
/// replaced or modified.  Retries the watch if the parent directory does not
/// exist yet (dev boxes without the box directories).
pub fn spawn_inotify(path: PathBuf, on_change: impl Fn() + Send + 'static) {
    std::thread::spawn(move || {
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."))
            .to_path_buf();
        let target_name = path.file_name().map(|n| n.to_os_string());
        let c_parent = match CString::new(parent.as_os_str().as_bytes()) {
            Ok(c) => c,
            Err(_) => return,
        };
        loop {
            let fd = unsafe { libc::inotify_init1(libc::IN_CLOEXEC) };
            if fd < 0 {
                std::thread::sleep(Duration::from_secs(1));
                continue;
            }
            let mask = libc::IN_CLOSE_WRITE
                | libc::IN_MOVED_TO
                | libc::IN_MOVED_FROM
                | libc::IN_CREATE
                | libc::IN_DELETE
                | libc::IN_ATTRIB
                | libc::IN_MODIFY;
            let wd = unsafe { libc::inotify_add_watch(fd, c_parent.as_ptr(), mask) };
            if wd < 0 {
                unsafe { libc::close(fd) };
                std::thread::sleep(Duration::from_millis(500));
                continue;
            }
            let mut buf = [0u8; 4096];
            loop {
                let n = unsafe { libc::read(fd, buf.as_mut_ptr().cast::<libc::c_void>(), buf.len()) };
                if n <= 0 {
                    break;
                }
                let bytes = &buf[..n as usize];
                let mut offset = 0usize;
                let header = std::mem::size_of::<libc::inotify_event>();
                while offset + header <= bytes.len() {
                    let ev = unsafe {
                        std::ptr::read_unaligned(bytes.as_ptr().add(offset) as *const libc::inotify_event)
                    };
                    let name_start = offset + header;
                    let name_end = name_start.saturating_add(ev.len as usize);
                    if name_end > bytes.len() {
                        break;
                    }
                    let raw_name = &bytes[name_start..name_end];
                    let end = raw_name.iter().position(|&b| b == 0).unwrap_or(raw_name.len());
                    let dir_name = OsStr::from_bytes(&raw_name[..end]);
                    let matches = match &target_name {
                        Some(target) => target.as_os_str() == dir_name,
                        None => true,
                    };
                    if matches && (ev.mask & (mask | libc::IN_IGNORED)) != 0 {
                        on_change();
                    }
                    offset = name_end;
                }
            }
            unsafe { libc::close(fd) };
            // The watched directory may have been replaced (e.g. tmp cleanup).
            std::thread::sleep(Duration::from_millis(200));
        }
    });
}

/// Watch a directory itself: any create/delete/rename/modify inside triggers
/// `on_change` (used for the snapshots folder listing).  Retries if missing.
pub fn spawn_inotify_dir(dir: PathBuf, on_change: impl Fn() + Send + 'static) {
    std::thread::spawn(move || {
        let c_dir = match CString::new(dir.as_os_str().as_bytes()) {
            Ok(c) => c,
            Err(_) => return,
        };
        let mask = libc::IN_CLOSE_WRITE
            | libc::IN_MOVED_TO
            | libc::IN_MOVED_FROM
            | libc::IN_CREATE
            | libc::IN_DELETE
            | libc::IN_ATTRIB
            | libc::IN_MODIFY;
        loop {
            let fd = unsafe { libc::inotify_init1(libc::IN_CLOEXEC) };
            if fd < 0 {
                std::thread::sleep(Duration::from_secs(1));
                continue;
            }
            let wd = unsafe { libc::inotify_add_watch(fd, c_dir.as_ptr(), mask) };
            if wd < 0 {
                unsafe { libc::close(fd) };
                std::thread::sleep(Duration::from_millis(500));
                continue;
            }
            let mut buf = [0u8; 4096];
            loop {
                let n = unsafe { libc::read(fd, buf.as_mut_ptr().cast::<libc::c_void>(), buf.len()) };
                if n <= 0 {
                    break;
                }
                on_change();
                if n < 0 {
                    break;
                }
            }
            unsafe { libc::close(fd) };
            std::thread::sleep(Duration::from_millis(200));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn reports_atomic_replacements() {
        let dir = std::env::temp_dir().join(format!("zwui-watch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("state.json");
        let (tx, rx) = mpsc::channel();
        spawn_inotify(path.clone(), move || {
            let _ = tx.send(());
        });
        std::thread::sleep(Duration::from_millis(100));
        let tmp = dir.join("state.json.tmp");
        std::fs::write(&tmp, b"{}").unwrap();
        std::fs::rename(&tmp, &path).unwrap();
        assert!(rx.recv_timeout(Duration::from_secs(2)).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
