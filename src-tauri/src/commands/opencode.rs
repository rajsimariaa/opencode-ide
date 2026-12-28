//! Tauri commands for the OpenCode bridge: start/stop the server, manage
//! sessions, stream events, and answer human-in-the-loop permission
//! requests.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
#[cfg(windows)]
use std::os::windows::process::CommandExt;

use tauri::Emitter;

use opencode_client::{OpenCodeServer, PermissionDecision, ServerEvent, ServerStatus};

use crate::state::AppState;

/// Connection state pushed to the UI via `opencode-status`.
#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StatusPayload {
    /// "starting" | "running" | "exited" | "stopped" | "disconnected"
    pub state: String,
    pub url: Option<String>,
    pub exit_code: Option<i32>,
    pub error: Option<String>,
}

fn emit_status(app: &tauri::AppHandle, state: &str, url: Option<String>, code: Option<i32>, err: Option<String>) {
    let _ = app.emit(
        "opencode-status",
        StatusPayload {
            state: state.to_string(),
            url,
            exit_code: code,
            error: err,
        },
    );
}

/// Start `opencode serve` for `root` and begin forwarding its SSE events to
/// the webview as `opencode-event`.
#[tauri::command]
pub async fn opencode_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    root: String,
) -> Result<StatusPayload, String> {
    // Stop any previous server first (no orphans across restarts).
    opencode_stop_inner(&state).await;

    emit_status(&app, "starting", None, None, None);

    let dir = std::path::PathBuf::from(&root);
    if !dir.is_dir() {
        let msg = format!("not a directory: {root}");
        emit_status(&app, "disconnected", None, None, Some(msg.clone()));
        return Err(msg);
    }

    let server = match OpenCodeServer::spawn(&dir).await {
        Ok(s) => s,
        Err(e) => {
            let msg = e.to_string();
            emit_status(&app, "disconnected", None, None, Some(msg.clone()));
            return Err(msg);
        }
    };

    let url = server.api().base_url().to_string();

    // Forward SSE events to the webview until the stream ends.
    let mut server = server;
    let events = server.take_events();
    if let Some(mut rx) = events {
        let app2 = app.clone();
        let running = Arc::new(AtomicBool::new(true));
        state
            .opencode_event_stop
            .lock()
            .unwrap()
            .replace(running.clone());
        tauri::async_runtime::spawn(async move {
            while let Some(ev) = rx.recv().await {
                if !running.load(Ordering::Relaxed) {
                    break;
                }
                forward_event(&app2, ev);
            }
        });
    }

    // Watch status transitions (unexpected exit) and notify the UI.
    {
        let app2 = app.clone();
        let mut status_rx = server.status_watch();
        tauri::async_runtime::spawn(async move {
            while status_rx.changed().await.is_ok() {
                let s = status_rx.borrow().clone();
                match s {
                    ServerStatus::Exited(code) => {
                        emit_status(&app2, "exited", None, code, None);
                        break;
                    }
                    ServerStatus::Stopped => {
                        emit_status(&app2, "stopped", None, None, None);
                        break;
                    }
                    _ => {}
                }
            }
        });
    }

    let payload = StatusPayload {
        state: "running".into(),
        url: Some(url),
        exit_code: None,
        error: None,
    };
    emit_status(&app, "running", payload.url.clone(), None, None);

    *state.opencode.lock().await = Some(server);
    Ok(payload)
}

/// Stop the running server (if any) and kill its process tree.
#[tauri::command]
pub async fn opencode_stop(app: tauri::AppHandle, state: tauri::State<'_, AppState>) -> Result<(), String> {
    opencode_stop_inner(&state).await;
    emit_status(&app, "stopped", None, None, None);
    Ok(())
}

async fn opencode_stop_inner(state: &AppState) {
    if let Some(stop) = state.opencode_event_stop.lock().unwrap().take() {
        stop.store(false, Ordering::SeqCst);
    }
    let mut guard = state.opencode.lock().await;
    if let Some(mut server) = guard.take() {
        server.shutdown().await;
    }
}

/// Current connection status (for the UI to poll / init).
#[tauri::command]
pub async fn opencode_status(state: tauri::State<'_, AppState>) -> Result<StatusPayload, String> {
    let guard = state.opencode.lock().await;
    Ok(match guard.as_ref() {
        Some(s) if s.is_running() => StatusPayload {
            state: "running".into(),
            url: Some(s.api().base_url().to_string()),
            exit_code: None,
            error: None,
        },
        Some(_) => StatusPayload {
            state: "exited".into(),
            url: None,
            exit_code: None,
            error: None,
        },
        None => StatusPayload {
            state: "disconnected".into(),
            url: None,
            exit_code: None,
            error: None,
        },
    })
}

