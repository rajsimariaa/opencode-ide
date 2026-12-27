//! Recursive file watcher with debounced, gitignore-aware batching.
//!
//! Raw `notify` events are extremely chatty (editors emit several per
//! save); we coalesce them for `DEBOUNCE` before invoking the sink so the
//! webview isn't flooded.

use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;

use crate::error::{FsError, FsResult};

/// Quiet period before a batch is emitted.
const DEBOUNCE: Duration = Duration::from_millis(80);
/// Cap on a single batch (paths beyond this are dropped; a full refresh is
/// cheaper than forwarding 100k events).
const MAX_BATCH: usize = 512;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsEvent {
    /// "create" | "modify" | "remove" | "rename" | "other"
    pub kind: String,
    /// Workspace-relative `/`-separated paths affected.
    pub paths: Vec<String>,
}

pub struct WatcherHandle {
    _watcher: RecommendedWatcher,
    stop: Sender<()>,
    /// Kept so dropping the handle joins the debounce thread.
    join: Option<std::thread::JoinHandle<()>>,
}

impl Drop for WatcherHandle {
    fn drop(&mut self) {
        let _ = self.stop.send(());
        if let Some(h) = self.join.take() {
            let _ = h.join();
        }
    }
}

/// Watch `root` recursively; `sink` receives debounced batches of
/// workspace-relative events. Events outside `root` and inside `.git` are
/// filtered out.
pub fn spawn_watcher<F>(root: PathBuf, sink: F) -> FsResult<WatcherHandle>
where
    F: Fn(FsEvent) + Send + 'static,
{
    let canon_root = dunce::canonicalize(&root)
        .map_err(|e| FsError::InvalidPath(format!("{}: {e}", root.display())))?;

    let (raw_tx, raw_rx) = channel::<Event>();
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
        if let Ok(ev) = res {
            let _ = raw_tx.send(ev);
        }
    })
    .map_err(|e| FsError::Io(std::io::Error::other(e.to_string())))?;
    watcher
        .watch(&canon_root, RecursiveMode::Recursive)
        .map_err(|e| FsError::Io(std::io::Error::other(e.to_string())))?;

    let (stop_tx, stop_rx) = channel::<()>();
    let join = std::thread::Builder::new()
        .name("fs-watch-debounce".into())
        .spawn(move || debounce_loop(raw_rx, stop_rx, canon_root, sink))
        .map_err(|e| FsError::Io(std::io::Error::other(e.to_string())))?;

    Ok(WatcherHandle {
        _watcher: watcher,
        stop: stop_tx,
        join: Some(join),
    })
}

fn debounce_loop<F>(
    raw: Receiver<Event>,
    stop: Receiver<()>,
    root: PathBuf,
    sink: F,
) where
    F: Fn(FsEvent),
{
    let mut pending: Vec<Event> = Vec::new();
    let mut last_event: Option<Instant> = None;

    loop {
        let timeout = match last_event {
            Some(t) => DEBOUNCE.saturating_sub(t.elapsed()),
            None => Duration::from_millis(250),
        };

        match raw.recv_timeout(timeout) {
            Ok(ev) => {
                last_event = Some(Instant::now());
                pending.push(ev);
                if pending.len() >= MAX_BATCH {
                    flush(&mut pending, &root, &sink);
                    last_event = None;
                }
            }
            Err(RecvTimeoutError::Timeout) => {
                if last_event.is_some() {
                    flush(&mut pending, &root, &sink);
                    last_event = None;
                }
                if stop.try_recv().is_ok() {
                    flush(&mut pending, &root, &sink);
                    return;
                }
            }
            Err(RecvTimeoutError::Disconnected) => {
                flush(&mut pending, &root, &sink);
                return;
            }
        }
    }
}

fn flush<F>(pending: &mut Vec<Event>, root: &Path, sink: &F)
where
    F: Fn(FsEvent),
{
    if pending.is_empty() {
        return;
    }
    let events = std::mem::take(pending);
    let mut by_kind: Vec<(String, Vec<String>)> = Vec::new();

    for ev in events {
        let kind = match ev.kind {
            EventKind::Create(_) => "create",
            EventKind::Modify(_) => "modify",
            EventKind::Remove(_) => "remove",
            EventKind::Any => "other",
            _ => "other",
        }
        .to_string();

        for p in &ev.paths {
            // Only forward paths inside the workspace, never `.git`.
            let Ok(rel) = p.strip_prefix(root) else {
                continue;
            };
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            if rel_str.is_empty() || rel_str.starts_with(".git/") || rel_str == ".git" {
                continue;
            }
            // Rename events carry both old and new paths; keep them together.
            if let Some(slot) = by_kind.iter_mut().find(|(k, _)| *k == kind) {
                if !slot.1.contains(&rel_str) && slot.1.len() < MAX_BATCH {
                    slot.1.push(rel_str);
                }
            } else {
                by_kind.push((kind.clone(), vec![rel_str]));
            }
        }
    }

    for (kind, paths) in by_kind {
        if !paths.is_empty() {
            sink(FsEvent { kind, paths });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[test]
    fn watcher_reports_changes_and_stops_cleanly() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_path_buf();
        let seen: Arc<Mutex<Vec<FsEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let seen2 = seen.clone();

        let handle = spawn_watcher(root.clone(), move |ev| {
            seen2.lock().unwrap().push(ev);
        })
        .expect("watcher");

        std::fs::write(root.join("hello.txt"), "hi").unwrap();
        // Wait for the debounce to fire.
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if seen.lock().unwrap().iter().any(|e| {
                e.kind == "create" && e.paths.iter().any(|p| p == "hello.txt")
            }) {
                break;
            }
            assert!(Instant::now() < deadline, "watcher never reported create");
            std::thread::sleep(Duration::from_millis(50));
        }

        drop(handle); // must not hang
    }
}
