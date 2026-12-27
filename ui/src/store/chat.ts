import { create } from "zustand";
import {
  oc,
  onOcEvent,
  onOcStatus,
  type ChatMessage,
  type OcEvent,
  type OcPermission,
  type OcSession,
  type OcStatus,
  type ToolPart,
} from "../lib/opencode";

/** A tool call observed live via the event stream. */
export interface LiveTool {
  id: string;
  name: string;
  status: "running" | "completed" | "error";
  input?: Record<string, unknown>;
  output?: string;
  assistantMessageId?: string;
}

/** In-flight assistant text block. */
export interface StreamingBlock {
  assistantMessageId: string;
  ordinal: number;
  text: string;
}

interface ChatState {
  status: OcStatus;
  sessions: OcSession[];
  activeSessionId: string | null;
  messages: ChatMessage[];
  streaming: StreamingBlock | null;
  liveTools: LiveTool[];
  permissions: OcPermission[];
  busy: boolean;
  error: string | null;
  listenersReady: boolean;
  /** Tool inputs keyed by call id (for HITL diff previews). */
  toolInputs: Record<string, Record<string, unknown>>;
  /** Active model of the current session (`Model.Ref` shape). */
  currentModel: { providerID: string; id: string } | null;

  initListeners: () => Promise<void>;
  refreshStatus: () => Promise<void>;
  refreshSessions: () => Promise<void>;
  selectSession: (id: string) => Promise<void>;
  newSession: () => Promise<void>;
  deleteSession: (id: string) => Promise<void>;
  sendPrompt: (text: string) => Promise<void>;
  interrupt: () => Promise<void>;
  replyPermission: (requestId: string, decision: string) => Promise<void>;
  startServer: (root: string) => Promise<void>;
  stopServer: () => Promise<void>;
  /** Switch the active session's model. */
  setModel: (providerID: string, modelID: string) => Promise<void>;
}

async function loadMessages(sessionId: string): Promise<ChatMessage[]> {
  const resp = await oc.messages(sessionId);
  return resp?.data ?? [];
}

