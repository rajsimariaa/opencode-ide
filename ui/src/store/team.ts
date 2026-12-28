/**
 * The agent team: creates the four role sessions on first project open,
 * fires the parallel kickoff surveys once per project, and tracks each
 * member's live status from the event stream.
 *
 * Persistence (localStorage, keyed by workspace root) remembers which
 * sessions belong to the team and whether the kickoff already ran, so
 * re-opening a project re-attaches for free.
 */

import { create } from "zustand";
import { onOcEvent, oc, type OcAgent, type OcEvent } from "../lib/opencode";
import { fs } from "../lib/tauri";
import { agentFilePath, agentTabId, TEAM_ROLES, type TeamRole } from "../lib/team";
import { describeTool } from "../lib/toolDesc";
import { useUi } from "../store";
import { registerTeamSessions, useChat } from "./chat";

export type TeamStatus = "idle" | "running" | "done" | "error";

export interface TeamMember {
  roleId: string;
  sessionId: string | null;
  status: TeamStatus;
  /** Latest human activity, e.g. "Running command". */
  activity: string | null;
  /** First ~500 chars of the member's latest assistant text. */
  summary: string | null;
  updatedAt: number;
}

interface TeamState {
  root: string | null;
  ready: boolean;
  starting: boolean;
  kicking: boolean;
  kickoffDone: boolean;
  error: string | null;
  members: TeamMember[];
  ensureTeam(root: string): Promise<void>;
  kickoff(): Promise<void>;
  applyEvent(e: OcEvent): void;
}

// ---------- persistence ----------

const STORAGE_KEY = "ocide.team.v1";

interface PersistedTeam {
  kickoffDone: boolean;
  sessions: Record<string, string>;
}

function loadPersisted(): Record<string, PersistedTeam> {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Record<
      string,
      PersistedTeam
    >;
  } catch {
    return {};
  }
}

