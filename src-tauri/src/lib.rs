pub mod commands;
pub mod state;
#[cfg(windows)]
mod window_guard;

use std::sync::Arc;

use tauri::Manager;

#[tauri::command]
fn app_info() -> String {
    format!(
        "opencode-ide {} ({})",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS
    )
}

pub fn run() {
    // Bounded channel: PTY output backpressure starts here.
    let (pty_tx, pty_rx) = std::sync::mpsc::sync_channel(pty_mux::EVENT_CHANNEL_CAPACITY);
    let pty = Arc::new(pty_mux::PtyManager::new(pty_tx));
    let state = state::AppState::new(pty);

    // Never let a descendant's console pop up over the IDE (see module docs).
    #[cfg(windows)]
    window_guard::spawn_window_guard();

    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(state)
        .invoke_handler(tauri::generate_handler![
            app_info,
            commands::pty::pty_create,
            commands::pty::pty_write,
            commands::pty::pty_resize,
            commands::pty::pty_kill,
            commands::pty::pty_close,
            commands::pty::pty_snapshot,
            commands::pty::pty_list,
            commands::fs::pick_workspace,
            commands::fs::workspace_open,
            commands::fs::workspace_close,
            commands::fs::fs_tree,
            commands::fs::fs_read,
            commands::fs::fs_write,
            commands::fs::git_status,
            commands::fs::git_diff,
            commands::opencode::opencode_start,
            commands::opencode::opencode_stop,
            commands::opencode::opencode_status,
            commands::opencode::opencode_sessions,
            commands::opencode::opencode_session_create,
            commands::opencode::opencode_agents,
            commands::opencode::opencode_messages,
            commands::opencode::opencode_prompt,
            commands::opencode::opencode_interrupt,
            commands::opencode::opencode_permissions,
            commands::opencode::opencode_permission_reply,
            commands::attach::pick_files,
            commands::attach::read_attachment,
            commands::opencode::opencode_models,
            commands::opencode::opencode_default_model,
            commands::opencode::opencode_set_model,
            commands::opencode::opencode_delete_session,
            commands::opencode::opencode_integrations,
            commands::opencode::opencode_credentials,
            commands::opencode::opencode_connect_key,
            commands::opencode::opencode_oauth_begin,
            commands::opencode::opencode_oauth_status,
            commands::opencode::opencode_delete_credential,
            commands::opencode::opencode_activate_credential,
            commands::opencode::open_url,
        ])
        .setup(move |app| {
            // Forward PTY events to the webview for the lifetime of the app.
            commands::pty::spawn_pty_forwarder(app.handle().clone(), pty_rx);
            let _ = app.get_webview_window("main");
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|app, event| {
            // Guarantee no orphaned child processes (opencode serve) when the
            // window closes or the app exits. PTY children are cleaned up by
            // `PtyManager::drop` when the managed state is torn down.
            if let tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit = event {
                let state = app.state::<state::AppState>();
                let opencode = state.opencode.clone();
                let stop = state.opencode_event_stop.clone();
                // Run async shutdown on the runtime and block briefly so the
                // whole process tree is gone before we exit.
                let handle = tauri::async_runtime::spawn(async move {
                    if let Some(flag) = stop.lock().unwrap().take() {
                        flag.store(false, std::sync::atomic::Ordering::SeqCst);
                    }
                    let mut guard = opencode.lock().await;
                    if let Some(mut server) = guard.take() {
                        server.shutdown().await;
                    }
                });
                let _ = tauri::async_runtime::block_on(handle);
            }
        });
}
