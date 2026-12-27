//! `opencode_core` — shared configuration, workspace state, and event types
//! used across the backend crates and the Tauri layer.
//!
//! Kept dependency-light (serde only) so every crate can depend on it.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

/// Application-level configuration with defaults suitable for a fresh install.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppConfig {
    /// Last opened workspace (restored on launch).
    pub last_workspace: Option<PathBuf>,
    /// Preferred terminal shell; `None` = platform default.
    pub shell: Option<PathBuf>,
    /// Scrollback cap per terminal tab, in bytes.
    pub scrollback_bytes: usize,
    /// Debounce for terminal resize IPC, in milliseconds.
    pub resize_debounce_ms: u64,
    /// Auto-start `opencode serve` when a workspace opens.
    pub autostart_opencode: bool,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            last_workspace: None,
            shell: None,
            scrollback_bytes: pty_mux_defaults::SCROLLBACK_BYTES,
            resize_debounce_ms: 150,
            autostart_opencode: true,
        }
    }
}

/// Defaults that don't depend on `pty_mux` (kept in sync by tests in
/// `src-tauri`).
mod pty_mux_defaults {
    pub const SCROLLBACK_BYTES: usize = 512 * 1024;
}

/// Connection status of the OpenCode bridge, as shown in the top bar.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BridgeStatus {
    Starting,
    Running,
    /// Process exited unexpectedly.
    Exited,
    Stopped,
    Disconnected,
}

/// Envelope for events forwarded from backend streams to the webview.
///
/// The Tauri layer serializes these directly as event payloads, so field
/// names are part of the IPC contract with `ui/src/lib/*`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventEnvelope<T> {
    /// Dotted event type, e.g. `session.text.delta` or `pty.output`.
    pub kind: String,
    pub payload: T,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_round_trips() {
        let cfg = AppConfig::default();
        let json = serde_json::to_string(&cfg).unwrap();
        let back: AppConfig = serde_json::from_str(&json).unwrap();
        assert_eq!(back.scrollback_bytes, cfg.scrollback_bytes);
        assert_eq!(back.resize_debounce_ms, 150);
        assert!(back.autostart_opencode);
    }

    #[test]
    fn envelope_is_camel_case() {
        let e = EventEnvelope {
            kind: "pty.output".into(),
            payload: 42u32,
        };
        let json = serde_json::to_string(&e).unwrap();
        assert!(json.contains("\"kind\""));
        assert!(json.contains("\"payload\""));
    }

    #[test]
    fn bridge_status_lowercase() {
        let json = serde_json::to_string(&BridgeStatus::Running).unwrap();
        assert_eq!(json, "\"running\"");
    }
}
