//! Hide stray console windows created anywhere under this process.
//!
//! The IDE is a GUI app: every console we spawn deliberately is created
//! hidden (CREATE_NO_WINDOW) or attached to a ConPTY pseudoconsole. But any
//! descendant — most notably `opencode serve` and its own children, which we
//! don't control — can still ask Windows for a fresh console, which would
//! pop a terminal window over the IDE (the "stray cmd window" bug).
//!
//! A watcher thread polls the process tree and hides any *visible console
//! window* (`ConsoleWindowClass`) owned by a descendant. Filtering on the
//! window class keeps legitimate UI (file dialogs, browsers opened via
//! `open_url`, OAuth windows) untouched — those never use the console class.

#![cfg(windows)]

use std::collections::HashSet;
use std::time::Duration;

use windows_sys::core::BOOL;
use windows_sys::Win32::Foundation::{HWND, LPARAM, TRUE};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetClassNameW, GetWindowThreadProcessId, IsWindowVisible, ShowWindow, SW_HIDE,
};

/// Poll interval; fast enough that a stray window is hidden before it is
/// really perceived, slow enough to be negligible CPU-wise.
const POLL: Duration = Duration::from_millis(200);

/// Window class used by classic console windows (conhost).
const CONSOLE_CLASS: &str = "ConsoleWindowClass";

/// PIDs of every process whose ancestor chain reaches `root`.
fn descendant_pids(root: u32) -> HashSet<u32> {
    let mut parents: Vec<(u32, u32)> = Vec::new(); // (pid, ppid)
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap as isize == -1 {
            return HashSet::new();
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        if Process32FirstW(snap, &mut entry) != 0 {
            loop {
                parents.push((entry.th32ProcessID, entry.th32ParentProcessID));
                if Process32NextW(snap, &mut entry) == 0 {
                    break;
                }
            }
        }
        windows_sys::Win32::Foundation::CloseHandle(snap);
    }

    // BFS upward through parent links: everything that eventually reaches
    // `root` is part of our tree (root itself is excluded).
    let mut out = HashSet::new();
    let mut frontier: Vec<u32> = parents
        .iter()
        .filter(|(pid, ppid)| *ppid == root && *pid != root)
        .map(|(pid, _)| *pid)
        .collect();
    while let Some(pid) = frontier.pop() {
        if !out.insert(pid) {
            continue;
        }
        for (c, p) in &parents {
            if *p == pid && *c != pid {
                frontier.push(*c);
            }
        }
    }
    out
}

/// `true` when the window is a visible classic console window.
fn is_stray_console(hwnd: HWND, targets: &HashSet<u32>) -> bool {
    unsafe {
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == 0 || !targets.contains(&pid) || IsWindowVisible(hwnd) == 0 {
            return false;
        }
        let mut buf = [0u16; 64];
        let len = GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        if len == 0 {
            return false;
        }
        String::from_utf16_lossy(&buf[..len as usize]) == CONSOLE_CLASS
    }
}

unsafe extern "system" fn hide_if_stray(hwnd: HWND, lp: LPARAM) -> BOOL {
    unsafe {
        let targets = &*(lp as *const HashSet<u32>);
        if is_stray_console(hwnd, targets) {
            ShowWindow(hwnd, SW_HIDE);
        }
    }
    TRUE
}

/// One scan: hide every stray console window under this process.
fn sweep(root: u32) {
    let targets = descendant_pids(root);
    if targets.is_empty() {
        return;
    }
    unsafe {
        EnumWindows(Some(hide_if_stray), &targets as *const HashSet<u32> as LPARAM);
    }
}

/// Start the watcher (detached thread; lives for the process lifetime).
pub fn spawn_window_guard() {
    let root = std::process::id();
    std::thread::spawn(move || loop {
        sweep(root);
        std::thread::sleep(POLL);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    /// First visible stray console window owned by `targets`, as an hwnd.
    struct Find {
        targets: HashSet<u32>,
        found: isize,
    }

    unsafe extern "system" fn find_cb(hwnd: HWND, lp: LPARAM) -> BOOL {
        unsafe {
            let f = &mut *(lp as *mut Find);
            if f.found == 0 && is_stray_console(hwnd, &f.targets) {
                f.found = hwnd as isize;
            }
        }
        TRUE
    }

    fn first_stray(targets: &HashSet<u32>) -> isize {
        let mut find = Find {
            targets: targets.clone(),
            found: 0,
        };
        unsafe {
            EnumWindows(Some(find_cb), &mut find as *mut Find as LPARAM);
        }
        find.found
    }

    /// A descendant that opens a real console window must have it hidden by
    /// the sweep — this is the "stray cmd window" scenario end to end.
    #[test]
    fn sweep_hides_a_descendants_console_window() {
        let mut child = Command::new("cmd.exe");
        child.args(["/c", "ping -n 120 127.0.0.1 >nul"]);
        child.creation_flags(0x00000010); // CREATE_NEW_CONSOLE (deliberately visible)
        let child = child.spawn().expect("spawn console child");
        let root = std::process::id();

        // Always take the whole tree down: killing `cmd` alone leaves `ping`
        // attached to the console, keeping its window alive after the test.
        struct KillTree(std::process::Child);
        impl Drop for KillTree {
            fn drop(&mut self) {
                let pid = self.0.id();
                let mut kill = Command::new("taskkill");
                kill.args(["/PID", &pid.to_string(), "/T", "/F"]);
                kill.creation_flags(0x08000000); // CREATE_NO_WINDOW
                let _ = kill.output();
                let _ = self.0.wait();
            }
        }
        let _kill_tree = KillTree(child);

        // Wait for the console window to be created and shown.
        let mut hwnd = 0isize;
        for _ in 0..60 {
            std::thread::sleep(Duration::from_millis(100));
            hwnd = first_stray(&descendant_pids(root));
            if hwnd != 0 {
                break;
            }
        }

        if hwnd == 0 {
            // Some environments hand new consoles to Windows Terminal (owned
            // by WindowsTerminal.exe, not our tree) — nothing to guard here.
            eprintln!("skipped: no descendant console window in this environment");
            return;
        }

        sweep(root);

        let mut still_visible = true;
        for _ in 0..20 {
            std::thread::sleep(Duration::from_millis(50));
            if unsafe { IsWindowVisible(hwnd as HWND) } == 0 {
                still_visible = false;
                break;
            }
        }
        assert!(!still_visible, "stray console window survived the sweep");
    }
}
