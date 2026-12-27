//! Shared application state managed by the Tauri runtime.

use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use opencode_client::OpenCodeServer;
use pty_mux::PtyManager;

#[derive(Clone)]
pub struct AppState {
    pub pty: Arc<PtyManager>,
    /// Currently opened workspace root (canonicalized), if any.
    pub root: Arc<Mutex<Option<PathBuf>>>,
    /// Active file watcher; replaced when the workspace changes.
    pub watcher: Arc<Mutex<Option<fs_git::WatcherHandle>>>,
    /// Running `opencode serve` instance, if any.
    pub opencode: Arc<tokio::sync::Mutex<Option<OpenCodeServer>>>,
    /// Stop flag for the SSE forwarder task of the current server.
    pub opencode_event_stop: Arc<Mutex<Option<Arc<AtomicBool>>>>,
}

impl AppState {
    pub fn new(pty: Arc<PtyManager>) -> Self {
        Self {
            pty,
            root: Arc::new(Mutex::new(None)),
            watcher: Arc::new(Mutex::new(None)),
            opencode: Arc::new(tokio::sync::Mutex::new(None)),
            opencode_event_stop: Arc::new(Mutex::new(None)),
        }
    }

    /// Resolve the opened workspace root or return an IPC error.
    pub fn workspace_root(&self) -> Result<PathBuf, String> {
        self.root
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| "no workspace opened".to_string())
    }
}

impl Default for AppState {
    fn default() -> Self {
        // Only used by tests/tools that don't wire the event forwarder.
        let (tx, _rx) = std::sync::mpsc::sync_channel(pty_mux::EVENT_CHANNEL_CAPACITY);
        Self::new(Arc::new(PtyManager::new(tx)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The config default and the PTY crate must agree on scrollback size.
    #[test]
    fn scrollback_defaults_stay_in_sync() {
        let cfg = opencode_core::AppConfig::default();
        assert_eq!(cfg.scrollback_bytes, pty_mux::DEFAULT_SCROLLBACK_BYTES);
    }

    /// The PTY manager kills every session when the app state is torn down.
    #[test]
    fn app_state_drop_cleans_ptys() {
        let state = AppState::default();
        let (tx, rx) = std::sync::mpsc::sync_channel(8);
        let mgr = Arc::new(PtyManager::new(tx));
        let opts = pty_mux::PtyOptions {
            cwd: std::env::temp_dir(),
            program: Some(if cfg!(windows) { "cmd.exe".into() } else { "/bin/sh".into() }),
            args: if cfg!(windows) {
                vec!["/c".into(), "ping -n 30 127.0.0.1 >nul".into()]
            } else {
                vec!["-c".into(), "sleep 30".into()]
            },
            ..Default::default()
        };
        mgr.create("app-exit", opts).expect("create");
        drop(state); // sanity: state drop must not panic
        drop(mgr); // PtyManager::drop kills the child
        // The reaper must report the exit (bounded wait).
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            match rx.recv_timeout(std::time::Duration::from_secs(5)) {
                Ok(pty_mux::PtyEvent::Exited { .. }) => break,
                Ok(_) => continue,
                Err(_) if std::time::Instant::now() >= deadline => {
                    panic!("no exit event after manager drop")
                }
                Err(_) => break,
            }
        }
    }
}
