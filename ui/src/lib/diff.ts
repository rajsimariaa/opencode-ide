/**
 * Minimal line-based diff (LCS) used for human-in-the-loop edit previews.
 * Produces the same `kind`/`content` shape as `fs_git::DiffHunk` lines so it
 * can feed `DiffView` directly.
 */

export interface SimpleLine {
  kind: "+" | "-" | " ";
  content: string;
}

export function splitLines(text: string): string[] {
  if (text === "") return [];
  return text.split("\n");
}

/** LCS-based line diff; O(n*m) — fine for editor-sized inputs. */
export function diffLines(oldText: string, newText: string): SimpleLine[] {
  const a = splitLines(oldText);
  const b = splitLines(newText);

  // Trim common prefix/suffix to keep the DP table small.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);

  const out: SimpleLine[] = [];
  for (let i = 0; i < start; i++) out.push({ kind: " ", content: a[i] });

  if (midA.length === 0 || midB.length === 0 || midA.length * midB.length > 4_000_000) {
    // Degenerate / huge input: emit plain remove+add blocks.
    for (const l of midA) out.push({ kind: "-", content: l });
    for (const l of midB) out.push({ kind: "+", content: l });
  } else {
    // LCS table.
    const n = midA.length;
    const m = midB.length;
    const dp: Uint32Array = new Uint32Array((n + 1) * (m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * (m + 1) + j] =
          midA[i] === midB[j]
            ? dp[(i + 1) * (m + 1) + (j + 1)] + 1
            : Math.max(dp[(i + 1) * (m + 1) + j], dp[i * (m + 1) + (j + 1)]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        out.push({ kind: " ", content: midA[i] });
        i++;
        j++;
      } else if (dp[(i + 1) * (m + 1) + j] >= dp[i * (m + 1) + (j + 1)]) {
        out.push({ kind: "-", content: midA[i] });
        i++;
      } else {
        out.push({ kind: "+", content: midB[j] });
        j++;
      }
    }
    while (i < n) out.push({ kind: "-", content: midA[i++] });
    while (j < m) out.push({ kind: "+", content: midB[j++] });
  }

  for (let i = endA; i < a.length; i++) out.push({ kind: " ", content: a[i] });
  return out;
}

/** Build a single-hunk FileDiff-shaped object for DiffView. */
export function toFileDiff(
  path: string,
  oldText: string,
  newText: string,
  staged = false,
): import("./tauri").FileDiff {
  const lines = diffLines(oldText, newText);
  return {
    path,
    staged,
    binary: false,
    hunks: [
      {
        oldStart: 1,
        oldLines: splitLines(oldText).length,
        newStart: 1,
        newLines: splitLines(newText).length,
        header: `@@ -1 +1 @@`,
        lines,
      },
    ],
  };
}
