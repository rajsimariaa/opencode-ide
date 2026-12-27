/**
 * Human-readable descriptions for tool calls.
 *
 * Tool rows used to show the raw tool name plus raw JSON input — noise that
 * neither explained what the agent was doing nor earned its screen space.
 * `describeTool` turns a tool name + input into a short verb ("Editing file")
 * and a concrete detail (the path, command, pattern...) so the chat reads
 * like a work log.
 */

import { useUi } from "../store";

/** Collapse whitespace and cap length for one-line row display. */
function oneLine(s: string, max = 140): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** Absolute path → workspace-relative when possible (display only). */
function shortPath(abs: string): string {
  const root = useUi.getState().workspaceRoot;
  if (root) {
    const normRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
    const normAbs = abs.replace(/\\/g, "/");
    if (normAbs.startsWith(`${normRoot}/`)) {
      return normAbs.slice(normRoot.length + 1);
    }
  }
  // Foreign path: keep the tail so it stays recognizable and short.
  const parts = abs.replace(/\\/g, "/").split("/");
  return parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : abs;
}

export interface ToolDesc {
  /** Short human verb, e.g. "Running command", "Editing file". */
  label: string;
  /** What specifically: command, path, pattern... (may be empty). */
  detail: string;
}

/**
 * Describe one tool call. Unknown tool names fall back to their name plus
 * the most meaningful input field, so new tools still read sensibly.
 */
export function describeTool(
  name: string,
  input?: Record<string, unknown>,
): ToolDesc {
  const n = (name || "tool").trim();
  const key = n.toLowerCase();

  const str = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = input?.[k];
      if (typeof v === "string" && v.length > 0) return v;
    }
    return undefined;
  };

  const rawPath = str("path", "filePath", "file", "notebookPath");
  const rel = rawPath ? shortPath(rawPath) : undefined;
  const cmd = str("command", "cmd");
  const pattern = str("pattern", "query");
  const url = str("url");

  switch (key) {
    case "bash":
    case "shell":
    case "run":
    case "exec":
    case "runterminal":
      return { label: "Running command", detail: oneLine(cmd ?? "") };
    case "read":
    case "view":
    case "readfile":
      return { label: "Reading file", detail: rel ?? "" };
    case "write":
    case "writefile":
      return { label: "Writing file", detail: rel ?? "" };
    case "edit":
    case "multiedit":
    case "patch":
    case "applypatch":
      return { label: "Editing file", detail: rel ?? "" };
    case "grep":
    case "search":
    case "searchfiles":
      return {
        label: "Searching",
        detail: pattern ? oneLine(`"${pattern}"${rel ? ` in ${rel}` : ""}`) : (rel ?? ""),
      };
    case "glob":
    case "find":
    case "listfiles":
      return { label: "Finding files", detail: oneLine(pattern ?? rel ?? "") };
    case "list":
      return { label: "Listing directory", detail: rel ?? "" };
    case "webfetch":
      return { label: "Fetching page", detail: oneLine(url ?? "") };
    case "websearch":
      return { label: "Searching the web", detail: oneLine(pattern ?? url ?? "") };
    case "todowrite":
    case "todoread":
      return { label: "Task list", detail: "" };
    case "task":
    case "agent":
    case "subagent":
      return {
        label: "Delegating task",
        detail: oneLine(str("description", "prompt") ?? ""),
      };
    default: {
      const fallback =
        cmd ?? (rawPath ? shortPath(rawPath) : undefined) ?? pattern ?? url;
      if (fallback) return { label: n, detail: oneLine(fallback) };
      // Last resort: a trimmed JSON snippet so the row still says something.
      if (input && Object.keys(input).length > 0) {
        const json = JSON.stringify(input);
        return { label: n, detail: oneLine(json, 100) };
      }
      return { label: n, detail: "" };
    }
  }
}
