import { useCallback, useEffect, useState } from "react";
import { fs, onFsEvent, type FileNode } from "../lib/tauri";
import { useUi } from "../store";

function kindIcon(kind: FileNode["kind"], name: string): string {
  if (kind === "dir") return "📁";
  if (kind === "symlink") return "🔗";
  // crude per-extension glyphs
  if (name.endsWith(".rs")) return "🦀";
  if (name.endsWith(".ts") || name.endsWith(".tsx")) return "🟦";
  if (name.endsWith(".js") || name.endsWith(".jsx")) return "🟨";
  if (name.endsWith(".json")) return "{}";
  if (name.endsWith(".md")) return "📝";
  if (name.endsWith(".toml") || name.endsWith(".yaml") || name.endsWith(".yml"))
    return "⚙️";
  return "📄";
}

function TreeRow({ node, depth }: { node: FileNode; depth: number }) {
  const { expandedDirs, toggleDir, openCenterTab, gitStatus } = useUi();
  const isDir = node.kind === "dir";
  const expanded = expandedDirs.has(node.path);
  const status = gitStatus.find((s) => s.path === node.path);
  const statusLetter = status
    ? status.worktree !== "?"
      ? status.worktree
      : status.index
    : null;

  const onClick = () => {
    if (isDir) {
      toggleDir(node.path);
    } else {
      openCenterTab({
        id: `file:${node.path}`,
        kind: "file",
        title: node.name,
        path: node.path,
      });
    }
  };

  return (
    <>
      <div
        className="flex cursor-pointer select-none items-center gap-1.5 rounded px-1 py-0.5 text-sm text-zinc-300 hover:bg-zinc-800"
        style={{ paddingLeft: `${depth * 14 + 4}px` }}
        onClick={onClick}
        title={node.path}
      >
        <span className="w-3 shrink-0 text-xs text-zinc-500">
          {isDir ? (expanded ? "▾" : "▸") : ""}
        </span>
        <span className="shrink-0 text-xs leading-none">
          {kindIcon(node.kind, node.name)}
        </span>
        <span className="truncate">{node.name}</span>
        {statusLetter && (
          <span
            className={`ml-auto shrink-0 text-xs font-semibold ${
              statusLetter.includes("M") || statusLetter.includes("?")
                ? "text-amber-400"
                : statusLetter.includes("D")
                  ? "text-red-400"
                  : "text-green-400"
            }`}
          >
            {statusLetter}
          </span>
        )}
      </div>
      {isDir && expanded && node.children && (
        <FileList nodes={node.children} depth={depth + 1} />
      )}
      {isDir && expanded && (!node.children || node.children.length === 0) && (
        <div
          className="py-0.5 text-xs italic text-zinc-600"
          style={{ paddingLeft: `${(depth + 1) * 14 + 4}px` }}
        >
          empty
        </div>
      )}
    </>
  );
}

function FileList({ nodes, depth }: { nodes: FileNode[]; depth: number }) {
  return (
    <>
      {nodes.map((n) => (
        <TreeRow key={n.path} node={n} depth={depth} />
      ))}
    </>
  );
}

/** Left sidebar: gitignore-aware file tree with live updates. */
export function FileExplorer() {
  const { fileTree, setFileTree, workspaceRoot } = useUi();
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(() => {
    if (!workspaceRoot) return;
    fs.tree()
      .then((tree) => {
        setFileTree(tree);
        setError(null);
      })
      .catch((e) => setError(String(e)));
  }, [workspaceRoot, setFileTree]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Live updates: refresh on watcher events (debounced by the backend).
  useEffect(() => {
    if (!workspaceRoot) return;
    let timer: number | null = null;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    onFsEvent(() => {
      if (disposed) return;
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(refresh, 150);
    }).then((u) => {
      if (disposed) u();
      else unlisten = u;
    });
    return () => {
      disposed = true;
      if (timer) window.clearTimeout(timer);
      unlisten?.();
    };
  }, [workspaceRoot, refresh]);

  if (!workspaceRoot) {
    return (
      <div className="p-3 text-sm text-zinc-500">
        Open a workspace folder to browse files.
      </div>
    );
  }
  if (error) {
    return <div className="p-3 text-sm text-red-400">{error}</div>;
  }
  if (fileTree.length === 0) {
    return <div className="p-3 text-sm text-zinc-500">Empty workspace.</div>;
  }

  return (
    <div className="h-full overflow-auto px-1 py-1">
      <div className="mb-1 flex items-center justify-between px-1">
        <span className="text-xs font-semibold uppercase tracking-wide text-zinc-500">
          Explorer
        </span>
        <button
          className="rounded px-1 text-xs text-zinc-500 hover:bg-zinc-800 hover:text-zinc-300"
          onClick={refresh}
          title="Refresh"
        >
          ↻
        </button>
      </div>
      <FileList nodes={fileTree} depth={0} />
    </div>
  );
}