function savePersisted(root: string, value: PersistedTeam): void {
  const all = loadPersisted();
  all[root] = value;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch {
    /* storage full — team still works, just re-creates next time */
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** First ~500 chars of a member's latest reply, collapsed to one paragraph. */
function summarize(text: string): string | null {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return null;
  return clean.length > 500 ? `${clean.slice(0, 500)}…` : clean;
}

/** Newest assistant text in a session's history (for re-attach summaries). */
async function lastSummary(sessionId: string): Promise<string | null> {
  try {
    const resp = await oc.messages(sessionId);
    const msgs = resp?.data ?? [];
    // The API answers newest-first, but don't depend on the order: take the
    // assistant reply with the latest timestamp.
    let best: { text: string; at: number } | null = null;
    for (const m of msgs) {
      if (m.type !== "assistant") continue;
      const at = m.time?.created ?? 0;
      if (best && best.at >= at) continue;
      for (const p of [...(m.content ?? [])].reverse()) {
        if (p.type === "text" && p.text?.trim()) {
          best = { text: p.text, at };
          break;
        }
      }
    }
    return best ? summarize(best.text) : null;
  } catch {
    /* history unavailable — panel just shows no summary */
  }
  return null;
}

// ---------- listener (one per app lifetime) ----------

let listening = false;
async function ensureListener(): Promise<void> {
  if (listening) return;
  listening = true;
  await onOcEvent((e) => {
    void useTeam.getState().applyEvent(e);
  });
}

function patchMember(
  set: (fn: (s: TeamState) => Partial<TeamState>) => void,
  roleId: string,
  patch: Partial<TeamMember>,
): void {
  set((s) => ({
    members: s.members.map((m) =>
      m.roleId === roleId ? { ...m, ...patch, updatedAt: Date.now() } : m,
    ),
  }));
}

// ---------- store ----------

export const useTeam = create<TeamState>((set, get) => ({
  root: null,
  ready: false,
  starting: false,
  kicking: false,
  kickoffDone: false,
  error: null,
  members: [],

  ensureTeam: async (root) => {
    const st = get();
    if (st.starting || (st.root === root && st.ready)) return;
    set({ starting: true, root, ready: false, error: null });
    await ensureListener();

    try {
      // 1. Write the agent definitions (idempotent overwrite).
      for (const role of TEAM_ROLES) {
        await fs.write(agentFilePath(role), role.agentFile);
      }

      // 2. Wait until the server is up AND the agents are registered —
      //    opencode hot-reloads `.opencode/` config, but the first write
      //    races the server start on a fresh workspace.
      const wanted = new Set(TEAM_ROLES.map((r) => r.id));
      const deadline = Date.now() + 20_000;
      for (;;) {
        let have = new Set<string>();
        try {
          const agents: OcAgent[] = await oc.agents();
          have = new Set(agents.map((a) => a.id));
          if ([...wanted].every((id) => have.has(id))) break;
        } catch {
          /* server not up yet */
        }
        if (Date.now() > deadline) {
          throw new Error(
            `agent definitions did not register (have: ${[...have].join(", ") || "none"})`,
          );
        }
        await sleep(500);
      }

      // 3. One session per role: reuse persisted ids when they still exist.
      const persisted = loadPersisted()[root];
      const existing = new Set((await oc.sessions()).map((s) => s.id));
      const sessions: Record<string, string> = {};
      const members: TeamMember[] = [];
      for (const role of TEAM_ROLES) {
        let sid = persisted?.sessions[role.id];
        if (!sid || !existing.has(sid)) {
          const s = await oc.createSession({
            agent: role.id,
            title: `${role.emoji} ${role.label}`,
          });
          sid = s.id;
        }
        sessions[role.id] = sid;
        members.push({
          roleId: role.id,
          sessionId: sid,
          status: "idle",
          activity: null,
          summary: await lastSummary(sid),
          updatedAt: Date.now(),
        });
      }

      const kickoffDone = persisted?.kickoffDone ?? false;
      savePersisted(root, { kickoffDone, sessions });
      set({ members, ready: true, starting: false, kickoffDone });

      // Make the new sessions visible in the chat session picker.
      void useChat.getState().refreshSessions();

      // One chat section per role, each bound to that role's session: four
      // separate conversations, one responsibility each. Re-opening the
      // project re-binds them; `false` keeps the current tab in front.
      for (const role of TEAM_ROLES) {
        useUi.getState().openCenterTab(
          {
            id: agentTabId(role.id),
            kind: "chat",
            title: `${role.emoji} ${role.label}`,
            sessionId: sessions[role.id],
          },
          false,
        );
      }

      // 4. First time in this project: fire the parallel kickoff.
      if (!kickoffDone) {
        // Showcase the team once, on the very first open.
        useUi
          .getState()
          .openCenterTab({ id: "team", kind: "team", title: "Team" });
        await get().kickoff();
      }
    } catch (e) {
      set({ starting: false, error: String(e) });
    }
  },

  kickoff: async () => {
    const { members, kicking } = get();
    if (kicking) return;
    const targets = members.filter((m) => m.sessionId);
    if (!targets.length) return;
    set({ kicking: true, error: null });

    const results = await Promise.allSettled(
      targets.map(async (m) => {
        const role: TeamRole =
          TEAM_ROLES.find((r) => r.id === m.roleId) ?? TEAM_ROLES[0];
        patchMember(set, m.roleId, {
          status: "running",
          activity: "Starting…",
        });
        await oc.prompt(m.sessionId!, role.kickoff);
      }),
    );

    const failed = results.filter((r) => r.status === "rejected");
    if (failed.length === 0) {
      const root = get().root;
      if (root) {
        const prev = loadPersisted()[root];
        savePersisted(root, {
          kickoffDone: true,
          sessions: prev?.sessions ?? Object.fromEntries(
            targets.map((t) => [t.roleId, t.sessionId!]),
          ),
        });
      }
      set({ kicking: false, kickoffDone: true });
    } else {
      const first = (failed[0] as PromiseRejectedResult).reason;
      set({
        kicking: false,
        error: `kickoff failed for ${failed.length} agent(s): ${String(first)}`,
      });
      for (const [i, r] of results.entries()) {
        if (r.status === "rejected") {
          patchMember(set, targets[i].roleId, { status: "error" });
        }
      }
    }
  },

  applyEvent: (e) => {
    const d = (e.data ?? {}) as Record<string, unknown>;
    const sid = typeof d.sessionID === "string" ? d.sessionID : null;
    if (!sid) return;
    const member = get().members.find((m) => m.sessionId === sid);
    if (!member) return;

    switch (e.type) {
      case "session.execution.started":
        patchMember(set, member.roleId, {
          status: "running",
          activity: "Thinking…",
        });
        break;
      case "session.text.started":
      case "session.text.delta":
        patchMember(set, member.roleId, {
          status: "running",
          activity: "Writing…",
        });
        break;
      case "session.tool.input.started": {
        const name = String(d.name ?? "");
        patchMember(set, member.roleId, {
          status: "running",
          activity: describeTool(name).label,
        });
        break;
      }
      case "session.tool.called": {
        const name = String(d.name ?? "");
        const input = d.input as Record<string, unknown> | undefined;
        patchMember(set, member.roleId, {
          status: "running",
          activity: describeTool(name, input).label,
        });
        break;
      }
      case "session.tool.success":
      case "session.tool.failed":
        patchMember(set, member.roleId, {
          status: "running",
          activity: "Thinking…",
        });
        break;
      case "session.text.ended": {
        const text = typeof d.text === "string" ? d.text : "";
        const summary = summarize(text);
        if (summary) {
          patchMember(set, member.roleId, { summary });
        }
        break;
      }
      case "session.execution.succeeded":
        patchMember(set, member.roleId, { status: "done", activity: null });
        break;
      case "session.execution.failed":
        patchMember(set, member.roleId, { status: "error", activity: null });
        break;
      case "session.execution.interrupted":
        patchMember(set, member.roleId, { status: "idle", activity: null });
        break;
      default:
        break;
    }
  },
}));

// Let the chat store tell team sessions apart from the user's own — the
// personal Chat section must never land on a specialist's conversation.
// Registered here (not imported back) because this module already
// imports the chat store.
registerTeamSessions(
  () =>
    new Set(
      useTeam
        .getState()
        .members.map((m) => m.sessionId)
        .filter((id): id is string => !!id),
    ),
);