/// Run an API call against the running server. Clones the cheap handle so
/// the future is `'static` (the server lock is released before awaiting).
async fn with_api<F, Fut, T>(state: &AppState, f: F) -> Result<T, String>
where
    F: FnOnce(opencode_client::ApiClient) -> Fut,
    Fut: std::future::Future<Output = Result<T, String>> + Send + 'static,
    T: Send + 'static,
{
    let api = {
        let guard = state.opencode.lock().await;
        guard
            .as_ref()
            .ok_or("OpenCode is not running")?
            .api()
            .clone()
    };
    f(api).await
}

/// List sessions in the current workspace.
#[tauri::command]
pub async fn opencode_sessions(state: tauri::State<'_, AppState>) -> Result<Vec<serde_json::Value>, String> {
    with_api(&state, |api| {
        Box::pin(async move {
            let sessions = api.list_sessions().await.map_err(|e| e.to_string())?;
            Ok(sessions
                .into_iter()
                .map(|s| serde_json::to_value(s).unwrap_or_default())
                .collect())
        })
    })
    .await
}

/// Create a new session in the current workspace, optionally pinned to an
/// agent (`.opencode/agents/*.md` id or a built-in like `build`).
#[tauri::command]
pub async fn opencode_session_create(
    state: tauri::State<'_, AppState>,
    agent: Option<String>,
    title: Option<String>,
) -> Result<serde_json::Value, String> {
    with_api(&state, |api| {
        Box::pin(async move {
            let s = api
                .create_session_as(agent.as_deref(), title.as_deref())
                .await
                .map_err(|e| e.to_string())?;
            Ok(serde_json::to_value(s).unwrap_or_default())
        })
    })
    .await
}

