//! Process lifecycle for `opencode serve`: spawn bound to loopback, wait for
//! readiness, stream events, and terminate the whole process tree on
//! shutdown (no orphaned children).

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use tokio::sync::mpsc;

use crate::api::ApiClient;
use crate::binary;
use crate::error::{ClientError, ClientResult};
use crate::events::{stream_events, ServerEvent};

const READY_TIMEOUT: Duration = Duration::from_secs(20);
const READY_POLL: Duration = Duration::from_millis(200);
/// Grace period for a voluntary exit before we force-kill the tree.
const STOP_GRACE: Duration = Duration::from_secs(3);

/// Lifecycle state reported to the UI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServerStatus {
    Starting,
    Running,
    /// Unexpected exit; carries the exit code if known.
    Exited(Option<i32>),
    Stopped,
}

pub struct OpenCodeServer {
    api: ApiClient,
    child: Arc<tokio::sync::Mutex<Child>>,
    pid: u32,
    /// Flipped to false to stop the SSE task and any pending waits.
    running: Arc<AtomicBool>,
    status: tokio::sync::watch::Sender<ServerStatus>,
    tasks: Vec<tokio::task::JoinHandle<()>>,
    /// Completes with the child's exit code when it terminates.
    exit_task: Option<tokio::task::JoinHandle<Option<i32>>>,
    /// Receives streamed events until handed to a forwarder task.
    event_rx: Option<mpsc::Receiver<ServerEvent>>,
    directory: String,
}

