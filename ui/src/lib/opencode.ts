import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { AttachSpec } from "./tauri";

// ---------- Types (mirror crates/opencode_client) ----------

export interface OcStatus {
  state: "starting" | "running" | "exited" | "stopped" | "disconnected";
  url?: string | null;
  exitCode?: number | null;
  error?: string | null;
}

/** Cumulative token counters (`TokenUsage.Info` on sessions/events). */
export interface TokenTotals {
  input?: number;
  output?: number;
  reasoning?: number;
  cache?: { read?: number; write?: number };
}

/**
 * Run bookkeeping on the session record: `busy` is stamped when a run
 * starts, `idle` when it ends. A server killed mid-run never clears it,
 * so a run also has to look recent to count as live.
 */
export interface OcSessionTime {
  created?: number;
  updated?: number;
  busy?: number;
  idle?: number;
}

export interface OcSession {
  id: string;
  title?: string | null;
  agent?: string | null;
  model?: unknown;
  /** Lifetime spend of the session, in USD. */
  cost?: number | null;
  /** Lifetime token totals of the session. */
  tokens?: TokenTotals | null;
  time?: OcSessionTime | null;
}

/** An agent known to the server (built-in or `.opencode/agents/*.md`). */
export interface OcAgent {
  id: string;
  name?: string;
  description?: string;
  mode?: "primary" | "subagent" | "all";
  color?: string;
  hidden?: boolean;
}

export interface OcEvent {
  type: string;
  data: Record<string, unknown>;
  id?: string | null;
}

export interface OcPermission {
  id: string;
  sessionID: string;
  action: string;
  resources: string[];
  message?: string | null;
  save?: string[];
  source?: unknown;
}

/** Message part shapes from `GET /api/session/{id}/message`. */
export interface ToolPart {
  type: "tool";
  id: string;
  name: string;
  state: {
    status: "streaming" | "running" | "completed" | "error";
    input?: Record<string, unknown>;
    content?: Array<{ type: string; text?: string }>;
    metadata?: Record<string, unknown>;
  };
  time?: Record<string, number>;
}

export interface TextPart {
  type: "text";
  text: string;
}

export interface ReasoningPart {
  type: "reasoning";
  text: string;
}

export type AssistantPart = TextPart | ReasoningPart | ToolPart;

/** Attachment as stored in message history (the server inlines files). */
export interface MessageFile {
  data?: string;
  mime?: string;
  name?: string;
  source?: { type: string; uri?: string };
}

export interface ChatMessage {
  id: string;
  type: string;
  time?: Record<string, number>;
  /** user messages */
  text?: string;
  /** attachments on user messages */
  files?: MessageFile[];
  /** assistant messages */
  content?: AssistantPart[];
  agent?: string;
  model?: unknown;
}

// ---------- Commands ----------

// ---------- Models ----------

export interface OcModel {
  id: string;
  modelID: string;
  providerID: string;
  name: string;
  enabled: boolean;
  status?: string;
  limit?: { context?: number; input?: number; output?: number };
  cost?: unknown[];
}

export interface OcIntegration {
  id: string;
  name: string;
  methods: Array<{
    id?: string;
    type: "key" | "env" | "oauth" | "command" | string;
    label?: string;
  }>;
  connections: unknown[];
}

export interface OcCredential {
  id: string;
  integrationID: string;
  label: string;
  active: boolean;
}

export const oc = {
  start: (root: string) => invoke<OcStatus>("opencode_start", { root }),
  stop: () => invoke<void>("opencode_stop"),
  status: () => invoke<OcStatus>("opencode_status"),
  sessions: () => invoke<OcSession[]>("opencode_sessions"),
  createSession: (opts?: { agent?: string; title?: string }) =>
    invoke<OcSession>("opencode_session_create", opts ?? {}),
  agents: () => invoke<OcAgent[]>("opencode_agents"),
  messages: (sessionId: string) =>
    invoke<{ data: ChatMessage[] }>("opencode_messages", { sessionId }),
  prompt: (sessionId: string, text: string, files?: AttachSpec[]) =>
    invoke<void>("opencode_prompt", { sessionId, text, files }),
  interrupt: (sessionId: string) =>
    invoke<void>("opencode_interrupt", { sessionId }),
  permissions: (sessionId: string) =>
    invoke<OcPermission[]>("opencode_permissions", { sessionId }),
  replyPermission: (sessionId: string, requestId: string, decision: string) =>
    invoke<void>("opencode_permission_reply", {
      sessionId,
      requestId,
      decision,
    }),

  // Models
  models: () => invoke<OcModel[]>("opencode_models"),
  defaultModel: () => invoke<OcModel | null>("opencode_default_model"),
  setModel: (sessionId: string, providerId: string, modelId: string) =>
    invoke<void>("opencode_set_model", {
      sessionId,
      providerId,
      modelId,
    }),

  // Sign-in / API keys
  integrations: () => invoke<OcIntegration[]>("opencode_integrations"),
  credentials: () => invoke<OcCredential[]>("opencode_credentials"),
  deleteSession: (sessionId: string) =>
    invoke<void>("opencode_delete_session", { sessionId }),
  connectKey: (integrationId: string, key: string, label?: string) =>
    invoke<void>("opencode_connect_key", { integrationId, key, label }),
  oauthBegin: (integrationId: string, methodId: string) =>
    invoke<{ attemptID: string; url: string; instructions?: string }>(
      "opencode_oauth_begin",
      { integrationId, methodId },
    ),
  oauthStatus: (integrationId: string, attemptId: string) =>
    invoke<{ status: "pending" | "complete" | "failed" | "expired"; message?: string }>(
      "opencode_oauth_status",
      { integrationId, attemptId },
    ),
  deleteCredential: (credentialId: string) =>
    invoke<void>("opencode_delete_credential", { credentialId }),
  activateCredential: (credentialId: string) =>
    invoke<void>("opencode_activate_credential", { credentialId }),
  openUrl: (url: string) => invoke<void>("open_url", { url }),
};

// ---------- Events ----------

export function onOcEvent(cb: (e: OcEvent) => void): Promise<UnlistenFn> {
  return listen<OcEvent>("opencode-event", (e) => cb(e.payload));
}

export function onOcStatus(cb: (s: OcStatus) => void): Promise<UnlistenFn> {
  return listen<OcStatus>("opencode-status", (e) => cb(e.payload));
}