export const useChat = create<ChatState>((set, get) => ({
  status: { state: "disconnected" },
  sessions: [],
  activeSessionId: null,
  messages: [],
  streaming: null,
  liveTools: [],
  permissions: [],
  busy: false,
  error: null,
  listenersReady: false,
  toolInputs: {},
  currentModel: null,

  initListeners: async () => {
    if (get().listenersReady) return;
    set({ listenersReady: true });

    await onOcStatus((status) => {
      set({ status });
      if (status.state !== "running") {
        set({ busy: false, streaming: null });
      }
      if (status.state === "running") {
        void get().refreshSessions();
      }
    });

    await onOcEvent((e) => handleEvent(e, set, get));
  },

  refreshStatus: async () => {
    try {
      set({ status: await oc.status() });
    } catch (e) {
      set({ status: { state: "disconnected", error: String(e) } });
    }
  },

  refreshSessions: async () => {
    try {
      const sessions = await oc.sessions();
      set({ sessions });
      const { activeSessionId } = get();
      const stillThere =
        activeSessionId && sessions.some((s) => s.id === activeSessionId);
      if (!stillThere) {
        const first = sessions[0];
        if (first) {
          await get().selectSession(first.id);
        } else {
          set({ activeSessionId: null, messages: [] });
        }
      }
    } catch {
      // server not running — keep current state
    }
  },

  selectSession: async (id) => {
    set({
      activeSessionId: id,
      messages: [],
      streaming: null,
      liveTools: [],
      permissions: [],
      currentModel: null,
    });
    try {
      set({ messages: await loadMessages(id) });
      set({ permissions: await oc.permissions(id) });
    } catch (e) {
      set({ error: String(e) });
    }
    // Populate the model picker from the session's stored model.
    try {
      const sessions = await oc.sessions();
      const s = sessions.find((x) => x.id === id);
      const m = s?.model as { id?: string; providerID?: string } | undefined;
      if (m?.id && m?.providerID) {
        set({ currentModel: { providerID: m.providerID, id: m.id } });
      }
    } catch {
      /* non-fatal */
    }
  },

  newSession: async () => {
    try {
      const s = await oc.createSession();
      set((st) => ({ sessions: [s, ...st.sessions] }));
      await get().selectSession(s.id);
    } catch (e) {
      set({ error: String(e) });
    }
  },

  deleteSession: async (id) => {
    try {
      await oc.deleteSession(id);
    } catch (e) {
      set({ error: String(e) });
      return;
    }
    const remaining = get().sessions.filter((s) => s.id !== id);
    set({ sessions: remaining });
    if (get().activeSessionId === id) {
      const next = remaining[0];
      if (next) {
        await get().selectSession(next.id);
      } else {
        set({
          activeSessionId: null,
          messages: [],
          streaming: null,
          liveTools: [],
          permissions: [],
          currentModel: null,
        });
      }
    }
  },

  sendPrompt: async (text) => {
    if (!text.trim()) return;
    set({ error: null });

    // A workspace can be opened with no sessions at all — create one on
    // the first message instead of silently dropping the prompt.
    let sessionId = get().activeSessionId;
    if (!sessionId) {
      try {
        const s = await oc.createSession();
        set((st) => ({
          sessions: [s, ...st.sessions],
          activeSessionId: s.id,
          messages: [],
          streaming: null,
          liveTools: [],
          permissions: [],
          currentModel: null,
        }));
        sessionId = s.id;
      } catch (e) {
        set({ error: `Could not create session: ${String(e)}` });
        return;
      }
    }

    try {
      // Optimistic user bubble; authoritative history reloads on completion.
      set((st) => ({
        messages: [
          ...st.messages,
          {
            id: `local-${Date.now()}`,
            type: "user",
            text,
            time: { created: Date.now() },
          },
        ],
        busy: true,
        streaming: null,
        liveTools: [],
      }));
      await oc.prompt(sessionId, text);
    } catch (e) {
      set({ busy: false, error: String(e) });
    }
  },

  interrupt: async () => {
    const { activeSessionId } = get();
    if (!activeSessionId) return;
    try {
      await oc.interrupt(activeSessionId);
    } catch (e) {
      set({ error: String(e) });
    }
  },

  replyPermission: async (requestId, decision) => {
    const { activeSessionId } = get();
    if (!activeSessionId) return;
    try {
      await oc.replyPermission(activeSessionId, requestId, decision);
      set((st) => ({
        permissions: st.permissions.filter((p) => p.id !== requestId),
      }));
    } catch (e) {
      set({ error: String(e) });
    }
  },

  startServer: async (root) => {
    set({ status: { state: "starting" }, error: null });
    try {
      const status = await oc.start(root);
      set({ status });
      await get().refreshSessions();
    } catch (e) {
      set({
        status: { state: "disconnected", error: String(e) },
        error: String(e),
      });
    }
  },

  stopServer: async () => {
    try {
      await oc.stop();
    } catch {
      /* already stopped */
    }
    set({ status: { state: "stopped" }, busy: false, streaming: null });
  },

  setModel: async (providerID, modelID) => {
    const { activeSessionId } = get();
    if (!activeSessionId) return;
    // Optimistic update; corrected by the session.model.selected event.
    set({ currentModel: { providerID, id: modelID } });
    try {
      await oc.setModel(activeSessionId, providerID, modelID);
    } catch (e) {
      set({ error: String(e) });
    }
  },
}));

type SetFn = (
  partial:
    | Partial<ChatState>
    | ((s: ChatState) => Partial<ChatState>),
) => void;
type GetFn = () => ChatState;

