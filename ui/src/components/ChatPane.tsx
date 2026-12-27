import { useEffect, useMemo, useRef, useState } from "react";
import { fs } from "../lib/tauri";
import { toFileDiff } from "../lib/diff";
import type { FileDiff } from "../lib/tauri";
import type { ChatMessage } from "../lib/opencode";
import { useUi } from "../store";
import { useChat, type LiveTool } from "../store/chat";
import { DiffView } from "./DiffView";
import { ModelPicker } from "./ModelPicker";

// ---------- sub-components ----------

function ToolLog({ tool }: { tool: { name: string; status: string; input?: Record<string, unknown>; output?: string } }) {
  const [open, setOpen] = useState(false);
  const inputSummary = useMemo(() => {
    if (!tool.input) return "";
    const v =
      (tool.input.command as string) ??
      (tool.input.path as string) ??
      (tool.input.filePath as string) ??
      JSON.stringify(tool.input);
    return v.length > 120 ? v.slice(0, 120) + "…" : v;
  }, [tool.input]);

  const statusColor =
    tool.status === "error"
      ? "text-red-400"
      : tool.status === "completed"
        ? "text-green-400"
        : "text-amber-400";
  const statusGlyph =
    tool.status === "error" ? "✕" : tool.status === "completed" ? "✓" : "◌";

  return (
    <div className="my-1 rounded border border-zinc-800 bg-zinc-900/60 text-xs">
      <button
        className="flex w-full items-center gap-2 px-2 py-1.5 text-left"
        onClick={() => setOpen((o) => !o)}
      >
        <span className={`${statusColor} ${tool.status === "running" ? "animate-spin" : ""}`}>
          {statusGlyph}
        </span>
        <span className="font-mono text-cyan-400">{tool.name}</span>
        <span className="truncate font-mono text-zinc-500">{inputSummary}</span>
        <span className="ml-auto text-zinc-600">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div className="border-t border-zinc-800 px-3 py-2">
          {tool.input && (
            <pre className="mb-2 overflow-auto whitespace-pre-wrap text-zinc-400">
              {JSON.stringify(tool.input, null, 2)}
            </pre>
          )}
          {tool.output && (
            <pre className="overflow-auto whitespace-pre-wrap text-zinc-500">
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

function MessageView({ msg }: { msg: ChatMessage }) {
  if (msg.type === "user") {
    return (
      <div className="my-3 flex justify-end">
        <div className="max-w-[85%] rounded-lg bg-cyan-950/60 px-3 py-2">
          <div className="mb-0.5 text-[10px] uppercase tracking-wide text-cyan-500/80">
            You
          </div>
          <p className="whitespace-pre-wrap text-sm text-cyan-50">{msg.text}</p>
        </div>
      </div>
    );
  }
  if (msg.type === "assistant") {
    return (
      <div className="my-3">
        <div className="mb-0.5 text-[10px] uppercase tracking-wide text-zinc-600">
          OpenCode{msg.agent ? ` · ${msg.agent}` : ""}
        </div>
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

export function ChatPane() {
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
    selectSession,
    newSession,
    deleteSession,
    sendPrompt,
    interrupt,
    setModel,
  } = useChat();
  const [input, setInput] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);

  // Auto-scroll on new content.
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, streaming, liveTools, permissions]);

  const send = () => {
    const text = input.trim();
    if (!text || busy) return;
    setInput("");
    void sendPrompt(text);
  };

  const connected = status.state === "running";

  return (
    <div className="flex h-full flex-col">
      {/* Session bar */}
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-zinc-800 bg-zinc-900/40 px-3">
        <select
          className="max-w-72 truncate rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-300 outline-none"
          value={activeSessionId ?? ""}
          onChange={(e) => void selectSession(e.target.value)}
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
          onClick={() => void newSession()}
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
              void deleteSession(activeSessionId);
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
          <MessageView key={m.id} msg={m} />
        ))}
        <LiveToolList tools={liveTools} />
        {streaming && (
          <div className="my-3">
            <div className="mb-0.5 text-[10px] uppercase tracking-wide text-zinc-600">
              OpenCode
            </div>
            <p className="whitespace-pre-wrap text-sm leading-6 text-zinc-200">
              {streaming.text}
              <span className="ml-0.5 inline-block h-4 w-1.5 animate-pulse bg-cyan-500 align-middle" />
            </p>
          </div>
        )}
        {permissions.map((p) => (
          <PermissionCard key={p.id} perm={p} />
        ))}
        {error && (
          <div className="my-2 rounded border border-red-900 bg-red-950/40 px-3 py-2 text-xs text-red-400">
            {error}
          </div>
        )}
      </div>

      {/* Prompt box */}
      <div className="shrink-0 border-t border-zinc-800 p-3">
        <div className="flex items-end gap-2">
          <textarea
            className="h-20 flex-1 resize-none rounded border border-zinc-800 bg-zinc-900 p-2 text-sm text-zinc-200 outline-none focus:border-cyan-700 disabled:opacity-50"
            placeholder={
              connected
                ? "Ask OpenCode to do something… (Enter to send, Shift+Enter for newline)"
                : "Start OpenCode by opening a workspace"
            }
            value={input}
            disabled={!connected}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                send();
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
              onClick={send}
              disabled={!connected || !input.trim()}
            >
              Send
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
