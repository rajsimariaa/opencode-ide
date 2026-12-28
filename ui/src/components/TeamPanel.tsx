/**
 * Team tab: the four-agent roster with live status, latest summaries,
 * full per-role reports, and per-role chat / re-run controls.
 */

import { useEffect, useState } from "react";
import { oc } from "../lib/opencode";
import { agentTabId, teamFilePath, TEAM_ROLES } from "../lib/team";
import { useTeam, type TeamMember, type TeamStatus } from "../store/team";
import { useUi } from "../store";
import { fs } from "../lib/tauri";

const STATUS_BADGE: Record<TeamStatus, { label: string; cls: string }> = {
  idle: { label: "idle", cls: "bg-zinc-800 text-zinc-400" },
  running: { label: "working", cls: "bg-amber-950 text-amber-300" },
  done: { label: "done", cls: "bg-green-950 text-green-400" },
  error: { label: "error", cls: "bg-red-950 text-red-400" },
};

/** What the expanded card shows: the full reply plus the team file. */
interface RoleReport {
  reply: string | null;
  file: string | null;
}

/** Newest assistant reply of a session, in full (no preview truncation). */
async function latestReply(sessionId: string): Promise<string | null> {
  const resp = await oc.messages(sessionId);
  const msgs = resp?.data ?? [];
  let best: { text: string; at: number } | null = null;
  for (const m of msgs) {
    if (m.type !== "assistant") continue;
    const at = m.time?.created ?? 0;
    if (best && best.at >= at) continue;
    const text = (m.content ?? [])
      .filter((p) => p.type === "text")
      .map((p) => p.text ?? "")
      .join("\n")
      .trim();
    if (text) best = { text, at };
  }
  return best?.text ?? null;
}

function MemberCard({ member }: { member: TeamMember }) {
  const role = TEAM_ROLES.find((r) => r.id === member.roleId);
  const [open, setOpen] = useState(false);
  const [report, setReport] = useState<RoleReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [reportError, setReportError] = useState<string | null>(null);

  const loadReport = async () => {
    if (!role || !member.sessionId) return;
    setLoading(true);
    setReportError(null);
    try {
      const [reply, file] = await Promise.all([
        latestReply(member.sessionId).catch(() => null),
        fs.read(teamFilePath(role.id)).then((f) => f.content).catch(() => null),
      ]);
      setReport({ reply, file });
    } catch (e) {
      setReportError(String(e instanceof Error ? e.message : e));
    } finally {
      setLoading(false);
    }
  };

  // Keep an open report current while its agent is still working.
  useEffect(() => {
    if (!open || member.status !== "running") return;
    const t = window.setInterval(() => void loadReport(), 5000);
    return () => window.clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, member.status]);

  if (!role) return null;
  const badge = STATUS_BADGE[member.status];

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && !report) void loadReport();
  };

  const chat = () => {
    if (!member.sessionId) return;
    // Open this specialist's own chat section (bound to its session).
    useUi.getState().openCenterTab({
      id: agentTabId(role.id),
      kind: "chat",
      title: `${role.emoji} ${role.label}`,
      sessionId: member.sessionId,
    });
  };

  const rerun = async () => {
    if (!member.sessionId) return;
    useTeam.setState({ kicking: true });
    try {
      await oc.prompt(member.sessionId, role.kickoff);
    } catch {
      /* surfaced on the member card via events / team error */
    } finally {
      useTeam.setState({ kicking: false });
    }
  };

  const openTeamFile = () => {
    const path = teamFilePath(role.id);
    useUi.getState().openCenterTab({
      id: `file:${path}`,
      kind: "file",
      title: `${role.id}.md`,
      path,
    });
  };

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-zinc-800 bg-zinc-950/50 p-3">
      <div className="flex items-center gap-2">
        <span
          className="flex h-7 w-7 items-center justify-center rounded-md text-sm"
          style={{ background: `${role.color}22`, border: `1px solid ${role.color}55` }}
        >
          {role.emoji}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-medium text-zinc-100">
              {role.label}
            </span>
            <span className={`rounded px-1.5 py-0.5 text-[10px] ${badge.cls}`}>
              {member.status === "running" && (
                <span className="work-dot mr-1 inline-block h-1.5 w-1.5 rounded-full bg-amber-400 align-middle" />
              )}
              {badge.label}
            </span>
          </div>
          <div className="truncate text-[11px] text-zinc-500">
            {role.purpose}
          </div>
        </div>
      </div>

      {/* Preview + toggle into the full report */}
      <button
        className="min-h-[3.5rem] w-full rounded bg-zinc-900/70 px-2.5 py-2 text-left text-[11px] leading-4 text-zinc-400 hover:bg-zinc-900"
        onClick={toggle}
        title={open ? "Hide the full report" : "Show everything this agent has done"}
      >
        {member.activity ? (
          <span className="text-amber-200/90">{member.activity}</span>
        ) : member.summary ? (
          <span className="line-clamp-3">{member.summary}</span>
        ) : (
          <span className="text-zinc-600">No report yet.</span>
        )}
        <span className="mt-1.5 block text-[10px] text-zinc-600">
          {open ? "▾ hide full report" : "▸ show full report"}
        </span>
      </button>

      {open && (
        <div className="max-h-80 overflow-auto rounded border border-zinc-800 bg-zinc-950 p-2.5 text-[11px] leading-5 text-zinc-300">
          <div className="mb-1.5 flex items-center gap-2 text-[10px] uppercase tracking-wide text-zinc-600">
            <span>Full report</span>
            <button
              className="ml-auto normal-case text-cyan-600 hover:text-cyan-400 disabled:opacity-40"
              disabled={loading}
              onClick={() => void loadReport()}
            >
              {loading ? "loading…" : "↻ refresh"}
            </button>
          </div>
          {reportError && (
            <div className="mb-2 text-red-400">{reportError}</div>
          )}
          {!report && !loading && (
            <div className="text-zinc-600">No report yet.</div>
          )}
          {report && (
            <>
              <div className="mb-2">
                <div className="mb-1 text-[10px] uppercase tracking-wide text-zinc-600">
                  Latest reply
                </div>
                {report.reply ? (
                  <p className="whitespace-pre-wrap text-zinc-300">
                    {report.reply}
                  </p>
                ) : (
                  <span className="text-zinc-600">No reply yet.</span>
                )}
              </div>
              <div>
                <div className="mb-1 flex items-center gap-2 text-[10px] uppercase tracking-wide text-zinc-600">
                  <span className="truncate normal-case">
                    {teamFilePath(role.id)}
                  </span>
                  <button
                    className="ml-auto normal-case text-cyan-600 hover:text-cyan-400"
                    onClick={openTeamFile}
                  >
                    open in editor
                  </button>
                </div>
                {report.file ? (
                  <pre className="whitespace-pre-wrap font-mono text-zinc-400">
                    {report.file}
                  </pre>
                ) : (
                  <span className="text-zinc-600">
                    This agent has not written its team file yet.
                  </span>
                )}
              </div>
            </>
          )}
        </div>
      )}

      <div className="flex gap-2">
        <button
          className="flex-1 rounded border border-zinc-700 px-2 py-1 text-xs text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
          disabled={!member.sessionId}
          onClick={chat}
        >
          Chat
        </button>
        <button
          className="flex-1 rounded border border-zinc-700 px-2 py-1 text-xs text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
          disabled={!member.sessionId}
          onClick={() => void rerun()}
          title="Re-send this agent's survey brief"
        >
          Re-run
        </button>
      </div>
    </div>
  );
}

