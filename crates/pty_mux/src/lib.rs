//! `pty_mux` — manages multiple interactive PTY sessions.
//!
//! Design notes:
//! - One reader thread per session pushes output into a bounded ring buffer
//!   (scrollback, capped in bytes) and a condvar-guarded pending buffer.
//! - One flush thread per session coalesces output into chunks (8 KiB or
//!   16 ms, whichever first) and sends them over a **bounded** channel, so a
//!   slow consumer applies backpressure to the reader, which in turn applies
//!   backpressure to the child process instead of growing memory without
//!   bound.
//! - The child is reaped by a dedicated thread so `Exited` is always reported
//!   and no zombie processes are left behind.
//! - `Drop` for [`PtyManager`] kills every remaining child.

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::SyncSender;
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use thiserror::Error;

/// Flush when this much output is pending, regardless of time.
const FLUSH_THRESHOLD: usize = 8 * 1024;
/// …or when this much time has passed since the last flush.
const FLUSH_INTERVAL: Duration = Duration::from_millis(16);
/// Bounded event channel capacity (chunks). Blocks the flusher when full.
pub const EVENT_CHANNEL_CAPACITY: usize = 32;
/// Default scrollback cap per session (bytes).
pub const DEFAULT_SCROLLBACK_BYTES: usize = 512 * 1024;

#[derive(Debug, Error)]
pub enum PtyError {
    #[error("no such session: {0}")]
    NoSuchSession(String),
    #[error("session {0} has exited")]
    Exited(String),
    #[error("pty error: {0}")]
    Io(String),
    #[error("spawn error: {0}")]
    Spawn(String),
}

pub type PtyResult<T> = Result<T, PtyError>;

/// Events delivered to the consumer (the Tauri layer) for every session.
#[derive(Debug)]
pub enum PtyEvent {
    Output { id: String, data: Vec<u8> },
    Exited { id: String, exit_code: Option<u32> },
}

/// Options for creating a session.
#[derive(Debug, Clone)]
pub struct PtyOptions {
    /// Working directory for the child.
    pub cwd: PathBuf,
    /// Program to run; `None` means [`default_shell`].
    pub program: Option<PathBuf>,
    /// Arguments for the program.
    pub args: Vec<String>,
    /// Scrollback ring buffer cap in bytes.
    pub scrollback: usize,
    /// Initial PTY size (avoids a resize/reflow right after spawn).
    pub cols: u16,
    pub rows: u16,
}

impl Default for PtyOptions {
    fn default() -> Self {
        Self {
            cwd: std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
            program: None,
            args: Vec::new(),
            scrollback: DEFAULT_SCROLLBACK_BYTES,
            cols: 80,
            rows: 24,
        }
    }
}

/// Pick a sensible interactive shell for the current platform.
///
/// Windows: `pwsh` → `powershell` → `cmd`. Unix: `$SHELL` → `/bin/zsh` →
/// `/bin/bash` → `/bin/sh`.
pub fn default_shell() -> PathBuf {
    #[cfg(windows)]
    {
        for cand in ["pwsh.exe", "powershell.exe", "cmd.exe"] {
            if let Some(p) = find_in_path(cand) {
                return p;
            }
        }
        PathBuf::from("cmd.exe")
    }
    #[cfg(unix)]
    {
        if let Some(shell) = std::env::var_os("SHELL") {
            let p = PathBuf::from(shell);
            if is_executable(&p) {
                return p;
            }
        }
        for cand in ["/bin/zsh", "/bin/bash", "/bin/sh"] {
            let p = PathBuf::from(cand);
            if is_executable(&p) {
                return p;
            }
        }
        PathBuf::from("/bin/sh")
    }
}