/** Reduce one server-sent event into chat state. */
async function handleEvent(e: OcEvent, set: SetFn, get: GetFn): Promise<void> {
  const d = (e.data ?? {}) as Record<string, unknown>;
  const sessionID = d.sessionID as string | undefined;

  // Only care about events for the active session (plus global status).
  const active = get().activeSessionId;
  if (sessionID && active && sessionID !== active) return;

  switch (e.type) {
    case "session.text.started": {
      set({
        streaming: {
          assistantMessageId: String(d.assistantMessageID ?? ""),
          ordinal: Number(d.ordinal ?? 0),
          text: "",
        },
      });
      break;
    }
    case "session.text.delta": {
      const delta = String(d.delta ?? "");
      set((s) => {
        if (!s.streaming) {
          return {
            streaming: {
              assistantMessageId: String(d.assistantMessageID ?? ""),
              ordinal: Number(d.ordinal ?? 0),
              text: delta,
            },
          };
        }
        return {
          streaming: { ...s.streaming, text: s.streaming.text + delta },
        };
      });
      break;
    }
    case "session.text.ended": {
      // Final text is authoritative; fold into history on execution end.
      set({ streaming: null });
      break;
    }
    case "session.reasoning.started":
    case "session.reasoning.delta":
    case "session.reasoning.ended":
      // Reasoning is folded into history on reload; ignore for the live view.
      break;

    case "session.tool.input.started": {
      const id = String(d.id ?? "");
      set((s) => ({
        liveTools: [
          ...s.liveTools.filter((t) => t.id !== id),
          {
            id,
            name: String(d.name ?? "tool"),
            status: "running",
            assistantMessageId: String(d.assistantMessageID ?? ""),
          },
        ],
      }));
      break;
    }
    case "session.tool.input.ended": {
      // Capture the raw input JSON for HITL diff previews.
      const id = String(d.id ?? "");
      const raw = d.text;
      if (id && typeof raw === "string") {
        try {
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          set((s) => ({
            toolInputs: { ...s.toolInputs, [id]: parsed },
          }));
        } catch {
          /* non-JSON input */
        }
      }
      break;
    }
    case "session.tool.called": {
      const id = String(d.id ?? "");
      const input = d.input as Record<string, unknown> | undefined;
      set((s) => ({
        liveTools: s.liveTools.map((t) =>
          t.id === id
            ? {
                ...t,
                input: input ?? t.input,
                name: String(d.name ?? t.name),
              }
            : t,
        ),
        toolInputs: input ? { ...s.toolInputs, [id]: input } : s.toolInputs,
      }));
      break;
    }
    case "session.tool.success": {
      const id = String(d.id ?? "");
      const content = (d.content as Array<{ type: string; text?: string }>) ?? [];
      const output = content.map((c) => c.text ?? "").join("").trim();
      set((s) => ({
        liveTools: s.liveTools.map((t) =>
          t.id === id ? { ...t, status: "completed", output } : t,
        ),
      }));
      break;
    }
    case "session.tool.failed": {
      const id = String(d.id ?? "");
      set((s) => ({
        liveTools: s.liveTools.map((t) =>
          t.id === id
            ? { ...t, status: "error", output: String(d.error ?? "failed") }
            : t,
        ),
      }));
      break;
    }

    case "session.execution.started": {
      set({ busy: true, streaming: null, liveTools: [] });
      break;
    }    case "session.execution.succeeded":
    case "session.execution.failed":
    case "session.execution.interrupted": {
      set({ busy: false, streaming: null, liveTools: [] });
      // Reload authoritative history (assistant parts, tools, reasoning).
      const sid = get().activeSessionId;
      if (sid) {
        try {
          set({ messages: await loadMessages(sid) });
        } catch {
          /* keep optimistic view */
        }
      }
      break;
    }

    case "session.model.selected": {
      // Server confirms a model switch: {sessionID, model: {id, providerID}}.
      const model = d.model as { id?: string; providerID?: string } | undefined;
      if (model?.id && model?.providerID) {
        set({ currentModel: { providerID: model.providerID, id: model.id } });
      }
      break;
    }

    case "session.deleted": {
      // Session removed (possibly from another client): drop it from the
      // list and fall back to another one if it was active.
      const deleted = String(d.sessionID ?? d.id ?? "");
      if (deleted) {
        const st = get();
        const remaining = st.sessions.filter((s) => s.id !== deleted);
        set({ sessions: remaining });
        if (st.activeSessionId === deleted) {
          const next = remaining[0];
          if (next) {
            await get().selectSession(next.id);
          } else {
            set({
              activeSessionId: null,
              messages: [],
              streaming: null,
              liveTools: [],
              permissions: [],
              currentModel: null,
            });
          }
        }
      }
      break;
    }

    case "permission.asked": {
      const perm = d as unknown as OcPermission;
      if (perm?.id) {
        set((s) => ({
          permissions: s.permissions.some((p) => p.id === perm.id)
            ? s.permissions
            : [...s.permissions, perm],
        }));
      }
      break;
    }
    case "permission.replied": {
      const id = String(d.id ?? d.requestID ?? "");
      if (id) {
        set((s) => ({
          permissions: s.permissions.filter((p) => p.id !== id),
        }));
      }
      break;
    }

    default:
      break;
  }
}

// Re-export for consumers that only need the type.
export type { ChatMessage, ToolPart };
