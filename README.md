# OpenCode IDE

A desktop IDE that replaces the raw terminal OpenCode experience with a fast,
clean 3-pane UI: chat with OpenCode, browse files, review diffs, approve/reject
edits — and run a real interactive terminal side-by-side.

Built with **Tauri v2 (Rust)** + **React/TypeScript/Tailwind/Vite**.

## Layout

```
┌──────────────────────────────────────────────────────────────┐
│ Top bar: ☰ │ OpenCode IDE │ workspace │ status │ ▸ Terminal   │
├──────────┬───────────────────────────────────┬───────────────┤
│ Explorer │  Chat / Editor / Diff tabs        │               │
│ (files,  │                                   │   (center     │
│  live    │   • streaming assistant responses │    pane)      │
│  watcher,│   • tool call logs                │               │
│  git     │   • Accept/Reject edit cards      │               │
│  status) │                                   │               │
├──────────┴───────────────────────────────────┴───────────────┤
│ Terminal: [tab] [tab] +     ← xterm.js ⇄ portable-pty (PTY)  │
└──────────────────────────────────────────────────────────────┘
```

## Workspace layout (Cargo workspace)

| Path | Crate | Responsibility |
|---|---|---|
| `crates/core/` | `opencode_core` | App config, shared event types (serde-only) |
| `crates/pty_mux/` | `pty_mux` | Multiple `portable-pty` sessions: create/write/resize/kill, bounded scrollback ring, backpressure, process-group teardown |
| `crates/fs_git/` | `fs_git` | Workspace-root-scoped file IO (path-traversal safe), gitignore-aware tree, `notify` watcher with debounced batches, `git2` status/diff |
| `crates/opencode_client/` | `opencode_client` | Spawns/monitors `opencode serve` on loopback, Basic-auth HTTP client, SSE event stream with reconnect, clean process-tree shutdown |
| `src-tauri/` | `opencode-ide` | Tauri v2 commands, event emitters, app state, exit-time teardown |
| `ui/` | — | React + TS + Tailwind frontend (Vite) |

## Key engineering decisions

- **Security & scoping** — every file IPC path goes through
  `fs_git::resolve_in_root`, which rejects absolute paths, `..` components,
  and symlinks escaping the workspace (canonicalizes the deepest existing
  ancestor).
- **PTY backpressure** — reader thread → condvar pending buffer → flusher
  coalesces into 8 KiB / 16 ms chunks → **bounded** channel (32). A slow
  consumer blocks the reader, which throttles the child instead of growing
  memory. Scrollback is a byte-capped ring (512 KiB); xterm caps lines (5000).
  Resize is debounced client-side (120 ms trailing) and no-ops are skipped.
- **Process lifecycle** — `opencode serve` and every PTY child are tracked by
  pid; Windows uses `taskkill /T /F`, Unix uses `kill(-pgid)` (children are
  session/group leaders). `Drop` + Tauri `RunEvent::ExitRequested` guarantee
  teardown; `kill_on_drop` is the safety net. Verified by integration tests
  that assert the pid is gone after shutdown.
- **ConPTY `ESC[6n`** — Windows ConPTY queries cursor position and blocks
  until answered; xterm.js answers via `onData` → PTY stdin (the test harness
  answers explicitly).
- **OpenCode auth** — `opencode serve` requires HTTP Basic
  (`opencode:<password>`); we set `OPENCODE_SERVER_PASSWORD` per instance and
  bind to `127.0.0.1` on a free port.

## Development

```bash
npm install          # frontend deps
npm run tauri dev    # start the app (Vite + cargo)
npm run build        # typecheck + production bundle
cargo test --workspace   # all Rust tests (30+)
```

Useful env vars:

- `OPENCODE_IDE_OPENCODE` — explicit path to the `opencode` binary.

## Phases (implementation plan)

1. ✅ Tauri v2 + React/TS/Tailwind scaffold — builds and runs.
2. ✅ `pty_mux` wired to xterm.js — commands, colors, resize, clean exit.
3. ✅ `fs_git` wired — workspace picker, live file tree, editor + diff viewer.
4. ✅ `opencode_client` — spawns `opencode serve`, streams agent/tool events,
   reconnects, reports status.
5. ✅ Human-in-the-loop diff preview with Accept / Always-allow / Reject, and
   verified clean shutdown of all child processes on exit.