#[cfg(unix)]
fn is_executable(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    p.is_file()
        && std::fs::metadata(p)
            .map(|m| m.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
}

#[cfg(windows)]
fn is_executable(p: &Path) -> bool {
    p.is_file()
}

/// Locate an executable on PATH (Windows also tries `.exe`/`.cmd`/`.bat`).
pub fn find_in_path(name: &str) -> Option<PathBuf> {
    let as_path = Path::new(name);
    if as_path.components().count() > 1 || as_path.is_absolute() {
        return is_executable(as_path).then(|| as_path.to_path_buf());
    }
    let path = std::env::var_os("PATH")?;
    // Extensions to try after the bare name. Windows needs PATHEXT-style
    // suffixes; on Unix the bare name must exist as-is.
    #[cfg(windows)]
    let exts: &[&str] = &["", ".exe", ".cmd", ".bat"];
    #[cfg(unix)]
    let exts: &[&str] = &[""];
    for dir in std::env::split_paths(&path) {
        for ext in exts {
            let candidate = dir.join(format!("{name}{ext}"));
            if is_executable(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

/// Bounded byte ring buffer used for scrollback replay.
#[derive(Debug)]
struct RingBuffer {
    cap: usize,
    buf: VecDeque<u8>,
}

impl RingBuffer {
    fn new(cap: usize) -> Self {
        Self {
            cap: cap.max(1),
            buf: VecDeque::new(),
        }
    }

    fn push(&mut self, data: &[u8]) {
        if data.len() >= self.cap {
            self.buf.clear();
            self.buf.extend(&data[data.len() - self.cap..]);
            return;
        }
        let overflow = (self.buf.len() + data.len()).saturating_sub(self.cap);
        if overflow > 0 {
            self.buf.drain(..overflow);
        }
        self.buf.extend(data);
    }

    fn snapshot(&self) -> Vec<u8> {
        self.buf.iter().copied().collect()
    }
}

/// Pending-output handoff between the reader thread and the flusher thread.
struct Pending {
    data: Vec<u8>,
    eof: bool,
}

struct Session {
    writer: Mutex<Box<dyn Write + Send>>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    /// PID of the direct child, used for process-*group* termination so that
    /// grandchildren (build tools, language servers, ...) die with the shell.
    child_pid: Option<u32>,
    scrollback: Mutex<RingBuffer>,
    pending: Mutex<Pending>,
    cond: Condvar,
    closed: AtomicBool,
    /// Set when the client explicitly detaches (`close`). The reaper then
    /// suppresses `Exited`: a client that closed the session doesn't want the
    /// event, and with session ids reused across restarts a late `Exited`
    /// could otherwise be mistaken for the *new* session's death.
    detached: AtomicBool,
    /// Last size applied to the PTY; used to skip no-op resizes.
    last_size: Mutex<(u16, u16)>,
}

impl Session {
    fn push_output(&self, data: &[u8]) {
        self.scrollback.lock().unwrap().push(data);
        let mut p = self.pending.lock().unwrap();
        p.data.extend_from_slice(data);
        drop(p);
        self.cond.notify_all();
    }

    fn signal_eof(&self) {
        self.pending.lock().unwrap().eof = true;
        self.cond.notify_all();
    }

    /// Wake the flusher without marking end-of-stream (used by the reaper
    /// after the child exits, while the reader may still be draining).
    fn wake_flusher(&self) {
        self.cond.notify_all();
    }
}

/// Registry of PTY sessions.
pub struct PtyManager {
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    events: SyncSender<PtyEvent>,
}

impl PtyManager {
    /// `events` must be a bounded channel; its receiver is drained by the
    /// consumer (Tauri event forwarder).
    pub fn new(events: SyncSender<PtyEvent>) -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            events,
        }
    }

    /// Create a new PTY session with the given id.
    pub fn create(&self, id: &str, opts: PtyOptions) -> PtyResult<()> {
        let mut map = self.sessions.lock().unwrap();
        if map.contains_key(id) {
            return Err(PtyError::Io(format!("session {id} already exists")));
        }

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: opts.rows.max(1),
                cols: opts.cols.max(2),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| PtyError::Spawn(e.to_string()))?;

        let program = opts.program.clone().unwrap_or_else(default_shell);
        let mut cmd = CommandBuilder::new(&program);
        cmd.args(&opts.args);
        cmd.cwd(&opts.cwd);
        // Explicitly inherit the environment: some platforms build the child
        // environment solely from what is set here.
        for (k, v) in std::env::vars() {
            cmd.env(k, v);
        }

        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| PtyError::Spawn(format!("{}: {e}", program.display())))?;
        // The slave end must be dropped after spawn so the reader sees EOF
        // when the child exits (portable-pty keeps conpty alive otherwise on
        // Windows; dropping is handled by scope here).
        drop(pair.slave);

        let writer = pair
            .master
            .take_writer()
            .map_err(|e| PtyError::Io(e.to_string()))?;
        let reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| PtyError::Io(e.to_string()))?;

        let session = Arc::new(Session {
            writer: Mutex::new(writer),
            master: Mutex::new(pair.master),
            killer: Mutex::new(child.clone_killer()),
            child_pid: child.process_id(),
            scrollback: Mutex::new(RingBuffer::new(opts.scrollback)),
            pending: Mutex::new(Pending {
                data: Vec::new(),
                eof: false,
            }),
            cond: Condvar::new(),
            closed: AtomicBool::new(false),
            detached: AtomicBool::new(false),
            last_size: Mutex::new((opts.cols.max(2), opts.rows.max(1))),
        });

        map.insert(id.to_string(), session.clone());
        drop(map);

        // Reader thread: PTY -> ring buffer + pending buffer.
        {
            let session = session.clone();
            let id = id.to_string();
            thread::Builder::new()
                .name(format!("pty-read-{id}"))
                .spawn(move || {
                    let mut reader = reader;
                    let mut buf = [0u8; 8192];
                    loop {
                        match reader.read(&mut buf) {
                            Ok(0) => break,
                            Ok(n) => session.push_output(&buf[..n]),
                            Err(_) => break,
                        }
                    }
                    session.signal_eof();
                })
                .expect("spawn pty reader thread");
        }

        // Flusher thread: coalesce pending output into bounded chunks.
        // Signals `flush_done_tx` when it exits so the reaper can guarantee
        // `Exited` is delivered *after* all remaining output.
        let (flush_done_tx, flush_done_rx) = std::sync::mpsc::channel::<()>();
        {
            let session = session.clone();
            let id = id.to_string();
            let events = self.events.clone();
            thread::Builder::new()
                .name(format!("pty-flush-{id}"))
                .spawn(move || {
                    let mut last_flush = Instant::now();
                    loop {
                        let chunk = {
                            let mut guard = session.pending.lock().unwrap();
                            loop {
                                if guard.eof && guard.data.is_empty() {
                                    break None;
                                }
                                if guard.data.len() >= FLUSH_THRESHOLD {
                                    break Some(std::mem::take(&mut guard.data));
                                }
                                if guard.data.is_empty() {
                                    guard = session.cond.wait(guard).unwrap();
                                    continue;
                                }
                                let remaining = FLUSH_INTERVAL
                                    .saturating_sub(last_flush.elapsed());
                                let (g, _) = session
                                    .cond
                                    .wait_timeout(guard, remaining)
                                    .unwrap();
                                guard = g;
                                if last_flush.elapsed() >= FLUSH_INTERVAL {
                                    break Some(std::mem::take(&mut guard.data));
                                }
                            }
                        };
                        match chunk {
                            None => break, // EOF and fully flushed
                            Some(data) if data.is_empty() => continue,
                            Some(data) => {
                                last_flush = Instant::now();
                                if events
                                    .send(PtyEvent::Output {
                                        id: id.clone(),
                                        data,
                                    })
                                    .is_err()
                                {
                                    break; // consumer is gone
                                }
                            }
                        }
                    }
                    let _ = flush_done_tx.send(());
                })
                .expect("spawn pty flush thread");
        }

        // Reaper thread: wait for the child, report exit, never leave zombies.
        {
            let session = session.clone();
            let id = id.to_string();
            let events = self.events.clone();
            thread::Builder::new()
                .name(format!("pty-wait-{id}"))
                .spawn(move || {
                    let exit_code = child.wait().ok().map(|s| s.exit_code());
                    // Wake the flusher, then wait (bounded) for it to drain
                    // and for the reader to hit EOF, so `Exited` is strictly
                    // ordered after every `Output` event.
                    session.wake_flusher();
                    let _ = flush_done_rx.recv_timeout(Duration::from_secs(5));
                    // An explicitly detached client (`close`) already knows
                    // the session is gone — and since ids are reused across
                    // tab restarts, emitting here could kill the *new*
                    // session's UI. Only report natural/killed exits.
                    if !session.detached.load(Ordering::SeqCst) {
                        let _ = events.send(PtyEvent::Exited { id, exit_code });
                    }
                })
                .expect("spawn pty reaper thread");
        }

        Ok(())
    }

    fn with_session<T>(&self, id: &str, f: impl FnOnce(&Session) -> T) -> PtyResult<T> {
        let map = self.sessions.lock().unwrap();
        let session = map.get(id).cloned().ok_or_else(|| PtyError::NoSuchSession(id.to_string()))?;
        drop(map);
        Ok(f(&session))
    }

    /// Write stdin data to the session.
    pub fn write(&self, id: &str, data: &[u8]) -> PtyResult<()> {
        self.with_session(id, |s| {
            if s.closed.load(Ordering::Relaxed) {
                return Err(PtyError::Exited(id.to_string()));
            }
            let mut w = s.writer.lock().unwrap();
            w.write_all(data).and_then(|_| w.flush()).map_err(|e| {
                if s.closed.load(Ordering::Relaxed) {
                    PtyError::Exited(id.to_string())
                } else {
                    PtyError::Io(e.to_string())
                }
            })
        })?
    }

    /// Resize the PTY. Identical sizes are ignored (cheap debounce); the UI
    /// should additionally debounce rapid resize events before calling this.
    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> PtyResult<()> {
        self.with_session(id, |s| {
            let cols = cols.max(2);
            let rows = rows.max(1);
            // Skip no-op resizes: ConPTY resizes cause the shell to repaint
            // (visible as duplicated prompts), so never send a redundant one.
            {
                let last = s.last_size.lock().unwrap();
                if *last == (cols, rows) {
                    return Ok(());
                }
            }
            let size = PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            };
            s.master
                .lock()
                .unwrap()
                .resize(size)
                .map_err(|e| PtyError::Io(e.to_string()))?;
            *s.last_size.lock().unwrap() = (cols, rows);
            Ok(())
        })?
    }

    /// Forcefully terminate the child **process group/tree**.
    ///
    /// Unix: the child called `setsid()` (session leader), so signaling the
    /// negative pid kills the whole group. Windows: `taskkill /T` walks the
    /// process tree. portable-pty's direct `kill()` is kept as a fallback;
    /// its Windows implementation can return a stale error even on success,
    /// so all errors here are best-effort (the reaper still reports `Exited`).
    pub fn kill(&self, id: &str) -> PtyResult<()> {
        self.with_session(id, |s| {
            s.closed.store(true, Ordering::Relaxed);
            s.signal_eof();
            terminate_tree(&s.killer, s.child_pid);
            Ok(())
        })?
    }

    /// Replay the capped scrollback for (re)attaching clients.
    pub fn snapshot(&self, id: &str) -> PtyResult<Vec<u8>> {
        self.with_session(id, |s| s.scrollback.lock().unwrap().snapshot())
    }

    /// Detach a session: kill the child and remove it from the registry.
    ///
    /// Marks the session *detached* first so the reaper suppresses `Exited`
    /// — the caller initiated the teardown and may already have started a
    /// replacement session under the same id.
    pub fn close(&self, id: &str) {
        let mut map = self.sessions.lock().unwrap();
        if let Some(s) = map.get(id) {
            s.detached.store(true, Ordering::SeqCst);
            s.closed.store(true, Ordering::Relaxed);
            let _ = s.killer.lock().unwrap().kill();
        }
        map.remove(id);
    }

    /// Session ids currently registered.
    pub fn ids(&self) -> Vec<String> {
        self.sessions.lock().unwrap().keys().cloned().collect()
    }
}

impl Drop for PtyManager {
    fn drop(&mut self) {
        let mut map = self.sessions.lock().unwrap();
        for s in map.values() {
            s.closed.store(true, Ordering::Relaxed);
            terminate_tree(&s.killer, s.child_pid);
        }
        map.clear();
    }
}

/// Kill the child and everything it spawned. Best-effort by design: the
/// reaper thread is the source of truth for the exit event.
fn terminate_tree(killer: &Mutex<Box<dyn ChildKiller + Send + Sync>>, pid: Option<u32>) {
    #[cfg(unix)]
    if let Some(pid) = pid {
        // Child is a session leader (setsid in portable-pty), so -pid targets
        // its whole process group.
        unsafe {
            libc::kill(-(pid as i32), libc::SIGKILL);
        }
    }
    #[cfg(windows)]
    if let Some(pid) = pid {
        // /T = kill child processes too, /F = force. CREATE_NO_WINDOW keeps
        // the cleanup helper from flashing a console window over the IDE.
        let mut kill = std::process::Command::new("taskkill");
        kill.args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        kill.creation_flags(0x08000000); // CREATE_NO_WINDOW
        let _ = kill.status();
    }
    let _ = killer.lock().unwrap().kill();
}
