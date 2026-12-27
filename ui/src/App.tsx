import { useCallback, useEffect, useState } from "react";
import { appInfo, git, onFsEvent, workspace } from "./lib/tauri";
import { useUi } from "./store";
import { useChat } from "./store/chat";
import { TerminalPanel } from "./components/TerminalPanel";
import { FileExplorer } from "./components/FileExplorer";
import { CenterPane } from "./components/CenterPane";
import { SettingsDialog } from "./components/SettingsDialog";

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
  const {
    sidebarOpen,
    terminalOpen,
    toggleSidebar,
    toggleTerminal,
    workspaceRoot,
    setWorkspaceRoot,
    setGitStatus,
  } = useUi();
  const ocStatus = useChat((s) => s.status);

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
            onClick={toggleTerminal}
            title="Toggle terminal"
          >
            ▸ Terminal
          </button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        {/* Left sidebar */}
        {sidebarOpen && (
          <aside className="w-64 shrink-0 overflow-hidden border-r border-zinc-800 bg-zinc-900/50">
            <FileExplorer />
          </aside>
        )}

        {/* Center pane */}
        <CenterPane />
      </div>

      {/* Bottom terminal panel (collapsible — hidden with CSS so the shells
          keep running; unmounting would kill every session) */}
      <section
        className={`h-56 shrink-0 border-t border-zinc-800 ${terminalOpen ? "" : "hidden"}`}
        aria-hidden={!terminalOpen}
      >
        <TerminalPanel />
      </section>

      {/* Settings: API keys & provider sign-ins */}
      <SettingsDialog open={settingsOpen} onClose={() => setSettingsOpen(false)} />
    </div>
  );
}
