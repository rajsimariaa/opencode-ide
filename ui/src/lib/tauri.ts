import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

// ---------- PTY ----------

export interface PtyCreateArgs {
  id: string;
  cwd: string;
  program?: string | null;
  args?: string[] | null;
  /** Initial PTY size (from the fit addon) — avoids a startup reflow. */
  cols?: number | null;
  rows?: number | null;
}

export interface PtyOutputPayload {
  id: string;
  /** base64-encoded raw PTY bytes */
  data: string;
}

export interface PtyExitPayload {
  id: string;
  exitCode: number | null;
}

export const pty = {
  create: (args: PtyCreateArgs) => invoke<void>("pty_create", { args }),
  write: (id: string, data: string) => invoke<void>("pty_write", { id, data }),
  resize: (id: string, cols: number, rows: number) =>
    invoke<void>("pty_resize", { id, cols, rows }),
  kill: (id: string) => invoke<void>("pty_kill", { id }),
  close: (id: string) => invoke<void>("pty_close", { id }),
  snapshot: (id: string) => invoke<number[]>("pty_snapshot", { id }),
  list: () => invoke<string[]>("pty_list"),
};

export function onPtyOutput(cb: (p: PtyOutputPayload) => void): Promise<UnlistenFn> {
  return listen<PtyOutputPayload>("pty-output", (e) => cb(e.payload));
}

export function onPtyExit(cb: (p: PtyExitPayload) => void): Promise<UnlistenFn> {
  return listen<PtyExitPayload>("pty-exit", (e) => cb(e.payload));
}

// ---------- Workspace / Files / Git ----------

export interface FileNode {
  path: string;
  name: string;
  kind: "file" | "dir" | "symlink";
  children?: FileNode[];
}

export interface FileContent {
  path: string;
  content: string;
  truncated: boolean;
  binary: boolean;
}

export interface GitStatusEntry {
  path: string;
  index: string;
  worktree: string;
}

export interface DiffLine {
  kind: "+" | "-" | " ";
  content: string;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  header: string;
  lines: DiffLine[];
}

export interface FileDiff {
  path: string;
  staged: boolean;
  binary: boolean;
  hunks: DiffHunk[];
}

export interface FsEvent {
  kind: string;
  paths: string[];
}

export const workspace = {
  pick: () => invoke<string | null>("pick_workspace"),
  open: (root: string) => invoke<void>("workspace_open", { root }),
  close: () => invoke<void>("workspace_close"),
};

export const fs = {
  tree: () => invoke<FileNode[]>("fs_tree"),
  read: (path: string) => invoke<FileContent>("fs_read", { path }),
  write: (path: string, content: string) =>
    invoke<void>("fs_write", { path, content }),
};

export const git = {
  status: () => invoke<GitStatusEntry[]>("git_status"),
  diff: (path: string, staged: boolean) =>
    invoke<FileDiff>("git_diff", { path, staged }),
};

export function onFsEvent(cb: (p: FsEvent) => void): Promise<UnlistenFn> {
  return listen<FsEvent>("fs-event", (e) => cb(e.payload));
}

// ---------- Attachments ----------

export interface PickedFile {
  path: string;
  name: string;
  size: number;
}

/** One attachment as consumed by `opencode_prompt`. */
export interface AttachSpec {
  name: string;
  mime?: string;
  /** "path" = picked on disk (server reads via file:// URI); "inline" = base64. */
  kind: "path" | "inline";
  path?: string;
  /** Raw base64 (no data: prefix) for inline. */
  data?: string;
  /** UI-only: data URL for the composer thumbnail (ignored by the backend). */
  preview?: string;
}

export const attach = {
  /** Native multi-select dialog. `kind: "image"` filters to images. */
  pick: (kind: "image" | "any") => invoke<PickedFile[]>("pick_files", { kind }),
  /** Read a file as base64 for previews (≤ 8 MB). */
  read: (path: string) =>
    invoke<{ name: string; mime: string; data: string }>("read_attachment", {
      path,
    }),
};

// ---------- Misc ----------

export const appInfo = () => invoke<string>("app_info");

/** Decode base64 to bytes without stack-overflowing on large chunks. */
export function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
