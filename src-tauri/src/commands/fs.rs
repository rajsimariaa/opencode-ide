//! Tauri commands for workspace selection, file tree/content, git status,
//! and the file watcher.

use std::path::PathBuf;

use tauri::Emitter;

use crate::state::AppState;

/// Native folder picker for the workspace root.
#[tauri::command]
pub async fn pick_workspace() -> Result<Option<String>, String> {
    let picked = rfd::AsyncFileDialog::new()
        .set_title("Open Workspace Folder")
        .pick_folder()
        .await;
    Ok(picked.map(|d| d.path().to_string_lossy().into_owned()))
}

/// Full workspace file tree (gitignore-aware). Re-fetched after `fs-event`s
/// that create/remove entries; the frontend diffs by path.
#[tauri::command]
pub fn fs_tree(state: tauri::State<'_, AppState>) -> Result<Vec<fs_git::FileNode>, String> {
    let root = state.workspace_root()?;
    fs_git::read_tree(&root).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn fs_read(state: tauri::State<'_, AppState>, path: String) -> Result<fs_git::FileContent, String> {
    let root = state.workspace_root()?;
    fs_git::read_file(&root, &path).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn fs_write(
    state: tauri::State<'_, AppState>,
    path: String,
    content: String,
) -> Result<(), String> {
    let root = state.workspace_root()?;
    fs_git::write_file(&root, &path, &content).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn git_status(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<fs_git::GitStatusEntry>, String> {
    let root = state.workspace_root()?;
    fs_git::status(&root).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn git_diff(
    state: tauri::State<'_, AppState>,
    path: String,
    staged: bool,
) -> Result<fs_git::FileDiff, String> {
    let root = state.workspace_root()?;
    fs_git::diff_file(&root, &path, staged).map_err(|e| e.to_string())
}

/// Open a workspace: set the root, (re)start the file watcher.
#[tauri::command]
pub fn workspace_open(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    root: String,
) -> Result<(), String> {
    let path = PathBuf::from(&root);
    if !path.is_dir() {
        return Err(format!("not a directory: {root}"));
    }
    let path = dunce::canonicalize(&path).map_err(|e| e.to_string())?;

    // Replace any previous watcher (dropping stops the old thread).
    let handle = fs_git::spawn_watcher(path.clone(), {
        let app = app.clone();
        move |ev: fs_git::FsEvent| {
            let _ = app.emit("fs-event", &ev);
        }
    })
    .map_err(|e| e.to_string())?;

    let mut slot = state.watcher.lock().unwrap();
    *slot = Some(handle);
    *state.root.lock().unwrap() = Some(path);
    Ok(())
}

/// Close the workspace (stops the watcher).
#[tauri::command]
pub fn workspace_close(state: tauri::State<'_, AppState>) -> Result<(), String> {
    *state.root.lock().unwrap() = None;
    *state.watcher.lock().unwrap() = None;
    Ok(())
}
