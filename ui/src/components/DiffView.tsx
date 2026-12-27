import type { FileDiff } from "../lib/tauri";

/**
 * Unified-style diff viewer rendering the structured hunks from
 * `fs_git::diff_file`. Shared by editor diff tabs and the
 * human-in-the-loop accept/reject cards.
 */
export function DiffView({ diff }: { diff: FileDiff }) {
  if (diff.binary) {
    return (
      <div className="p-4 text-sm text-zinc-500">Binary file — no diff.</div>
    );
  }
  if (diff.hunks.length === 0) {
    return <div className="p-4 text-sm text-zinc-500">No changes.</div>;
  }

  let oldNo = 0;
  let newNo = 0;

  return (
    <div className="h-full overflow-auto font-mono text-xs leading-5">
      <div className="sticky top-0 z-10 border-b border-zinc-800 bg-zinc-900/90 px-3 py-1.5 text-zinc-400">
        <span className="text-zinc-200">{diff.path}</span>
        <span className="ml-2 rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] uppercase">
          {diff.staged ? "staged" : "unstaged"}
        </span>
      </div>
      {diff.hunks.map((hunk, hi) => {
        oldNo = hunk.oldStart;
        newNo = hunk.newStart;
        return (
          <div key={hi}>
            <div className="bg-zinc-900/60 px-3 py-0.5 text-zinc-500">
              {hunk.header.trim()}
            </div>
            {hunk.lines.map((line, li) => {
              const oldLabel = line.kind === "+" ? "" : String(oldNo++);
              const newLabel = line.kind === "-" ? "" : String(newNo++);
              const bg =
                line.kind === "+"
                  ? "bg-green-950/50"
                  : line.kind === "-"
                    ? "bg-red-950/50"
                    : "";
              const fg =
                line.kind === "+"
                  ? "text-green-300"
                  : line.kind === "-"
                    ? "text-red-300"
                    : "text-zinc-400";
              return (
                <div key={li} className={`flex ${bg}`}>
                  <span className="w-12 shrink-0 select-none pr-2 text-right text-zinc-600">
                    {oldLabel}
                  </span>
                  <span className="w-12 shrink-0 select-none pr-2 text-right text-zinc-600">
                    {newLabel}
                  </span>
                  <span
                    className={`w-4 shrink-0 select-none ${fg}`}
                    aria-hidden
                  >
                    {line.kind}
                  </span>
                  <span className={`whitespace-pre-wrap break-all ${fg}`}>
                    {line.content || "\u00a0"}
                  </span>
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}
