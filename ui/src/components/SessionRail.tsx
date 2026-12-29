/**
 * Session history rail — every conversation in the workspace, the four
 * specialists first, then your own chats. Each row shows the agent, the
 * live status, when it last ran and what it cost; clicking opens it in
 * the section you are looking at (the section rebinds, so switching back
 * later lands on the same conversation).
 *
 * Inspired by VS Code's session list and Cursor's chat history sidebar.
 */

import { useMemo, useState } from "react";
import { formatTokens } from "../lib/format";
import { isSessionRunning, useChat } from "../store/chat";
import { TEAM_ROLES } from "../lib/team";
import { useTeam } from "../store/team";
import { useUi, type CenterTab } from "../store";

/** Compact "now / 12m / 3h / 2d" label for a row's meta line. */
function relTime(ms: number): string {
  const age = Date.now() - ms;
  if (age < 60_000) return "now";
  if (age < 3_600_000) return `${Math.floor(age / 60_000)}m ago`;
  if (age < 86_400_000) return `${Math.floor(age / 3_600_000)}h ago`;
  return `${Math.floor(age / 86_400_000)}d ago`;
}

function totalTokens(tokens: { input?: number; output?: number; reasoning?: number } | null | undefined): number {
  if (!tokens) return 0;
  return (tokens.input ?? 0) + (tokens.output ?? 0) + (tokens.reasoning ?? 0);
}

interface RailRow {
  id: string;
  title: string;
  emoji: string;
  color: string | null;
  roleId: string | null;
  running: boolean;
  status: string;
  meta: string;
}

export function SessionRail({ tab }: { tab: CenterTab }) {
  const sessions = useChat((s) => s.sessions);
  const activeSessionId = useChat((s) => s.activeSessionId);
  const members = useTeam((s) => s.members);
  const [query, setQuery] = useState("");

  const rows = useMemo<RailRow[]>(() => {
    const term = query.trim().toLowerCase();
    const out: RailRow[] = [];
    for (const s of sessions) {
      const member = members.find((m) => m.sessionId === s.id) ?? null;
      const role = member
        ? (TEAM_ROLES.find((r) => r.id === member.roleId) ?? null)
        : null;
      const title = s.title || s.id;
      if (term && !title.toLowerCase().includes(term)) continue;
      const running = role
        ? member?.status === "running"
        : isSessionRunning(s);
      const status = role && member ? member.status : running ? "running" : "idle";
      const tokens = totalTokens(s.tokens);
      const updated = s.time?.updated ?? s.time?.created ?? 0;
      out.push({
        id: s.id,
        // The specialist's session title already starts with its emoji —
        // drop it here so the row doesn't show it twice.
        title:
          role && title.startsWith(role.emoji)
            ? title.slice(role.emoji.length).trim()
            : title,
        emoji: role ? role.emoji : "💬",
        color: role ? role.color : null,
        roleId: role ? role.id : null,
        running,
        status,
        meta:
          (tokens > 0 ? `${formatTokens(tokens)} · ` : "") +
          (updated ? relTime(updated) : ""),
      });
    }
    // Specialists in roster order up top, then most recently active first.
    out.sort((a, b) => {
      if ((a.roleId !== null) !== (b.roleId !== null)) return a.roleId ? -1 : 1;
      if (a.roleId && b.roleId) {
        return (
          TEAM_ROLES.findIndex((r) => r.id === a.roleId) -
          TEAM_ROLES.findIndex((r) => r.id === b.roleId)
        );
      }
      const at = sessions.find((s) => s.id === a.id)?.time?.updated ?? 0;
      const bt = sessions.find((s) => s.id === b.id)?.time?.updated ?? 0;
      return bt - at;
    });
    return out;
  }, [sessions, members, query]);

  /** Open a conversation in the section that is on screen. */
  const open = (sessionId: string) => {
    if (tab) useUi.getState().setTabSession(tab.id, sessionId);
    void useChat.getState().selectSession(sessionId);
  };

  const newChat = async () => {
    await useChat.getState().newSession();
    if (tab) {
      useUi.getState().setTabSession(tab.id, useChat.getState().activeSessionId);
    }
  };

  let lastGroup: "team" | "chats" | null = null;

  return (
    <aside
      aria-label="Session history"
      className="flex w-52 shrink-0 flex-col border-r border-zinc-800 bg-zinc-950/40"
    >
      <div className="flex items-center gap-1.5 border-b border-zinc-800 px-2 py-1.5">
        <input
          className="min-w-0 flex-1 rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-300 outline-none focus:border-cyan-700"
          placeholder="Search chats…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Search chats"
        />
        <button
          className="h-6 w-6 shrink-0 rounded border border-zinc-700 text-sm leading-none text-zinc-300 hover:border-cyan-700 hover:text-cyan-300"
          onClick={() => void newChat()}
          title="New chat"
        >
          ＋
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-auto px-1.5 py-1.5">
        {rows.length === 0 && (
          <div className="px-2 py-4 text-xs text-zinc-600">
            {query ? "No chats match." : "No chats yet — send a message."}
          </div>
        )}
        {rows.map((r) => {
          const group: "team" | "chats" = r.roleId ? "team" : "chats";
          const header = group !== lastGroup ? group : null;
          lastGroup = group;
          const active = r.id === activeSessionId;
          return (
            <div key={r.id}>
              {header && (
                <div className="mb-1 mt-2 px-2 text-[10px] uppercase tracking-wide text-zinc-600 first:mt-0">
                  {header === "team" ? "Agent team" : "Your chats"}
                </div>
              )}
              <button
                className={`mb-0.5 flex w-full flex-col gap-0.5 rounded px-2 py-1.5 text-left ${
                  active
                    ? "bg-cyan-950/50 ring-1 ring-cyan-900"
                    : "hover:bg-zinc-900"
                }`}
                onClick={() => open(r.id)}
                title={r.title}
              >
                <span className="flex w-full items-center gap-1.5">
                  <span className="text-xs leading-none">{r.emoji}</span>
                  <span
                    className={`min-w-0 flex-1 truncate text-xs ${
                      active ? "text-cyan-100" : "text-zinc-300"
                    }`}
                  >
                    {r.title}
                  </span>
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      r.status === "running"
                        ? "work-dot bg-amber-400"
                        : r.status === "error"
                          ? "bg-red-500"
                          : r.status === "done"
                            ? "bg-green-600"
                            : "bg-zinc-700"
                    }`}
                    title={r.status}
                  />
                </span>
                {r.meta && (
                  <span className="w-full truncate pl-5 text-[10px] text-zinc-600">
                    {r.meta}
                  </span>
                )}
              </button>
            </div>
          );
        })}
      </div>
    </aside>
  );
}
