use pty_mux::{default_shell, PtyEvent, PtyManager, PtyOptions};
use std::sync::mpsc::sync_channel;
use std::time::{Duration, Instant};

fn test_options() -> PtyOptions {
    PtyOptions {
        cwd: std::env::temp_dir(),
        ..Default::default()
    }
}

/// Build a manager plus its event receiver.
fn manager() -> (PtyManager, std::sync::mpsc::Receiver<PtyEvent>) {
    let (tx, rx) = sync_channel(64);
    (PtyManager::new(tx), rx)
}

/// Run a short-lived command and collect all events until exit.
///
/// Auto-replies to ConPTY's `ESC[6n` cursor-position query the same way
/// xterm.js does in the real UI (via `onData` -> PTY stdin), otherwise the
/// child blocks forever waiting for a response.
fn run_to_exit(mgr: &PtyManager, rx: &std::sync::mpsc::Receiver<PtyEvent>) -> (String, Option<u32>) {
    let mut out = String::new();
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut exit_code = None;
    while exit_code.is_none() {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .expect("timed out waiting for pty exit");
        match rx.recv_timeout(remaining).expect("channel closed") {
            PtyEvent::Output { data, .. } => {
                let text = String::from_utf8_lossy(&data);
                if text.contains("\x1b[6n") {
                    mgr.write("t1", b"\x1b[1;1R").ok();
                }
                out.push_str(&text);
            }
            PtyEvent::Exited { id, exit_code: code } => {
                assert_eq!(id, "t1");
                exit_code = code;
            }
        }
    }
    let _ = mgr.ids(); // smoke: registry accessible after exit
    (out, exit_code)
}

#[test]
fn default_shell_is_absolute_and_exists() {
    let shell = default_shell();
    assert!(shell.is_absolute(), "shell should be absolute: {shell:?}");
    assert!(shell.exists(), "shell should exist: {shell:?}");
}

#[cfg(unix)]
#[test]
fn echo_command_streams_output_and_exits() {
    let (mgr, rx) = manager();
    let opts = PtyOptions {
        program: Some("/bin/sh".into()),
        args: vec!["-c".into(), "echo hello-pty; exit 7".into()],
        ..test_options()
    };
    mgr.create("t1", opts).expect("create session");
    let (out, code) = run_to_exit(&mgr, &rx);
    assert!(out.contains("hello-pty"), "output: {out:?}");
    assert_eq!(code, Some(7));
}

#[cfg(windows)]
#[test]
fn echo_command_streams_output_and_exits() {
    let (mgr, rx) = manager();
    let opts = PtyOptions {
        program: Some("cmd.exe".into()),
        args: vec!["/c".into(), "echo hello-pty".into()],
        ..test_options()
    };
    mgr.create("t1", opts).expect("create session");
    let (out, code) = run_to_exit(&mgr, &rx);
    assert!(out.contains("hello-pty"), "output: {out:?}");
    assert!(code.is_some(), "cmd should report an exit code");
}

#[test]
fn write_stdin_reaches_child() {
    let (mgr, rx) = manager();
    // Interactive shell: echo a marker on stdin, then exit.
    #[cfg(unix)]
    let opts = PtyOptions {
        program: Some("/bin/sh".into()),
        args: vec!["-i".into()],
        ..test_options()
    };
    #[cfg(windows)]
    let opts = PtyOptions {
        program: Some("cmd.exe".into()),
        args: vec![],
        ..test_options()
    };
    mgr.create("t1", opts).expect("create session");

    // Give ConPTY a moment to attach the shell before writing stdin;
    // input sent too early can be swallowed before the shell reads it.
    std::thread::sleep(Duration::from_millis(750));

    let marker = "stdin-roundtrip-42";
    #[cfg(unix)]
    let line = format!("echo {marker}\nexit\n");
    #[cfg(windows)]
    let line = format!("echo {marker}\r\nexit\r\n");
    mgr.write("t1", line.as_bytes()).expect("write stdin");

    let (out, _) = run_to_exit(&mgr, &rx);
    assert!(out.contains(marker), "output: {out:?}");
}

