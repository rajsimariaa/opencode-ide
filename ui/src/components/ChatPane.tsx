import { useEffect, useMemo, useRef, useState } from "react";
import { attach, fs, type AttachSpec, type FileDiff } from "../lib/tauri";
import { toFileDiff } from "../lib/diff";
import type { ChatMessage } from "../lib/opencode";
import { formatTokens } from "../lib/format";
import { describeTool } from "../lib/toolDesc";
import {
  isMentionTyping,
  matchTeamRoles,
  parseTeamMention,
  roleForTabId,
  TEAM_ROLES,
} from "../lib/team";
import { useUi, type CenterTab } from "../store";
import { contextLimitFor, useChat, type LiveTool } from "../store/chat";
import { useTeam } from "../store/team";
import { DiffView } from "./DiffView";
import { ModelPicker } from "./ModelPicker";

/** Composer attachment: an AttachSpec plus a local id for keyed removal. */
interface ComposerAttachment extends AttachSpec {
  id: string;
}

/** Mirrors the backend caps (src-tauri/commands/attach.rs). */
const MAX_ATTACHMENTS = 10;
const MAX_INLINE_BYTES = 10 * 1024 * 1024;

let attachSeq = 0;
const nextAttachId = () => `att-${++attachSeq}`;

/** Same extension→MIME map as the backend, for preview gating only. */
function mimeFromName(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  switch (ext) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "bmp":
      return "image/bmp";
    case "svg":
      return "image/svg+xml";
    case "ico":
      return "image/x-icon";
    default:
      return "application/octet-stream";
  }
}

