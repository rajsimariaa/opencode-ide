import { useCallback, useEffect, useState } from "react";
import { appInfo, git, onFsEvent, workspace } from "./lib/tauri";
import {
  checkForUpdates,
  installUpdate,
  type AvailableUpdate,
} from "./lib/updater";
import { useUi } from "./store";
import { useChat } from "./store/chat";
import { TerminalPanel } from "./components/TerminalPanel";
import { FileExplorer } from "./components/FileExplorer";
import { CenterPane } from "./components/CenterPane";
import { SettingsDialog } from "./components/SettingsDialog";
import { useTeam } from "./store/team";

const STATUS_COLORS: Record<string, string> = {
  running: "text-green-400",
  starting: "text-amber-400",
  exited: "text-red-400",
  stopped: "text-zinc-400",
  disconnected: "text-zinc-500",
};

/**
 * 3-pane IDE shell:
 *  - top bar (workspace picker, status, pane toggles)
 *  - collapsible left sidebar (gitignore-aware file explorer)
 *  - center tabbed pane (chat / editor / diff)
 *  - collapsible bottom panel (multi-tab terminal)
 */
export default function App() {
  const [info, setInfo] = useState("…");
  const [picking, setPicking] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [update, setUpdate] = useState<AvailableUpdate | null>(null);
  const [updating, setUpdating] = useState(false);
  const {
    sidebarOpen,
    terminalOpen,
    toggleSidebar,
    toggleTerminal,
    workspaceRoot,
    setWorkspaceRoot,
    setGitStatus,
    sidebarW,
    termH,
    setSidebarW,
    setTermH,
  } = useUi();
  const ocStatus = useChat((s) => s.status);

  // ---- panel drag resizing (persisted by the store) ----
  const startSidebarDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = useUi.getState().sidebarW;
    const move = (ev: MouseEvent) =>
      setSidebarW(startW + (ev.clientX - startX));
    const up = () => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  };

  const startTermDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = useUi.getState().termH;
    const move = (ev: MouseEvent) => setTermH(startH - (ev.clientY - startY));
    const up = () => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";
  };

  useEffect(() => {
    appInfo().then(setInfo).catch((e) => setInfo(`IPC error: ${String(e)}`));
  }, []);

  // Wire OpenCode status/event listeners once.
  useEffect(() => {
    void useChat.getState().initListeners().then(() => useChat.getState().refreshStatus());
  }, []);

  const refreshStatus = useCallback(() => {
    if (!useUi.getState().workspaceRoot) return;
    git
      .status()
      .then(setGitStatus)
      .catch(() => setGitStatus([]));
  }, [setGitStatus]);

  // Refresh git status when files change (backend debounces watcher events).
  useEffect(() => {
    let timer: number | null = null;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    onFsEvent(() => {
      if (disposed) return;
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(refreshStatus, 250);
    }).then((u) => {
      if (disposed) u();
      else unlisten = u;
    });
    return () => {
      disposed = true;
      if (timer) window.clearTimeout(timer);
      unlisten?.();
    };
  }, [refreshStatus]);

  useEffect(() => {
    refreshStatus();
  }, [workspaceRoot, refreshStatus]);

  // Silent OTA check shortly after startup (no-op offline / in dev builds).
  useEffect(() => {
    const t = window.setTimeout(() => {
      void checkForUpdates().then((u) => {
        if (u) setUpdate(u);
      });
    }, 8000);
    return () => window.clearTimeout(t);
  }, []);

  // Assemble the agent team when a workspace opens (first open per project
  // also fires the four parallel kickoff surveys; re-opens re-attach free).
  useEffect(() => {
    if (!workspaceRoot) return;
    void useTeam.getState().ensureTeam(workspaceRoot);
  }, [workspaceRoot]);

  const openWorkspace = async () => {
    if (picking) return;
    setPicking(true);
    try {
      const picked = await workspace.pick();
      if (!picked) return;
      await workspace.open(picked);
      setWorkspaceRoot(picked);
      // Start the OpenCode bridge for this workspace.
      void useChat.getState().startServer(picked);
    } catch (e) {
      alert(`Failed to open workspace: ${String(e)}`);
    } finally {
      setPicking(false);
    }
  };

  const closeWorkspace = async () => {
    // Stop OpenCode first so it doesn't outlive the workspace.
    void useChat.getState().stopServer();
    try {
      await workspace.close();
    } catch {
      /* watcher may already be gone */
    }
    setWorkspaceRoot(null);
    const s = useUi.getState();
    s.setFileTree([]);
    s.setGitStatus([]);
  };

  const changedCount = useUi((s) => s.gitStatus.length);

  return (
    <div className="flex h-full flex-col">
      {/* Top bar */}
      <header className="flex h-11 shrink-0 items-center gap-3 border-b border-zinc-800 bg-zinc-900 px-3 text-sm">
        <button
          className="rounded px-2 py-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          onClick={toggleSidebar}
          title="Toggle sidebar"
        >
          ☰
        </button>
        <span className="font-semibold text-zinc-100">OpenCode IDE</span>
        <button
          className="max-w-72 truncate rounded bg-zinc-800 px-2 py-0.5 font-mono text-xs text-zinc-300 hover:bg-zinc-700"
          onClick={workspaceRoot ? closeWorkspace : openWorkspace}
          title={workspaceRoot ?? "Open a workspace folder"}
        >
          {workspaceRoot ?? "+ Open Folder"}
        </button>
        {workspaceRoot && changedCount > 0 && (
          <span className="rounded bg-amber-950 px-2 py-0.5 text-xs text-amber-400">
            {changedCount} changed
          </span>
        )}
        <span className="hidden text-xs text-zinc-600 md:inline">{info}</span>
        <div className="ml-auto flex items-center gap-2">
          {update && (
            <span
              className="flex items-center gap-2 rounded border border-cyan-800 bg-cyan-950/60 px-2 py-0.5 text-xs text-cyan-200"
              title={update.notes || `Version ${update.version} is available`}
            >
              <span className="work-dot h-1.5 w-1.5 rounded-full bg-cyan-400" />
              v{update.version} available
              <button
                className="rounded bg-cyan-700 px-2 py-0.5 font-medium text-white hover:bg-cyan-600 disabled:opacity-50"
                disabled={updating}
                onClick={async () => {
                  setUpdating(true);
                  try {
                    await installUpdate();
                  } catch (e) {
                    setUpdating(false);
                    alert(`Update failed: ${String(e)}`);
                  }
                }}
              >
                {updating ? "Installing…" : "Restart to update"}
              </button>
              <button
                className="px-1 text-cyan-400 hover:text-cyan-200"
                onClick={() => setUpdate(null)}
                aria-label="Dismiss update notice"
              >
                ×
              </button>
            </span>
          )}
          <button
            className="rounded px-2 py-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            onClick={() => setSettingsOpen(true)}
            title="Settings — API keys & sign-ins"
            aria-label="Settings"
          >
            ⚙
          </button>
          <span
            className={`rounded bg-zinc-800 px-2 py-0.5 text-xs ${STATUS_COLORS[ocStatus.state] ?? "text-zinc-500"}`}
            title={ocStatus.error ?? ocStatus.url ?? undefined}
          >
            {ocStatus.state === "running"
              ? "OpenCode: running"
              : `OpenCode: ${ocStatus.state}`}
          </span>
          <button
            className="rounded px-2 py-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            onClick={() =>
              useUi
                .getState()
                .openCenterTab({ id: "team", kind: "team", title: "Team" })
            }
            title="Agent team"
          >
            👥 Team
          </button>
          <button
            className="rounded px-2 py-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            onClick={toggleTerminal}
            title="Toggle terminal"
          >
            ▸ Terminal
          </button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        {/* Left sidebar (draggable edge) */}
        {sidebarOpen && (
          <>
            <aside
              style={{ width: sidebarW }}
              className="shrink-0 overflow-hidden border-r border-zinc-800 bg-zinc-900/50"
            >
              <FileExplorer />
            </aside>
            <div
              className="w-1.5 shrink-0 cursor-col-resize bg-zinc-900/50 transition-colors hover:bg-cyan-800/70 active:bg-cyan-600"
              onMouseDown={startSidebarDrag}
              title="Drag to resize"
            />
          </>
        )}

        {/* Center pane */}
        <CenterPane />
      </div>

      {/* Bottom terminal panel — hidden with CSS (not unmounted) so the
          shells keep running; draggable top edge resizes it. */}
      <div className={terminalOpen ? "shrink-0" : "hidden"}>
        <div
          className="h-1.5 cursor-row-resize bg-zinc-900/50 transition-colors hover:bg-cyan-800/70 active:bg-cyan-600"
          onMouseDown={startTermDrag}
          title="Drag to resize"
        />
        <section
          style={{ height: termH, maxHeight: "75vh" }}
          className="shrink-0 border-t border-zinc-800"
          aria-hidden={!terminalOpen}
        >
          <TerminalPanel />
        </section>
      </div>

      {/* Settings: API keys & provider sign-ins */}
      <SettingsDialog open={settingsOpen} onClose={() => setSettingsOpen(false)} />
    </div>
  );
}