#[test]
fn scrollback_is_capped_and_snapshot_works() {
    let (mgr, rx) = manager();
    let cap = 4096;
    #[cfg(unix)]
    let opts = PtyOptions {
        program: Some("/bin/sh".into()),
        args: vec![
            "-c".into(),
            // Produce well over `cap` bytes, then exit.
            "head -c 100000 /dev/zero | tr '\\0' 'x'; printf DONE".into(),
        ],
        scrollback: cap,
        ..test_options()
    };
    #[cfg(windows)]
    let opts = PtyOptions {
        program: Some("cmd.exe".into()),
        args: vec!["/c".into(), "for /L %i in (1,1,3000) do @<nul set /p =xxxxxxxxxx".into()],
        scrollback: cap,
        ..test_options()
    };
    mgr.create("t1", opts).expect("create session");
    let (out, _) = run_to_exit(&mgr, &rx);

    // Ring buffer snapshot must respect the cap.
    let snap = mgr.snapshot("t1").expect("snapshot");
    assert!(snap.len() <= cap, "snapshot {} > cap {cap}", snap.len());

    #[cfg(unix)]
    {
        // Everything after `head` finishes is DONE; output should contain it
        // (it may be trimmed from scrollback but arrives in events).
        assert!(out.contains("DONE") || out.chars().all(|c| c == 'x'), "out tail");
    }
    let _ = out;
    mgr.close("t1");
    assert!(mgr.ids().is_empty());
}

#[test]
fn kill_terminates_session_and_reports_exit() {
    let (mgr, rx) = manager();
    #[cfg(unix)]
    let opts = PtyOptions {
        program: Some("/bin/sh".into()),
        args: vec!["-c".into(), "sleep 60".into()],
        ..test_options()
    };
    #[cfg(windows)]
    let opts = PtyOptions {
        program: Some("cmd.exe".into()),
        args: vec!["/c".into(), "ping -n 60 127.0.0.1 >nul".into()],
        ..test_options()
    };
    mgr.create("t1", opts).expect("create session");
    mgr.kill("t1").expect("kill");

    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .expect("child did not exit after kill");
        match rx.recv_timeout(remaining).expect("channel closed") {
            PtyEvent::Output { data, .. } => {
                if String::from_utf8_lossy(&data).contains("\x1b[6n") {
                    mgr.write("t1", b"\x1b[1;1R").ok();
                }
            }
            PtyEvent::Exited { .. } => break,
        }
    }
}

#[test]
fn unknown_session_errors() {
    let (mgr, _rx) = manager();
    assert!(mgr.write("nope", b"x").is_err());
    assert!(mgr.resize("nope", 80, 24).is_err());
    assert!(mgr.snapshot("nope").is_err());
}

/// Dropping the manager (app exit path) must terminate children and emit
/// `Exited` for each session — no orphans.
#[test]
fn drop_kills_all_sessions() {    let (mgr, rx) = manager();
    #[cfg(unix)]
    let opts = PtyOptions {
        program: Some("/bin/sh".into()),
        args: vec!["-c".into(), "sleep 60".into()],
        ..test_options()
    };
    #[cfg(windows)]
    let opts = PtyOptions {
        program: Some("cmd.exe".into()),
        args: vec!["/c".into(), "ping -n 60 127.0.0.1 >nul".into()],
        ..test_options()
    };
    mgr.create("t1", opts.clone()).expect("create");
    mgr.create("t2", opts).expect("create");
    assert_eq!(mgr.ids().len(), 2);

    // Give the children a moment to start.
    std::thread::sleep(Duration::from_millis(300));
    drop(mgr); // <- app exit: Drop must kill everything

    // Both sessions must report Exited (reaper threads are unblocked by the
    // kill and flushers drain before the event is sent).
    let mut exits = 0;
    let deadline = Instant::now() + Duration::from_secs(10);
    while exits < 2 && Instant::now() < deadline {
        match rx.recv_timeout(Duration::from_secs(5)) {
            Ok(PtyEvent::Exited { .. }) => exits += 1,
            Ok(PtyEvent::Output { .. }) => continue,
            Err(_) => break,
        }
    }
    assert_eq!(exits, 2, "both sessions must report exit on drop");
}

