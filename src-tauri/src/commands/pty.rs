//! Tauri commands for the integrated terminal (PTY sessions).

use tauri::Emitter;

use crate::state::AppState;

#[derive(serde::Serialize, serde::Deserialize)]
pub struct PtyCreateArgs {
    pub id: String,
    pub cwd: String,
    /// Optional program; defaults to the platform shell.
    pub program: Option<String>,
    pub args: Option<Vec<String>>,
    /// Initial size from the client's fit addon (avoids a startup reflow).
    pub cols: Option<u16>,
    pub rows: Option<u16>,
}

/// Spawn a PTY session. Output is streamed via the `pty-output` event,
/// exit via `pty-exit`.
#[tauri::command]
pub fn pty_create(state: tauri::State<'_, AppState>, args: PtyCreateArgs) -> Result<(), String> {
    let cwd = if args.cwd.trim().is_empty() {
        // No workspace opened yet: start in the user's home directory.
        std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(std::path::PathBuf::from)
            .or_else(|| std::env::current_dir().ok())
            .unwrap_or_else(|| std::path::PathBuf::from("."))
    } else {
        std::path::PathBuf::from(&args.cwd)
    };
    if !cwd.is_dir() {
        return Err(format!("cwd is not a directory: {}", cwd.display()));
    }
    let opts = pty_mux::PtyOptions {
        cwd,
        program: args.program.map(std::path::PathBuf::from),
        args: args.args.unwrap_or_default(),
        scrollback: pty_mux::DEFAULT_SCROLLBACK_BYTES,
        cols: args.cols.unwrap_or(80).clamp(2, 1000),
        rows: args.rows.unwrap_or(24).clamp(1, 500),
    };
    // Idempotent: a stale session with the same id (e.g. tab restarted before
    // the close IPC landed) is replaced instead of failing the create. The
    // backend suppresses `Exited` for the detached session, so the
    // replacement can't be mistaken for a dead shell.
    state.pty.close(&args.id);
    state.pty.create(&args.id, opts).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pty_write(state: tauri::State<'_, AppState>, id: String, data: String) -> Result<(), String> {
    state.pty.write(&id, data.as_bytes()).map_err(|e| e.to_string())
}

/// Resize is debounced client-side (xterm fit + trailing timer) and no-op
/// sizes are ignored server-side.
#[tauri::command]
pub fn pty_resize(
    state: tauri::State<'_, AppState>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    state.pty.resize(&id, cols, rows).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pty_kill(state: tauri::State<'_, AppState>, id: String) -> Result<(), String> {
    state.pty.kill(&id).map_err(|e| e.to_string())
}

/// Drop the session and release its PTY (after the child has exited).
#[tauri::command]
pub fn pty_close(state: tauri::State<'_, AppState>, id: String) -> Result<(), String> {
    state.pty.close(&id);
    Ok(())
}

/// Replay capped scrollback (used when re-attaching a terminal tab).
#[tauri::command]
pub fn pty_snapshot(state: tauri::State<'_, AppState>, id: String) -> Result<Vec<u8>, String> {
    state.pty.snapshot(&id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pty_list(state: tauri::State<'_, AppState>) -> Vec<String> {
    state.pty.ids()
}

/// Drain PTY events and forward them to the webview.
///
/// Runs on a dedicated blocking thread: output chunks are base64-encoded so
/// arbitrary PTY bytes survive the JSON event bridge intact.
pub fn spawn_pty_forwarder(app: tauri::AppHandle, receiver: std::sync::mpsc::Receiver<pty_mux::PtyEvent>) {
    std::thread::Builder::new()
        .name("pty-event-forwarder".into())
        .spawn(move || {
            use base64::Engine as _;
            let b64 = base64::engine::general_purpose::STANDARD;
            while let Ok(ev) = receiver.recv() {
                let (name, payload) = match ev {
                    pty_mux::PtyEvent::Output { id, data } => (
                        "pty-output",
                        serde_json::json!({ "id": id, "data": b64.encode(&data) }),
                    ),
                    pty_mux::PtyEvent::Exited { id, exit_code } => (
                        "pty-exit",
                        serde_json::json!({ "id": id, "exitCode": exit_code }),
                    ),
                };
                if let Err(e) = app.emit(name, payload) {
                    eprintln!("pty forwarder: emit {name} failed: {e}");
                }
            }
            // Receiver dropped => PTY manager gone => app is shutting down.
        })
        .expect("spawn pty forwarder thread");
}