/** Read a dropped/pasted File into an inline (base64) attachment. */
function fileToInline(file: File): Promise<ComposerAttachment> {  return new Promise((resolve, reject) => {
    if (file.size > MAX_INLINE_BYTES) {
      reject(new Error(`${file.name} is larger than 10 MB`));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result); // data:<mime>;base64,<b64>
      const comma = url.indexOf(",");
      const semi = url.indexOf(";");
      if (comma < 0 || semi < 0) {
        reject(new Error(`Could not read ${file.name}`));
        return;
      }
      resolve({
        id: nextAttachId(),
        name: file.name,
        mime: url.slice(5, semi) || file.type || "application/octet-stream",
        kind: "inline",
        data: url.slice(comma + 1),
        preview: url,
      });
    };
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

// ---------- sub-components ----------

function ToolLog({ tool }: { tool: { name: string; status: string; input?: Record<string, unknown>; output?: string } }) {
  const [open, setOpen] = useState(false);
  const desc = useMemo(
    () => describeTool(tool.name, tool.input),
    [tool.name, tool.input],
  );

  const statusColor =
    tool.status === "error"
      ? "text-red-400"
      : tool.status === "completed"
        ? "text-green-400"
        : "text-amber-400";
  const statusGlyph =
    tool.status === "error" ? "✕" : tool.status === "completed" ? "✓" : "◌";

  return (
    <div className="my-0.5">
      {/* One compact line: verb + specifics; raw input lives behind ▸. */}
      <button
        className="flex w-full items-center gap-2 rounded px-1.5 py-0.5 text-left hover:bg-zinc-900/70"
        onClick={() => setOpen((o) => !o)}
        title={`${desc.label}${desc.detail ? ` — ${desc.detail}` : ""}`}
      >
        <span className={`${statusColor} ${tool.status === "running" ? "animate-spin" : ""}`}>
          {statusGlyph}
        </span>
        <span className="shrink-0 font-medium text-zinc-300">{desc.label}</span>
        {desc.detail && (
          <span className="truncate font-mono text-[11px] text-zinc-500">
            {desc.detail}
          </span>
        )}
        <span className="ml-auto shrink-0 text-[10px] text-zinc-600">
          {open ? "▾" : "▸"}
        </span>
      </button>
      {open && (
        <div className="ml-5 border-l border-zinc-800 px-2 py-1">
          {tool.input && (
            <pre className="mb-1 overflow-auto whitespace-pre-wrap text-[11px] leading-4 text-zinc-500">
              {JSON.stringify(tool.input, null, 2)}
            </pre>
          )}
          {tool.output && (
            <pre className="overflow-auto whitespace-pre-wrap text-[11px] leading-4 text-zinc-500">
              {tool.output}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

/** Propose a diff for an edit/write permission by comparing input vs disk. */
function useProposedDiff(
  toolInput: Record<string, unknown> | undefined,
): { path: string; diff: FileDiff } | null {
  const [result, setResult] = useState<{ path: string; diff: FileDiff } | null>(null);

  useEffect(() => {
    let cancelled = false;
    setResult(null);
    if (!toolInput) return;

    const path = (toolInput.path ?? toolInput.filePath) as string | undefined;
    if (!path) return;

    // `write` tool: full new content. `edit` tool: oldText/newText pair.
    const newContent = toolInput.content as string | undefined;
    const oldText = toolInput.oldText as string | undefined;
    const newText = toolInput.newText as string | undefined;

    (async () => {
      try {
        let old = "";
        const rel = await relPath(path);
        try {
          old = (await fs.read(rel)).content;
        } catch {
          old = ""; // new file
        }
        if (cancelled) return;

        if (typeof newText === "string" && typeof oldText === "string") {
          // edit tool: preview oldText -> newText within the file.
          const after = old.replace(oldText, newText);
          setResult({ path: rel, diff: toFileDiff(rel, old, after) });
        } else if (typeof newContent === "string") {
          setResult({ path: rel, diff: toFileDiff(rel, old, newContent) });
        }
      } catch {
        /* preview unavailable — card still works without diff */
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [toolInput]);

  return result;
}

/** Convert an absolute path from tool input into a workspace-relative one. */
async function relPath(abs: string): Promise<string> {
  const root = useUi.getState().workspaceRoot;
  if (!root) return abs;
  const normRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
  const normAbs = abs.replace(/\\/g, "/");
  if (normAbs.startsWith(normRoot + "/")) return normAbs.slice(normRoot.length + 1);
  return abs;
}

function PermissionCard({ perm }: { perm: import("../lib/opencode").OcPermission }) {
  const replyPermission = useChat((s) => s.replyPermission);
  const toolInputs = useChat((s) => s.toolInputs);
  const source = perm.source as { type?: string; id?: string } | undefined;
  const toolInput =
    source?.type === "tool" && source.id ? toolInputs[source.id] : undefined;
  const proposed = useProposedDiff(toolInput);
  const [showDiff, setShowDiff] = useState(true);

  const isEdit =
    perm.action.includes("edit") ||
    perm.action.includes("write") ||
    perm.action.includes("patch") ||
    Boolean(proposed);

  return (
    <div className="my-2 rounded border border-amber-800/70 bg-amber-950/30 p-3">
      <div className="flex items-center gap-2 text-xs">
        <span className="rounded bg-amber-900/70 px-1.5 py-0.5 font-semibold uppercase text-amber-300">
          Approval needed
        </span>
        <span className="font-mono text-amber-200">{perm.action}</span>
      </div>
      {perm.message && <p className="mt-1.5 text-sm text-zinc-300">{perm.message}</p>}
      {perm.resources.length > 0 && (
        <ul className="mt-1 font-mono text-xs text-zinc-500">
          {perm.resources.map((r) => (
            <li key={r}>• {r}</li>
          ))}
        </ul>
      )}

      {isEdit && proposed && (
        <div className="mt-2 overflow-hidden rounded border border-zinc-800">
          <button
            className="w-full bg-zinc-900 px-2 py-1 text-left text-xs text-zinc-400 hover:text-zinc-200"
            onClick={() => setShowDiff((v) => !v)}
          >
            {showDiff ? "▾" : "▸"} Proposed changes to {proposed.path}
          </button>
          {showDiff && (
            <div className="max-h-72 overflow-auto bg-zinc-950">
              <DiffView diff={proposed.diff} />
            </div>
          )}
        </div>
      )}

      <div className="mt-3 flex gap-2">
        <button
          className="rounded bg-green-700 px-3 py-1 text-sm font-medium text-white hover:bg-green-600"
          onClick={() => void replyPermission(perm.id, "once")}
        >
          Accept
        </button>
        <button
          className="rounded bg-zinc-700 px-3 py-1 text-sm text-zinc-200 hover:bg-zinc-600"
          onClick={() => void replyPermission(perm.id, "always")}
          title="Accept and remember for this project"
        >
          Always allow
        </button>
        <button
          className="rounded bg-red-800 px-3 py-1 text-sm text-white hover:bg-red-700"
          onClick={() => void replyPermission(perm.id, "reject")}
        >
          Reject
        </button>
      </div>
    </div>
  );
}

function AssistantPartView({ part }: { part: import("../lib/opencode").AssistantPart }) {
  if (part.type === "text") {
    return (
      <p className="my-1 whitespace-pre-wrap text-sm leading-6 text-zinc-200">
        {part.text}
      </p>
    );
  }
  if (part.type === "reasoning") {
    return (
      <details className="my-1 text-xs text-zinc-500">
        <summary className="cursor-pointer select-none">Reasoning</summary>
        <pre className="mt-1 whitespace-pre-wrap">{part.text}</pre>
      </details>
    );
  }
  return (
    <ToolLog
      tool={{
        name: part.name,
        status: part.state?.status ?? "running",
        input: part.state?.input,
        output: (part.state?.content ?? [])
          .map((c) => c.text ?? "")
          .join("")
          .trim(),
      }}
    />
  );
}

function MessageView({
  msg,
  onImage,
}: {
  msg: ChatMessage;
  onImage: (src: string) => void;
}) {
  if (msg.type === "user") {
    const files = msg.files ?? [];
    return (
      <div className="my-2 flex justify-end">
        <div className="max-w-[85%] rounded-lg bg-cyan-950/60 px-3 py-1.5">
          {msg.text && (
            <p className="whitespace-pre-wrap text-sm text-cyan-50">{msg.text}</p>
          )}
          {files.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-2">
              {files.map((f, i) => {
                const isImg = !!f.data && (f.mime ?? "").startsWith("image/");
                const src = isImg ? `data:${f.mime};base64,${f.data}` : "";
                return isImg ? (
                  <img
                    key={i}
                    src={src}
                    alt={f.name ?? "attachment"}
                    className="max-h-44 max-w-56 cursor-zoom-in rounded-lg border border-cyan-800 object-contain"
                    onClick={() => onImage(src)}
                  />
                ) : (
                  <span
                    key={i}
                    className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 font-mono text-xs text-zinc-300"
                    title={f.name}
                  >
                    📎 {f.name ?? "attachment"}
                  </span>
                );
              })}
            </div>
          )}
        </div>
      </div>
    );
  }
  if (msg.type === "assistant") {
    return (
      <div className="my-2">
        {(msg.content ?? []).map((part, i) => (
          <AssistantPartView key={i} part={part} />
        ))}
      </div>
    );
  }
  // system / compaction / etc: collapse into a faint line
  return (
    <div className="my-1 text-center text-[10px] uppercase tracking-wide text-zinc-700">
      {msg.type}
    </div>
  );
}

function LiveToolList({ tools }: { tools: LiveTool[] }) {
  if (tools.length === 0) return null;
  return (
    <div className="my-2">
      {tools.map((t) => (
        <ToolLog key={t.id} tool={t} />
      ))}
    </div>
  );
}

// ---------- main pane ----------

/** Live status pill for a team section (mirrors the Team panel badges). */
const ROLE_STATUS: Record<string, { label: string; cls: string }> = {
  idle: { label: "idle", cls: "bg-zinc-800 text-zinc-400" },
  running: { label: "working", cls: "bg-amber-950 text-amber-300" },
  done: { label: "done", cls: "bg-green-950 text-green-400" },
  error: { label: "error", cls: "bg-red-950 text-red-400" },
};

export function ChatPane({ tab }: { tab?: CenterTab }) {
  const {
    status,
    sessions,
    activeSessionId,
    messages,
    streaming,
    liveTools,
    permissions,
    busy,
    error,
    currentModel,
    models,
    contextTokens,
    workingSince,
    activity,
    runResult,
    selectSession,
    newSession,
    deleteSession,
    sendPrompt,
    interrupt,
    setModel,
  } = useChat();

  // Which conversation this section shows (agent sections stay bound to
  // their role's session even after switching around).
  const bindTab = (sessionId: string | null) => {
    if (tab) useUi.getState().setTabSession(tab.id, sessionId);
  };
  // True when this tab *is* a specialist's section (its own session).
  const isAgentSection = roleForTabId(tab?.id) != null;
  // The responsibility header follows the conversation on screen: it shows
  // whichever team member owns the active session (so a specialist's
  // section, or the main Chat after a `/agent` mention, is labelled right).
  const member = useTeam(
    (s) => s.members.find((m) => m.sessionId === activeSessionId) ?? null,
  );
  const role = member
    ? (TEAM_ROLES.find((r) => r.id === member.roleId) ?? null)
    : null;

  const [input, setInput] = useState("");
  // `/agent` mention popup state.
  const [mentionIdx, setMentionIdx] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const scrollRef = useRef<HTMLDivElement>(null);

  // Auto-scroll on new content.
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, streaming, liveTools, permissions]);

  // 1 Hz ticker while an agent run is active (drives the elapsed counter).
  useEffect(() => {
    if (workingSince == null) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [workingSince]);

  const elapsed =
    workingSince != null ? Math.max(0, Math.floor((now - workingSince) / 1000)) : 0;

  /** Surface a composer error in the chat's error banner. */
  const composerError = (msg: string) => useChat.setState({ error: msg });

  /** Add files from paste/drop (always inline base64 — they have no path). */
  const addInlineFiles = async (files: File[]) => {
    let rejected: string | null = null;
    const added: ComposerAttachment[] = [];
    for (const f of files) {
      if (attachments.length + added.length >= MAX_ATTACHMENTS) {
        rejected = `Maximum ${MAX_ATTACHMENTS} attachments`;
        break;
      }
      try {
        added.push(await fileToInline(f));
      } catch (e) {
        rejected = String(e instanceof Error ? e.message : e);
      }
    }
    if (added.length) setAttachments((l) => [...l, ...added]);
    if (rejected) composerError(rejected);
  };

  /** Native file picker (path-based attachments; server reads via file://). */
  const pickFiles = async () => {
    try {
      const picked = await attach.pick("any");
      if (!picked.length) return; // dialog cancelled
      const added: ComposerAttachment[] = [];
      for (const p of picked) {
        if (attachments.length + added.length >= MAX_ATTACHMENTS) {
          composerError(`Maximum ${MAX_ATTACHMENTS} attachments`);
          break;
        }
        if (added.some((a) => a.path === p.path)) continue;
        added.push({
          id: nextAttachId(),
          name: p.name,
          kind: "path",
          path: p.path,
        });
      }
      if (added.length) {
        setAttachments((l) => [...l, ...added]);
        // Thumbnails for picked images arrive async.
        for (const entry of added) {
          if (entry.path && mimeFromName(entry.name).startsWith("image/")) {
            attach
              .read(entry.path)
              .then((r) =>
                setAttachments((l) =>
                  l.map((x) =>
                    x.id === entry.id
                      ? { ...x, preview: `data:${r.mime};base64,${r.data}` }
                      : x,
                  ),
                ),
              )
              .catch(() => {
                /* oversized preview — chip stays icon-only */
              });
          }
        }
      }
    } catch (e) {
      composerError(String(e instanceof Error ? e.message : e));
    }
  };

  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData.files ?? []);
    if (!files.length) return; // plain-text paste keeps default behavior
    e.preventDefault();
    void addInlineFiles(files);
  };

  const send = async () => {
    const text = input.trim();
    if ((!text && attachments.length === 0) || busy) return;
    const specs: AttachSpec[] = attachments.map((a) =>
      a.kind === "path"
        ? { name: a.name, kind: "path", path: a.path }
        : { name: a.name, kind: "inline", mime: a.mime, data: a.data },
    );

    // "/design task" routes the task to that team member's own session.
    let target = text;
    const mention = parseTeamMention(text);
    if (mention) {
      if (!mention.task) {
        composerError(
          `Add a task after /${mention.role.id} — e.g. /${mention.role.id} fix the settings page`,
        );
        return;
      }
      const member = useTeam
        .getState()
        .members.find((m) => m.roleId === mention.role.id);
      if (!member?.sessionId) {
        composerError(
          `The ${mention.role.label} agent is not ready in this workspace yet — open the Team tab.`,
        );
        return;
      }
      if (member.sessionId !== useChat.getState().activeSessionId) {
        await useChat.getState().selectSession(member.sessionId);
      }
      // This section now shows the specialist's conversation.
      bindTab(member.sessionId);
      target = mention.task;
    }

    setInput("");
    await sendPrompt(target, specs);
    // The section follows the session the prompt went to (it may have been
    // created just now, or switched by an /agent mention).
    bindTab(useChat.getState().activeSessionId);
    // Clear only on success (sendPrompt surfaces failures in `error`).
    if (!useChat.getState().error) setAttachments([]);
  };

  const connected = status.state === "running";
  const showThinking = busy && !streaming && liveTools.length === 0;

  // `/agent` mention popup: visible while typing a bare `/name` token.
  const mentionMatches =
    !mentionDismissed && isMentionTyping(input) ? matchTeamRoles(input) : [];
  const mentionActive = Math.min(
    mentionIdx,
    Math.max(0, mentionMatches.length - 1),
  );
  const completeMention = (roleId: string) => {
    setInput(`/${roleId} `);
    setMentionIdx(0);
    setMentionDismissed(false);
    composerRef.current?.focus();
  };

  // Context-window readout: latest prompt size vs the model's limit.
  const contextLimit = contextLimitFor(models, currentModel);
  const contextPct =
    contextTokens != null && contextLimit
      ? Math.min(999, Math.round((contextTokens / contextLimit) * 100))
      : null;

  return (
    <div
      className={`flex h-full flex-col ${dragOver ? "ring-2 ring-inset ring-cyan-600" : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        const files = Array.from(e.dataTransfer.files ?? []);
        if (files.length) void addInlineFiles(files);
      }}
    >
      {/* Session bar */}
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-zinc-800 bg-zinc-900/40 px-3">
        <select
          className="max-w-72 truncate rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-300 outline-none"
          value={activeSessionId ?? ""}
          onChange={(e) => {
            bindTab(e.target.value);
            void selectSession(e.target.value);
          }}
          disabled={!connected}
        >
          {sessions.length === 0 && <option value="">No session yet</option>}
          {sessions.map((s) => (
            <option key={s.id} value={s.id}>
              {s.title || s.id}
            </option>
          ))}
        </select>
        <button
          className="rounded border border-zinc-800 px-2 py-1 text-xs text-zinc-400 hover:bg-zinc-800 disabled:opacity-40"
          onClick={async () => {
            await newSession();
            if (isAgentSection) bindTab(useChat.getState().activeSessionId);
          }}
          disabled={!connected}
          title="Start a new session"
        >
          + New
        </button>
        <button
          className="rounded border border-zinc-800 px-2 py-1 text-xs text-zinc-400 hover:border-red-800 hover:bg-red-950/50 hover:text-red-400 disabled:opacity-40"
          onClick={() => {
            if (!activeSessionId) return;
            const s = sessions.find((x) => x.id === activeSessionId);
            const label = s?.title || activeSessionId;
            if (
              window.confirm(
                `Delete session "${label}"?\n\nThis removes its entire chat history and cannot be undone.`,
              )
            ) {
              void deleteSession(activeSessionId).then(() => {
                // Re-resolve what this section shows after the removal.
                if (isAgentSection) bindTab(useChat.getState().activeSessionId);
                else bindTab(null);
              });
            }
          }}
          disabled={!connected || !activeSessionId}
          title="Delete this session"
        >
          🗑
        </button>
        {activeSessionId && (
          <ModelPicker
            current={currentModel}
            disabled={!connected}
            onPick={(providerID, modelID) => void setModel(providerID, modelID)}
          />
        )}
        {contextPct != null && contextTokens != null && contextLimit && (
          <span
            className={`rounded px-2 py-0.5 font-mono text-xs ${
              contextPct >= 90
                ? "bg-red-950 text-red-300"
                : contextPct >= 70
                  ? "bg-amber-950 text-amber-300"
                  : "bg-zinc-800 text-zinc-300"
            }`}
            title={`${contextTokens.toLocaleString()} of ${contextLimit.toLocaleString()} tokens used in the model's context window`}
          >
            Context {formatTokens(contextTokens)} · {contextPct}%
          </span>
        )}
        {workingSince != null && (
          <span
            className="flex items-center gap-1.5 rounded bg-amber-950 px-2 py-0.5 text-xs text-amber-300"
            title="OpenCode is working"
          >
            <span className="work-dot h-1.5 w-1.5 rounded-full bg-amber-400" />
            {activity ?? "Working"}
            {elapsed > 0 ? ` · ${elapsed}s` : ""}
          </span>
        )}
        <span
          className={`ml-auto text-xs ${
            status.state === "running"
              ? "text-green-500"
              : status.state === "starting"
                ? "text-amber-500"
                : "text-zinc-500"
          }`}
        >
          {status.state === "running" ? "● connected" : `○ ${status.state}`}
        </span>
      </div>

      {/* Responsibility header — only on a specialist's section */}
      {role && (
        <div className="flex shrink-0 items-center gap-2 border-b border-zinc-800 bg-zinc-900/40 px-3 py-1.5 text-[11px]">
          <span
            className="text-sm leading-none"
            style={{ color: role.color }}
            aria-hidden
          >
            {role.emoji}
          </span>
          <span className="font-medium text-zinc-100">{role.label}</span>
          <span className="truncate text-zinc-500">
            responsible for {role.purpose.toLowerCase()}
          </span>
          {member && (
            <span
              className={`ml-auto rounded px-1.5 py-0.5 text-[10px] ${ROLE_STATUS[member.status].cls}`}
            >
              {member.status === "running" && (
                <span className="work-dot mr-1 inline-block h-1.5 w-1.5 rounded-full bg-amber-400 align-middle" />
              )}
              {ROLE_STATUS[member.status].label}
            </span>
          )}
        </div>
      )}

      {/* Indeterminate progress shimmer while the agent runs */}
      {busy && <div className="work-shimmer" aria-hidden />}

      {/* Messages */}
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-auto px-4 py-2">
        {!connected && (
          <div className="mt-8 text-center text-sm text-zinc-500">
            {status.state === "starting"
              ? "Starting OpenCode server…"
              : status.error
                ? `OpenCode disconnected: ${status.error}`
                : "OpenCode is not running. Open a workspace to start it."}
          </div>
        )}
        {connected && messages.length === 0 && !streaming && (
          <div className="mt-8 text-center text-sm text-zinc-600">
            {activeSessionId
              ? "Send a message to start working with OpenCode."
              : "No session yet — send a message below to create one."}
          </div>
        )}
        {messages.map((m) => (
          <MessageView key={m.id} msg={m} onImage={setLightbox} />
        ))}
        <LiveToolList tools={liveTools} />
        {showThinking && (
          <div className="my-2 flex items-center gap-3 text-sm text-zinc-400">
            <span className="flex items-end gap-1">
              <span className="think-dot" />
              <span className="think-dot" />
              <span className="think-dot" />
            </span>
            <span>{activity ?? "Working…"}</span>
          </div>
        )}
        {streaming && (
          <div className="my-2">
            <p className="whitespace-pre-wrap text-sm leading-6 text-zinc-200">
              {streaming.text}
              <span className="ml-0.5 inline-block h-4 w-1.5 animate-pulse bg-cyan-500 align-middle" />
            </p>
          </div>
        )}
        {permissions.map((p) => (
          <PermissionCard key={p.id} perm={p} />
        ))}
        {runResult && (
          <div
            className={`result-bar my-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border px-3 py-2 font-mono text-xs ${
              runResult.status === "ok"
                ? "border-green-900 bg-green-950/40 text-green-400"
                : runResult.status === "failed"
                  ? "border-red-900 bg-red-950/40 text-red-400"
                  : "border-amber-900 bg-amber-950/40 text-amber-400"
            }`}
            title="Run statistics"
          >
            <span className="font-semibold">
              {runResult.status === "ok"
                ? "✓ Done"
                : runResult.status === "failed"
                  ? "✕ Failed"
                  : "■ Stopped"}
            </span>
            <span>{runResult.durationSec.toFixed(1)}s</span>
            <span className="opacity-40">·</span>
            <span>
              {runResult.totalTokens >= 1000
                ? `${(runResult.totalTokens / 1000).toFixed(1)}k`
                : runResult.totalTokens}{" "}
              tokens
            </span>
            <span className="opacity-40">·</span>
            <span>{Math.round(runResult.tokPerSec)} tok/s</span>
          </div>
        )}
        {error && (
          <div className="my-2 rounded border border-red-900 bg-red-950/40 px-3 py-2 text-xs text-red-400">
            {error}
          </div>
        )}
      </div>

      {/* Prompt box */}
      <div className="relative shrink-0 border-t border-zinc-800 p-3">
        {mentionMatches.length > 0 && (
          <div className="absolute bottom-full left-3 z-20 mb-1 w-[26rem] max-w-[calc(100%-1.5rem)] overflow-hidden rounded border border-zinc-700 bg-zinc-900 shadow-2xl">
            <div className="border-b border-zinc-800 px-3 py-1 text-[10px] uppercase tracking-wide text-zinc-600">
              Assign to an agent — Enter selects, then type the task
            </div>
            {mentionMatches.map((r, i) => (
              <button
                key={r.id}
                className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs ${
                  i === mentionActive ? "bg-zinc-800" : "hover:bg-zinc-800/60"
                }`}
                onMouseEnter={() => setMentionIdx(i)}
                onClick={() => completeMention(r.id)}
              >
                <span>{r.emoji}</span>
                <span className="font-mono text-cyan-300">/{r.id}</span>
                <span className="truncate text-zinc-500">{r.purpose}</span>
              </button>
            ))}
          </div>
        )}
        {attachments.length > 0 && (
          <div className="mb-2 flex flex-wrap gap-2">
            {attachments.map((a) => (
              <div
                key={a.id}
                className="group relative flex items-center gap-2 rounded-lg border border-zinc-700 bg-zinc-900 py-1 pl-1 pr-7"
                title={a.name}
              >
                {a.preview ? (
                  <img
                    src={a.preview}
                    alt={a.name}
                    className="h-9 w-9 rounded object-cover"
                  />
                ) : (
                  <span className="flex h-9 w-9 items-center justify-center rounded bg-zinc-800 text-base">
                    📄
                  </span>
                )}
                <span className="max-w-44 truncate font-mono text-xs text-zinc-300">
                  {a.name}
                </span>
                <button
                  className="absolute right-1 top-1/2 -translate-y-1/2 rounded px-1 text-zinc-500 hover:text-red-400"
                  onClick={() =>
                    setAttachments((l) => l.filter((x) => x.id !== a.id))
                  }
                  aria-label={`Remove ${a.name}`}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="flex items-end gap-2">
          <button
            className="h-10 w-10 shrink-0 rounded border border-zinc-800 bg-zinc-900 text-lg text-zinc-400 hover:border-cyan-700 hover:text-cyan-300 disabled:opacity-40"
            onClick={() => void pickFiles()}
            disabled={!connected}
            title="Attach files (or paste / drag & drop)"
          >
            📎
          </button>
          <textarea
            ref={composerRef}
            className="h-20 flex-1 resize-none rounded border border-zinc-800 bg-zinc-900 p-2 text-sm text-zinc-200 outline-none focus:border-cyan-700 disabled:opacity-50"
            placeholder={
              connected
                ? "Ask OpenCode… (Enter to send, /design <task> to assign an agent)"
                : "Start OpenCode by opening a workspace"
            }
            value={input}
            disabled={!connected}
            onChange={(e) => {
              setInput(e.target.value);
              setMentionIdx(0);
              setMentionDismissed(false);
            }}
            onPaste={onPaste}
            onKeyDown={(e) => {
              if (mentionMatches.length > 0) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setMentionIdx((i) => (i + 1) % mentionMatches.length);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setMentionIdx(
                    (i) => (i - 1 + mentionMatches.length) % mentionMatches.length,
                  );
                  return;
                }
                if (e.key === "Enter" || e.key === "Tab") {
                  e.preventDefault();
                  completeMention(mentionMatches[mentionActive].id);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setMentionDismissed(true);
                  return;
                }
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
          />
          {busy ? (
            <button
              className="h-10 rounded bg-red-800 px-4 text-sm font-medium text-white hover:bg-red-700"
              onClick={() => void interrupt()}
            >
              Stop
            </button>
          ) : (
            <button
              className="h-10 rounded bg-cyan-700 px-4 text-sm font-medium text-white hover:bg-cyan-600 disabled:opacity-40"
              onClick={() => void send()}
              disabled={!connected || (!input.trim() && attachments.length === 0)}
            >
              Send
            </button>
          )}
        </div>
      </div>

      {/* Image lightbox */}
      {lightbox && (
        <div
          className="fixed inset-0 z-50 flex cursor-zoom-out items-center justify-center bg-black/85 p-10"
          onClick={() => setLightbox(null)}
          role="presentation"
        >
          <img
            src={lightbox}
            alt="attachment preview"
            className="max-h-full max-w-full rounded-lg shadow-2xl"
          />
        </div>
      )}
    </div>
  );
}