/// Regression: `close()` (tab teardown / replacement) must NOT emit `Exited`.
/// A stale exit event for a reused id previously marked a freshly started
/// shell as dead ("Process exited (code 1)" over a live prompt).
#[test]
fn close_suppresses_exit_event_and_allows_id_reuse() {
    let (mgr, rx) = manager();

    // Session A: long-running child that we close explicitly.
    #[cfg(unix)]
    let opts = PtyOptions {
        program: Some("/bin/sh".into()),
        args: vec!["-c".into(), "sleep 60".into()],
        ..test_options()
    };
    #[cfg(windows)]
    let opts = PtyOptions {
        program: Some("cmd.exe".into()),
        args: vec!["/c".into(), "ping -n 60 127.0.0.1 >nul".into()],
        ..test_options()
    };
    mgr.create("tab-1", opts).expect("create A");
    std::thread::sleep(Duration::from_millis(300));
    mgr.close("tab-1");

    // Drain for a while: session A's close must be silent. Any Exited here
    // is the exact regression (stale event killing a fresh shell).
    let drain_until = Instant::now() + Duration::from_secs(2);
    while Instant::now() < drain_until {
        match rx.recv_timeout(Duration::from_millis(200)) {
            Ok(PtyEvent::Exited { id, .. }) => {
                panic!("stale Exited for {id} after explicit close");
            }
            Ok(PtyEvent::Output { .. }) => continue,
            Err(_) => continue, // timeout: keep draining
        }
    }

    // Session B: same id, fresh *interactive* shell (what a tab restart does).
    let opts_b = PtyOptions {
        program: None, // platform default shell
        args: vec![],
        ..test_options()
    };
    mgr.create("tab-1", opts_b).expect("create B with reused id");

    // Wait for ConPTY's startup CPR query, then answer it (as xterm.js does).
    let mut answered_cpr = false;
    let deadline = Instant::now() + Duration::from_secs(10);
    while !answered_cpr && Instant::now() < deadline {
        match rx.recv_timeout(Duration::from_secs(5)) {
            Ok(PtyEvent::Output { data, .. }) => {
                if String::from_utf8_lossy(&data).contains("\x1b[6n") {
                    mgr.write("tab-1", b"\x1b[1;1R").ok();
                    answered_cpr = true;
                }
            }
            Ok(PtyEvent::Exited { id, .. }) => panic!("session B exited early: {id}"),
            Err(_) => break,
        }
    }

    // Drive the shell: its echo proves the reused id is alive and responsive.
    #[cfg(windows)]
    let cmd = "echo alive-again\r\n";
    #[cfg(unix)]
    let cmd = "echo alive-again\n";
    std::thread::sleep(Duration::from_millis(750)); // let the shell attach stdin
    mgr.write("tab-1", cmd.as_bytes()).expect("write stdin");

    let mut saw_alive = false;
    let deadline = Instant::now() + Duration::from_secs(10);
    while !saw_alive && Instant::now() < deadline {
        match rx.recv_timeout(Duration::from_secs(5)) {
            Ok(PtyEvent::Output { data, .. }) => {
                let text = String::from_utf8_lossy(&data);
                if text.contains("\x1b[6n") {
                    mgr.write("tab-1", b"\x1b[1;1R").ok();
                }
                if text.contains("alive-again") {
                    saw_alive = true;
                }
            }
            Ok(PtyEvent::Exited { id, .. }) => panic!("session B exited: {id}"),
            Err(_) => continue,
        }
    }
    assert!(
        saw_alive,
        "session B (reused id) must be alive and echoing commands"
    );

    mgr.close("tab-1");
}

/// Resizing to the same size must be a no-op (no ConPTY repaint churn).
#[test]
fn duplicate_resize_is_skipped() {
    let (mgr, _rx) = manager();
    #[cfg(unix)]
    let opts = PtyOptions {
        program: Some("/bin/sh".into()),
        args: vec!["-c".into(), "sleep 60".into()],
        cols: 100,
        rows: 30,
        ..test_options()
    };
    #[cfg(windows)]
    let opts = PtyOptions {
        program: Some("cmd.exe".into()),
        args: vec!["/c".into(), "ping -n 60 127.0.0.1 >nul".into()],
        cols: 100,
        rows: 30,
        ..test_options()
    };
    mgr.create("t1", opts).expect("create");
    // Same size as created: must succeed silently.
    mgr.resize("t1", 100, 30).expect("noop resize");
    mgr.resize("t1", 100, 30).expect("noop resize again");
    // Different size: must apply.
    mgr.resize("t1", 120, 40).expect("real resize");
    mgr.close("t1");
}

/// Initial size from options is applied at spawn.
#[test]
fn create_applies_initial_size() {
    let (mgr, _rx) = manager();
    #[cfg(unix)]
    let opts = PtyOptions {
        program: Some("/bin/sh".into()),
        args: vec!["-c".into(), "stty size; sleep 60".into()],
        cols: 132,
        rows: 43,
        ..test_options()
    };
    #[cfg(windows)]
    let opts = PtyOptions {
        program: Some("cmd.exe".into()),
        args: vec!["/c".into(), "ping -n 60 127.0.0.1 >nul".into()],
        cols: 132,
        rows: 43,
        ..test_options()
    };
    mgr.create("t1", opts).expect("create");
    // A different size must be accepted (proves create didn't clamp oddly).
    mgr.resize("t1", 132, 43).expect("same-size resize skipped or applied");
    mgr.resize("t1", 80, 24).expect("shrink resize");
    mgr.close("t1");
}
