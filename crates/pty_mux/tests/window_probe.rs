//! Regression probe: PTY sessions must never surface a console window.
//!
//! The app spawns an interactive `default_shell()` per terminal tab (a GUI
//! process with no console of its own) and tears sessions down/re-creates
//! them whenever the workspace folder changes. If any of that path creates a
//! visible top-level window, a stray terminal pops up over the IDE — so this
//! test drives that exact sequence and inspects the desktop's window list.

#![cfg(windows)]

use pty_mux::{PtyEvent, PtyManager, PtyOptions};
use std::os::windows::process::CommandExt;
use std::process::Command;
use std::sync::mpsc::sync_channel;
use std::time::{Duration, Instant};

/// Titles of all visible top-level windows (via a hidden PowerShell helper —
/// the helper itself must not create a window, hence CREATE_NO_WINDOW).
fn visible_windows() -> Vec<String> {
    const ENUM: &str = r#"
Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class ProbeWinEnum {
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc f, IntPtr l);
  [DllImport("user32.dll")] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  delegate bool EnumWindowsProc(IntPtr h, IntPtr l);
  public static List<string> L() {
    var r = new List<string>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var s = new StringBuilder(512);
      GetWindowText(h, s, 512);
      if (s.Length > 0) r.Add(s.ToString());
      return true;
    }, IntPtr.Zero);
    return r;
  }
}
"@
[ProbeWinEnum]::L() | ForEach-Object { $_ }
"#;
    let mut cmd = Command::new("powershell.exe");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", ENUM]);
    cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    let out = cmd.output().expect("window enumerator should run");
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(str::to_string)
        .collect()
}

/// Shell-ish window titles that must never appear.
fn is_shell_window(title: &str) -> bool {
    let t = title.to_lowercase();
    t.contains("system32\\cmd")
        || t.contains("system32\\windowspowershell")
        || t.contains("powershell.exe")
        || t.contains("pwsh.exe")
        || t.contains("conhost")
        || t.contains("\\cmd.exe")
}

/// Drain PTY output for up to `secs`, answering ConPTY's cursor query the
/// way xterm.js does; returns whether the shell echoed `marker`.
fn drain_for(
    mgr: &PtyManager,
    rx: &std::sync::mpsc::Receiver<PtyEvent>,
    id: &str,
    marker: &str,
    secs: u64,
) -> bool {
    let deadline = Instant::now() + Duration::from_secs(secs);
    loop {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            return false;
        };
        match rx.recv_timeout(remaining) {
            Ok(PtyEvent::Output { data, .. }) => {
                let text = String::from_utf8_lossy(&data);
                if text.contains("\x1b[6n") {
                    mgr.write(id, b"\x1b[1;1R").ok();
                }
                if text.contains(marker) {
                    return true;
                }
            }
            Ok(_) => continue, // resize/exit events during the probe
            Err(_) => return false,
        }
    }
}

#[test]
fn interactive_shell_sessions_never_show_a_window() {
    let (tx, rx) = sync_channel(64);
    let mgr = PtyManager::new(tx);

    let baseline = visible_windows();
    // Note (don't fail): another test may have left a console window around;
    // the per-round comparisons below still catch windows *we* create.
    let pre_existing: Vec<&String> = baseline
        .iter()
        .filter(|w| is_shell_window(w))
        .collect();
    if !pre_existing.is_empty() {
        eprintln!("note: shell windows already present at start: {pre_existing:?}");
    }

    // Three rounds mimic open-folder -> close-folder -> open-folder: each
    // round spawns an interactive shell (the app passes program: None so
    // `default_shell()` picks pwsh/powershell/cmd), uses it, then kills and
    // re-creates the session while the previous one tears down.
    for round in 0..3 {
        let id = format!("probe-{round}");
        let opts = PtyOptions {
            cwd: std::env::temp_dir(),
            cols: 120,
            rows: 30,
            ..Default::default()
        };
        mgr.create(&id, opts).expect("create session");

        mgr.write(&id, b"echo probe-alive\r").ok();
        assert!(
            drain_for(&mgr, &rx, &id, "probe-alive", 8),
            "shell did not echo in round {round}"
        );

        // Folder-open simulation: tear the session down (kill tree) while a
        // fresh one is about to be created.
        mgr.kill(&id).ok();
        mgr.close(&id);

        // Drain until the exit event so the old console host is fully gone
        // before we inspect the desktop.
        let deadline = Instant::now() + Duration::from_secs(10);
        while let Some(remaining) = deadline.checked_duration_since(Instant::now()) {
            match rx.recv_timeout(remaining) {
                Ok(PtyEvent::Output { data, .. }) => {
                    let text = String::from_utf8_lossy(&data);
                    if text.contains("\x1b[6n") {
                        mgr.write(&id, b"\x1b[1;1R").ok();
                    }
                }
                Ok(PtyEvent::Exited { .. }) => break,
                Err(_) => break,
            }
        }

        for title in visible_windows() {
            if baseline.iter().any(|b| b == &title) {
                continue;
            }
            assert!(
                !is_shell_window(&title),
                "round {round} left a visible shell window: {title:?}"
            );
        }
    }
}