export function TeamPanel() {
  const { members, ready, starting, kicking, kickoffDone, error, kickoff } =
    useTeam();
  const workspaceRoot = useUi((s) => s.workspaceRoot);

  return (
    <div className="h-full overflow-auto p-4">
      {/* Header */}
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <div>
          <h2 className="text-sm font-semibold text-zinc-100">Agent team</h2>
          <p className="text-xs text-zinc-500">
            {workspaceRoot
              ? "Four specialists open with this project — each has its own chat section (tab), shares findings in .opencode/team/, and the Architect can dispatch them as subagents."
              : "Open a workspace to assemble the team."}
          </p>
        </div>
        <div className="ml-auto flex items-center gap-2">
          {starting && (
            <span className="text-xs text-zinc-500">Assembling team…</span>
          )}
          {!starting && kicking && (
            <span className="text-xs text-amber-300">Kickoff running…</span>
          )}
          {!starting && !kicking && kickoffDone && (
            <span className="text-xs text-green-500">✓ team surveyed</span>
          )}
          <button
            className="rounded border border-cyan-800 bg-cyan-950/50 px-3 py-1.5 text-xs text-cyan-200 hover:bg-cyan-900/50 disabled:opacity-40"
            disabled={starting || kicking || members.length === 0}
            onClick={() => void kickoff()}
            title="Re-send all four survey briefs in parallel"
          >
            Re-run kickoff
          </button>
        </div>
      </div>

      {error && (
        <div className="mb-3 rounded border border-red-900 bg-red-950/40 px-3 py-2 text-xs text-red-400">
          {error}
        </div>
      )}

      {!ready && !starting && !error && (
        <div className="text-sm text-zinc-500">
          The team appears once a workspace is open.
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
        {(starting && members.length === 0
          ? TEAM_ROLES.map((r) => ({
              roleId: r.id,
              sessionId: null,
              status: "idle" as const,
              activity: null,
              summary: null,
              updatedAt: 0,
            }))
          : members
        ).map((m) => (
          <MemberCard key={m.roleId} member={m} />
        ))}
      </div>

      {ready && members.length > 0 && (
        <p className="mt-4 text-[11px] text-zinc-600">
          Every agent has its own chat section in the tab bar — open one to
          read that specialist's full conversation. Each also keeps its plan
          in <code>.opencode/team/&lt;role&gt;.md</code> (expand a card
          above for the full report), which the Architect reads before
          dispatching work with the <code>subagent</code> tool.
        </p>
      )}
    </div>
  );
}
