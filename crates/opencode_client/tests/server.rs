//! Integration tests against the real `opencode` binary (skipped when it is
//! not installed).

use std::time::Duration;

use opencode_client::binary;
#[cfg(windows)]
use std::os::windows::process::CommandExt;

/// True when a runnable `opencode` is actually present.
///
/// `binary::resolve()` never fails on Windows (its last resort is
/// `cmd.exe /C opencode`, resolved at spawn time), so probing with
/// `--version` is the only reliable check — CI runners don't have the CLI
/// and must skip these tests.
fn opencode_available() -> bool {
    let Ok(resolved) = binary::resolve() else {
        return false;
    };
    let mut cmd = std::process::Command::new(&resolved.program);
    cmd.args(&resolved.prefix_args)
        .arg("--version")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    // Don't flash console windows while probing during `cargo test`.
    #[cfg(windows)]
    cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    cmd.status().map(|s| s.success()).unwrap_or(false)
}

/// Spawn -> ready -> list/create session -> clean shutdown, asserting the
/// process is really gone afterwards.
#[tokio::test]
async fn spawn_list_and_clean_shutdown() {
    if !opencode_available() {
        eprintln!("skipped: opencode binary not found");
        return;
    }
    let dir = tempfile::tempdir().expect("tempdir");
    let mut server = opencode_client::OpenCodeServer::spawn(dir.path())
        .await
        .expect("spawn server");

    // Readiness implies /api/info works.
    let info = server.api().info().await.expect("info");
    assert!(info.get("version").is_some(), "info: {info}");

    // Session listing works and is scoped to the workspace directory.
    let sessions = server.api().list_sessions().await.expect("list");
    eprintln!("sessions in workspace: {}", sessions.len());

    // Create a session in this directory.
    let session = server.api().create_session().await.expect("create");
    assert!(session.id.starts_with("ses_"), "session id: {}", session.id);
    let sessions = server.api().list_sessions().await.expect("list again");
    assert!(
        sessions.iter().any(|s| s.id == session.id),
        "created session must be listed"
    );

    // Event stream delivered at least a server.connected event.
    let ev = tokio::time::timeout(Duration::from_secs(10), server.recv_event())
        .await
        .expect("event timeout")
        .expect("event channel closed");
    assert!(!ev.event_type.is_empty(), "event: {ev:?}");

    let pid = server.pid();
    server.shutdown().await;

    // No orphan: the pid must be dead.
    #[cfg(windows)]
    {
        let out = std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}")])
            .output()
            .expect("tasklist");
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(
            !text.contains(&pid.to_string()) || text.contains("INFO:"),
            "process {pid} still alive after shutdown:\n{text}"
        );
    }
    #[cfg(unix)]
    {
        let alive = unsafe { libc::kill(pid as i32, 0) } == 0;
        assert!(!alive, "process {pid} still alive after shutdown");
    }
}

/// Prompt round-trip: send a message, expect streamed text events.
#[tokio::test]
#[ignore = "requires model credentials; run with --ignored"]
async fn prompt_streams_text() {
    if !opencode_available() {
        eprintln!("skipped: opencode binary not found");
        return;
    }
    let dir = tempfile::tempdir().expect("tempdir");
    let mut server = opencode_client::OpenCodeServer::spawn(dir.path())
        .await
        .expect("spawn");
    let session = server.api().create_session().await.expect("create");
    server
        .api()
        .prompt(&session.id, "Reply with exactly: PONG")
        .await
        .expect("prompt");

    let mut got_text = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    while tokio::time::Instant::now() < deadline {
        let ev = tokio::time::timeout(Duration::from_secs(30), server.recv_event())
            .await
            .expect("event timeout")
            .expect("channel closed");
        if ev.event_type == "session.text.ended" {
            let text = ev.data["data"]["text"].as_str().unwrap_or("");
            assert!(text.contains("PONG"), "assistant said: {text}");
            got_text = true;
            break;
        }
        if ev.event_type == "session.text.delta" {
            got_text = true;
        }
    }
    assert!(got_text, "no text events received");
    server.shutdown().await;
}