impl OpenCodeServer {
    /// Spawn `opencode serve` in `directory` and wait until it answers
    /// `GET /api/info`.
    pub async fn spawn(directory: &Path) -> ClientResult<Self> {
        let resolved = binary::resolve()?;
        let port = free_port()?;
        let password = random_password();

        let mut cmd = Command::new(&resolved.program);
        cmd.args(resolved.serve_args(port))
            .current_dir(directory)
            .env("OPENCODE_SERVER_PASSWORD", &password)
            .env("OPENCODE_PASSWORD", &password)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .stdin(std::process::Stdio::null())
            .kill_on_drop(true); // safety net: no orphan if we panic

        // Own process group (Unix) so we can signal the whole tree later.
        #[cfg(unix)]
        cmd.process_group(0);

        // Windows: the IDE is a GUI app with no console to inherit, and
        // `opencode serve` resolves through `cmd.exe` (the npm shim). Without
        // CREATE_NO_WINDOW every spawn flashes a visible terminal window —
        // closing that window kills the server. Stdout/stderr are piped, so
        // the flag does not affect our log capture.
        #[cfg(windows)]
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW

        let mut child = cmd.spawn().map_err(ClientError::Spawn)?;
        let pid = child.id().ok_or_else(|| {
            ClientError::Other("child has no pid (already exited)".into())
        })?;

        // Drain stdout/stderr so the child never blocks on a full pipe.
        let mut tasks = vec![
            spawn_log_drain(child.stdout.take(), "opencode"),
            spawn_log_drain(child.stderr.take(), "opencode"),
        ];

        let base_url = format!("http://127.0.0.1:{port}");
        let api = ApiClient::new(base_url, &password, directory.to_string_lossy().into_owned())?;

        // Readiness: poll /api/info until 200 or timeout / early exit.
        let deadline = Instant::now() + READY_TIMEOUT;
        loop {
            match api.info().await {
                Ok(_) => break,
                Err(ClientError::Api { status: 401, .. }) => {
                    kill_tree(pid).await;
                    return Err(ClientError::NotReady(
                        "server is up but rejected credentials (401)".into(),
                    ));
                }
                Err(e) if Instant::now() >= deadline => {
                    kill_tree(pid).await;
                    return Err(ClientError::NotReady(format!(
                        "not ready after {READY_TIMEOUT:?}: {e} (pid {pid})"
                    )));
                }
                Err(_) => {
                    // Child died during startup?
                    if let Ok(Some(status)) = child.try_wait() {
                        return Err(ClientError::ExitedEarly(status.code()));
                    }
                    tokio::time::sleep(READY_POLL).await;
                }
            }
        }

        let running = Arc::new(AtomicBool::new(true));
        let (event_tx, event_rx) = mpsc::channel::<ServerEvent>(1024);
        let (status_tx, _) = tokio::sync::watch::channel(ServerStatus::Running);

        tasks.push(tokio::spawn({
            let api = api.clone();
            let running = running.clone();
            async move {
                stream_events(api, running, event_tx).await;
            }
        }));

        let child = Arc::new(tokio::sync::Mutex::new(child));
        let exit_task = tokio::spawn({
            let child = child.clone();
            let status_tx = status_tx.clone();
            async move {
                loop {
                    {
                        let mut c = child.lock().await;
                        match c.try_wait() {
                            Ok(Some(status)) => {
                                let code = status.code();
                                let _ = status_tx.send(ServerStatus::Exited(code));
                                return code;
                            }
                            Ok(None) => {}
                            Err(_) => {
                                let _ = status_tx.send(ServerStatus::Exited(None));
                                return None;
                            }
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }
        });

        Ok(Self {
            api,
            child,
            pid,
            running,
            status: status_tx,
            tasks,
            exit_task: Some(exit_task),
            event_rx: Some(event_rx),
            directory: directory.to_string_lossy().into_owned(),
        })
    }

    pub fn api(&self) -> &ApiClient {
        &self.api
    }

    pub fn directory(&self) -> &str {
        &self.directory
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn status_watch(&self) -> tokio::sync::watch::Receiver<ServerStatus> {
        self.status.subscribe()
    }

    /// Receive the next streamed event; `None` when the stream has ended.
    pub async fn recv_event(&mut self) -> Option<ServerEvent> {
        match self.event_rx.as_mut() {
            Some(rx) => rx.recv().await,
            None => None,
        }
    }

    /// Take ownership of the event receiver (for handing to a forwarder
    /// task that outlives individual command calls).
    pub fn take_events(&mut self) -> Option<mpsc::Receiver<ServerEvent>> {
        self.event_rx.take()
    }

    pub fn is_running(&self) -> bool {
        self.running.load(Ordering::SeqCst)
            && !self
                .exit_task
                .as_ref()
                .map(|t| t.is_finished())
                .unwrap_or(true)
    }

    /// Has the direct child process terminated?
    pub async fn child_exited(&self) -> bool {
        let mut c = self.child.lock().await;
        match c.try_wait() {
            Ok(Some(_)) => true,
            Ok(None) => false,
            Err(_) => true,
        }
    }

    /// Graceful shutdown: stop the SSE task, give the child a moment to exit
    /// on its own, then force-kill the process tree. Idempotent.
    pub async fn shutdown(&mut self) {
        let was_running = self.running.swap(false, Ordering::SeqCst);
        let exit_done = self
            .exit_task
            .as_ref()
            .map(|t| t.is_finished())
            .unwrap_or(true);
        if !was_running && exit_done {
            return; // already shut down
        }

        let deadline = Instant::now() + STOP_GRACE;
        while let Some(task) = self.exit_task.as_ref() {
            if task.is_finished() || Instant::now() >= deadline {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let exit_still_pending = self
            .exit_task
            .as_ref()
            .map(|t| !t.is_finished())
            .unwrap_or(false);
        if exit_still_pending {
            kill_tree(self.pid).await;
        }
        if let Some(task) = self.exit_task.take() {
            let _ = task.await;
        }
        for t in self.tasks.drain(..) {
            t.abort();
        }
        let _ = self.status.send(ServerStatus::Stopped);
    }
}

impl Drop for OpenCodeServer {
    fn drop(&mut self) {
        self.running.store(false, Ordering::SeqCst);
        // Synchronous best-effort tree kill: Drop can't await. `kill_on_drop`
        // on the Command covers the direct child if the mutex is dropped, but
        // exit_task may hold it — so signal the tree explicitly by pid.
        kill_tree_blocking(self.pid);
    }
}

/// Force-kill the process tree rooted at `pid`.
///
/// Windows: `taskkill /PID <pid> /T /F` walks descendants. Unix: the child
/// owns its process group (`process_group(0)`), so signaling `-pid` hits the
/// whole group.
async fn kill_tree(pid: u32) {
    #[cfg(windows)]
    {
        // CREATE_NO_WINDOW: never flash a console for the cleanup helper.
        let mut kill = tokio::process::Command::new("taskkill");
        kill.args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        kill.creation_flags(0x08000000); // CREATE_NO_WINDOW
        let _ = kill.status().await;
    }
    #[cfg(unix)]
    {
        unsafe {
            libc::kill(-(pid as i32), libc::SIGKILL);
        }
    }
}

fn kill_tree_blocking(pid: u32) {
    #[cfg(windows)]
    {
        let mut kill = std::process::Command::new("taskkill");
        kill.args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        kill.creation_flags(0x08000000); // CREATE_NO_WINDOW
        let _ = kill.status();
    }
    #[cfg(unix)]
    {
        unsafe {
            libc::kill(-(pid as i32), libc::SIGKILL);
        }
    }
}

fn spawn_log_drain(
    stream: Option<impl tokio::io::AsyncRead + Unpin + Send + 'static>,
    tag: &'static str,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let Some(stream) = stream else { return };
        let mut lines = BufReader::new(stream).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            // Surface server logs (listening URL, password, errors).
            eprintln!("[{tag}] {line}");
        }
    })
}

/// Bind port 0 to discover a free TCP port, then release it.
fn free_port() -> ClientResult<u16> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0")
        .map_err(|e| ClientError::Other(format!("cannot allocate port: {e}")))?;
    let port = listener
        .local_addr()
        .map_err(|e| ClientError::Other(format!("local_addr: {e}")))?
        .port();
    drop(listener);
    Ok(port)
}

/// Random per-instance password for the loopback API.
fn random_password() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id();
    let mut state = nanos ^ ((pid as u128) << 64);
    state ^= state << 13;
    state ^= state >> 7;
    state ^= state << 17;
    let alphabet = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    let mut out = String::with_capacity(32);
    for _ in 0..32 {
        state = state
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        out.push(alphabet[(state >> 33) as usize % alphabet.len()] as char);
    }
    out
}