/// Every agent known to the server (built-ins + project config files).
#[tauri::command]
pub async fn opencode_agents(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<serde_json::Value>, String> {
    with_api(&state, |api| {
        Box::pin(async move { api.list_agents().await.map_err(|e| e.to_string()) })
    })
    .await
}

/// Full message history for a session.
#[tauri::command]
pub async fn opencode_messages(
    state: tauri::State<'_, AppState>,
    session_id: String,
) -> Result<serde_json::Value, String> {
    with_api(&state, |api| {
        Box::pin(async move { api.messages(&session_id).await.map_err(|e| e.to_string()) })
    })
    .await
}

/// Send a user prompt; response streaming arrives as `opencode-event`.
///
/// `files` carries composer attachments (picked paths or inline base64);
/// each entry is validated and converted to OpenCode's
/// `PromptInput.FileAttachment` JSON by [`attach::build_attachment`].
#[tauri::command]
pub async fn opencode_prompt(
    state: tauri::State<'_, AppState>,
    session_id: String,
    text: String,
    files: Option<Vec<crate::commands::attach::AttachSpec>>,
) -> Result<(), String> {
    let has_files = files.as_ref().map(|f| !f.is_empty()).unwrap_or(false);
    if text.trim().is_empty() && !has_files {
        return Err("prompt text is empty".into());
    }
    let mut body = serde_json::json!({ "text": text });
    if let Some(files) = files {
        let mut built = Vec::with_capacity(files.len());
        for spec in &files {
            built.push(crate::commands::attach::build_attachment(spec)?);
        }
        if !built.is_empty() {
            body["files"] = serde_json::Value::Array(built);
        }
    }
    with_api(&state, move |api| {
        Box::pin(async move {
            api.prompt_with(&session_id, &body)
                .await
                .map_err(|e| e.to_string())?;
            Ok(())
        })
    })
    .await
}

/// Interrupt the current run of a session.
#[tauri::command]
pub async fn opencode_interrupt(
    state: tauri::State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    with_api(&state, |api| {
        Box::pin(async move {
            api.interrupt(&session_id).await.map_err(|e| e.to_string())?;
            Ok(())
        })
    })
    .await
}

/// Pending human-in-the-loop permission requests for a session.
#[tauri::command]
pub async fn opencode_permissions(
    state: tauri::State<'_, AppState>,
    session_id: String,
) -> Result<Vec<serde_json::Value>, String> {
    with_api(&state, |api| {
        Box::pin(async move {
            let reqs = api.permissions(&session_id).await.map_err(|e| e.to_string())?;
            Ok(reqs
                .into_iter()
                .map(|r| serde_json::to_value(r).unwrap_or_default())
                .collect())
        })
    })
    .await
}

/// Accept ("once"/"always") or reject a pending permission request.
#[tauri::command]
pub async fn opencode_permission_reply(
    state: tauri::State<'_, AppState>,
    session_id: String,
    request_id: String,
    decision: String,
) -> Result<(), String> {
    let decision = match decision.as_str() {
        "once" => PermissionDecision::Once,
        "always" => PermissionDecision::Always,
        "reject" => PermissionDecision::Reject,
        other => return Err(format!("invalid decision: {other}")),
    };
    with_api(&state, |api| {
        Box::pin(async move {
            api.reply_permission(&session_id, &request_id, decision)
                .await
                .map_err(|e| e.to_string())
        })
    })
    .await
}

// ---------- Models ----------

/// All models the server knows (for the model picker).
#[tauri::command]
pub async fn opencode_models(state: tauri::State<'_, AppState>) -> Result<Vec<serde_json::Value>, String> {
    with_api(&state, |api| {
        Box::pin(async move { api.list_models().await.map_err(|e| e.to_string()) })
    })
    .await
}

/// The configured default model, if any.
#[tauri::command]
pub async fn opencode_default_model(
    state: tauri::State<'_, AppState>,
) -> Result<Option<serde_json::Value>, String> {
    with_api(&state, |api| {
        Box::pin(async move { api.default_model().await.map_err(|e| e.to_string()) })
    })
    .await
}

/// Switch the active model of a session (`Model.Ref`).
#[tauri::command]
pub async fn opencode_set_model(
    state: tauri::State<'_, AppState>,
    session_id: String,
    provider_id: String,
    model_id: String,
) -> Result<(), String> {
    with_api(&state, |api| {
        Box::pin(async move {
            api.set_session_model(&session_id, &provider_id, &model_id)
                .await
                .map_err(|e| e.to_string())
        })
    })
    .await
}

/// Delete a session permanently.
#[tauri::command]
pub async fn opencode_delete_session(
    state: tauri::State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    with_api(&state, |api| {
        Box::pin(async move {
            api.delete_session(&session_id)
                .await
                .map_err(|e| e.to_string())
        })
    })
    .await
}

// ---------- Sign-in / API keys ----------

/// Integrations with their auth methods and current connections.
#[tauri::command]
pub async fn opencode_integrations(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<serde_json::Value>, String> {
    with_api(&state, |api| {
        Box::pin(async move { api.list_integrations().await.map_err(|e| e.to_string()) })
    })
    .await
}

/// Saved credentials (API keys / tokens).
#[tauri::command]
pub async fn opencode_credentials(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<serde_json::Value>, String> {
    with_api(&state, |api| {
        Box::pin(async move { api.list_credentials().await.map_err(|e| e.to_string()) })
    })
    .await
}

/// Store an API key for an integration.
#[tauri::command]
pub async fn opencode_connect_key(
    state: tauri::State<'_, AppState>,
    integration_id: String,
    key: String,
    label: Option<String>,
) -> Result<(), String> {
    if key.trim().is_empty() {
        return Err("API key is empty".into());
    }
    with_api(&state, |api| {
        Box::pin(async move {
            api.connect_key(&integration_id, &key, label.as_deref())
                .await
                .map_err(|e| e.to_string())?;
            Ok(())
        })
    })
    .await
}

/// Begin an OAuth sign-in; returns `{attemptID, url, instructions}` so the
/// UI can open the browser and poll [`opencode_oauth_status`].
#[tauri::command]
pub async fn opencode_oauth_begin(
    state: tauri::State<'_, AppState>,
    integration_id: String,
    method_id: String,
) -> Result<serde_json::Value, String> {
    with_api(&state, |api| {
        Box::pin(async move {
            api.oauth_begin(&integration_id, &method_id)
                .await
                .map_err(|e| e.to_string())
        })
    })
    .await
}

/// Poll an OAuth attempt: `pending` | `complete` | `failed` | `expired`.
#[tauri::command]
pub async fn opencode_oauth_status(
    state: tauri::State<'_, AppState>,
    integration_id: String,
    attempt_id: String,
) -> Result<serde_json::Value, String> {
    with_api(&state, |api| {
        Box::pin(async move {
            api.oauth_status(&integration_id, &attempt_id)
                .await
                .map_err(|e| e.to_string())
        })
    })
    .await
}

/// Delete a saved credential.
#[tauri::command]
pub async fn opencode_delete_credential(
    state: tauri::State<'_, AppState>,
    credential_id: String,
) -> Result<(), String> {
    with_api(&state, |api| {
        Box::pin(async move {
            api.delete_credential(&credential_id)
                .await
                .map_err(|e| e.to_string())
        })
    })
    .await
}

/// Activate a saved credential (make it the one used for its integration).
#[tauri::command]
pub async fn opencode_activate_credential(
    state: tauri::State<'_, AppState>,
    credential_id: String,
) -> Result<(), String> {
    with_api(&state, |api| {
        Box::pin(async move {
            api.activate_credential(&credential_id)
                .await
                .map_err(|e| e.to_string())
        })
    })
    .await
}

/// Open a URL in the system browser (OAuth sign-in flows).
#[tauri::command]
pub fn open_url(url: String) -> Result<(), String> {
    // Only allow http(s) — this is reachable from the webview.
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err(format!("refusing to open non-http URL: {url}"));
    }
    #[cfg(windows)]
    let status = {
        let mut cmd = std::process::Command::new("cmd");
        cmd.args(["/C", "start", "", &url]);
        // The IDE must not flash a console window; `start` still launches the
        // browser normally (GUI apps are unaffected by the flag).
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        cmd.spawn()
    };
    #[cfg(target_os = "macos")]
    let status = std::process::Command::new("open").arg(&url).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let status = std::process::Command::new("xdg-open").arg(&url).spawn();

    status.map(|_| ()).map_err(|e| format!("open browser: {e}"))
}

/// Extract the payload the webview expects from a raw SSE frame.
///
/// opencode v2 frames every event as `{id, type, created, data:{...}}`;
/// the webview's contract is `{type, data}` with `data` carrying the payload
/// fields directly. Without this unwrap every field read misses by one level:
/// tool rows showed the literal "tool" (no `name`), live text never appended
/// (no `delta`), run stats stayed at zero (no `tokens`), and the session
/// filter never matched (no `sessionID`). Flat frames pass through unchanged,
/// and only one level is unwrapped so `session.tool.durable`'s own `data`
/// field survives.
fn event_payload(frame: serde_json::Value) -> serde_json::Value {
    match frame {
        serde_json::Value::Object(mut map) => match map.remove("data") {
            Some(inner) => inner,
            None => serde_json::Value::Object(map),
        },
        other => other,
    }
}

fn forward_event(app: &tauri::AppHandle, ev: ServerEvent) {
    let payload = event_payload(ev.data);
    let _ = app.emit(
        "opencode-event",
        serde_json::json!({
            "type": ev.event_type,
            "data": payload,
            "id": ev.id,
        }),
    );
}

#[cfg(test)]
mod event_frame_tests {
    use super::event_payload;
    use serde_json::json;

    #[test]
    fn unwraps_the_v2_envelope() {
        let frame = json!({
            "id": "evt_1",
            "type": "session.tool.input.started",
            "created": 1,
            "data": { "sessionID": "ses_1", "assistantMessageID": "msg_1",
                      "id": "call_1", "name": "bash" }
        });
        let payload = event_payload(frame);
        assert_eq!(payload["name"], "bash");
        assert_eq!(payload["sessionID"], "ses_1");
    }

    #[test]
    fn flat_frames_pass_through() {
        let frame = json!({ "type": "session.text.delta", "delta": "hi" });
        assert_eq!(event_payload(frame)["delta"], "hi");
    }

    #[test]
    fn unwraps_exactly_one_level() {
        // session.tool.durable carries its own `data` field inside the payload.
        let frame = json!({
            "type": "session.tool.durable",
            "data": { "sessionID": "ses_1", "data": { "k": 1 } }
        });
        let payload = event_payload(frame);
        assert_eq!(payload["sessionID"], "ses_1");
        assert_eq!(payload["data"]["k"], 1);
    }

    #[test]
    fn non_object_frames_survive() {
        assert_eq!(event_payload(json!("raw")), json!("raw"));
        assert_eq!(event_payload(json!(null)), json!(null));
    }
}
