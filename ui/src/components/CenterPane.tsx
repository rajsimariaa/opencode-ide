import { useEffect, useState } from "react";
import { git } from "../lib/tauri";
import type { FileDiff } from "../lib/tauri";
import { useUi, type CenterTab } from "../store";
import { useChat } from "../store/chat";
import { CodeEditor } from "./CodeEditor";
import { DiffView } from "./DiffView";
import { ChatPane } from "./ChatPane";
import { TeamPanel } from "./TeamPanel";
import { SessionRail } from "./SessionRail";

/** Diff tab content: fetches on mount, refresh button for re-diffing. */
function DiffTab({ tab }: { tab: CenterTab }) {
  const [diff, setDiff] = useState<FileDiff | null>(null);
  const [error, setError] = useState<string | null>(null);
  const workspaceRoot = useUi((s) => s.workspaceRoot);

  const load = () => {
    if (!workspaceRoot || !tab.path) return;
    git
      .diff(tab.path, tab.staged ?? false)
      .then((d) => {
        setDiff(d);
        setError(null);
      })
      .catch((e) => setError(String(e)));
  };

  useEffect(load, [workspaceRoot, tab.path, tab.staged]);

  if (error) return <div className="p-4 font-mono text-sm text-red-400">{error}</div>;
  if (!diff) return <div className="p-4 text-sm text-zinc-500">Loading diff…</div>;
  return <DiffView diff={diff} />;
}

function TabContent({ tab }: { tab: CenterTab }) {
  switch (tab.kind) {
    case "chat":
      return <ChatPane tab={tab} />;
    case "file":
      return tab.path ? <CodeEditor path={tab.path} /> : null;
    case "diff":
      return <DiffTab tab={tab} />;
    case "team":
      return <TeamPanel />;
  }
}

/** Center pane: tab strip + active tab content. */
export function CenterPane() {
  const { centerTabs, activeCenterTabId, setActiveCenterTab, closeCenterTab } =
    useUi();
  const active = centerTabs.find((t) => t.id === activeCenterTabId) ?? centerTabs[0];
  const sessions = useChat((s) => s.sessions);
  const activeSessionId = useChat((s) => s.activeSessionId);
  const selectSession = useChat((s) => s.selectSession);
  const focusPersonalSession = useChat((s) => s.focusPersonalSession);

  // Each chat section owns a conversation: showing a section bound to a
  // session selects it (history, composer and run state follow), while the
  // unbound personal Chat section stays on the user's own session instead
  // of inheriting whichever specialist was on screen.
  useEffect(() => {
    if (!active || active.kind !== "chat") return;
    const sid = active.sessionId;
    if (sid) {
      if (sid === activeSessionId) return;
      if (!sessions.some((s) => s.id === sid)) return; // stale binding
      void selectSession(sid);
    } else {
      void focusPersonalSession();
    }
  }, [active, activeSessionId, sessions, selectSession, focusPersonalSession]);

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      {/* Tab strip */}
      <div className="flex h-9 shrink-0 items-stretch overflow-x-auto border-b border-zinc-800 bg-zinc-900/60">
        {centerTabs.map((t) => (
          <div
            key={t.id}
            className={`group flex cursor-pointer items-center gap-2 border-r border-zinc-800 px-3 text-xs ${
              t.id === active.id
                ? "bg-zinc-950 text-zinc-100"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
            onClick={() => setActiveCenterTab(t.id)}
          >
            <span className="max-w-40 truncate">{t.title}</span>
            {t.id !== "chat" && (
              <button
                className="hidden rounded px-1 text-zinc-500 hover:text-zinc-200 group-hover:block"
                onClick={(e) => {
                  e.stopPropagation();
                  closeCenterTab(t.id);
                }}
                aria-label={`Close ${t.title}`}
              >
                ×
              </button>
            )}
          </div>
        ))}
      </div>
      <div className="flex min-h-0 flex-1">
        {/* Session history rail — one click opens any conversation in the
            section on screen (chat sections only). */}
        {active.kind === "chat" && <SessionRail tab={active} />}
        <div className="min-w-0 flex-1">
          {/* key: each section keeps its own composer/attachments state */}
          <TabContent key={active.id} tab={active} />
        </div>
      </div>
    </div>
  );
}
