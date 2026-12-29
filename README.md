# OpenCode IDE

[![CI](https://github.com/rajsimariaa/opencode-ide/actions/workflows/ci.yml/badge.svg)](https://github.com/rajsimariaa/opencode-ide/actions/workflows/ci.yml)
[![Release](https://github.com/rajsimariaa/opencode-ide/actions/workflows/release.yml/badge.svg)](https://github.com/rajsimariaa/opencode-ide/actions/workflows/release.yml)

A desktop IDE that replaces the raw terminal OpenCode experience with a fast,
clean 3-pane UI: chat with OpenCode, browse files, review diffs, approve/reject
edits — and run a real interactive terminal side-by-side.

Built with **Tauri v2 (Rust)** + **React/TypeScript/Tailwind/Vite**.

## Download

Grab the latest installer from the
**[Releases page](https://github.com/rajsimariaa/opencode-ide/releases)**:

| Platform | Artifact |
|---|---|
| Windows | `OpenCode-IDE_*_x64-setup.exe` (NSIS installer), `.msi` |
| Linux | `.AppImage`, `.deb`, `.rpm` |
| macOS | `.dmg` |

**Which Windows installer?** Prefer the **`_x64-setup.exe`** — it's a
per-user install (no admin prompt, no system-wide changes). The `.msi` installs
for **all users** under `Program Files`, needs elevation, and Windows may spend
a minute scanning an unsigned binary before the status bar moves — it is still
installing; let it finish and verify under Settings → Apps.

> **Windows SmartScreen:** the build is unsigned, so SmartScreen may warn on
> first run — click "More info" → "Run anyway".

**Auto-updates:** once installed, the app checks the Releases page a few
seconds after startup and shows a **“vX.Y.Z available → Restart to update”**
banner when a newer signed build exists — one click downloads, installs, and
relaunches. No manual downloads needed after the first install.

You need the [`opencode`](https://opencode.ai) CLI installed (`npm i -g
opencode-ai` or your package manager of choice); the IDE spawns
`opencode serve` itself.

## Features

- **Chat & agent stream** — streaming responses, a **human-readable activity
  log** (`Running command: cargo test`, `Editing file: src/app.ts`, `Searching
  "todo" in src/` — one compact line per tool call, raw input one click away),
  a live **working indicator** (pulsing pill with activity + elapsed seconds,
  thinking bubble, shimmer bar), and human-in-the-loop **Accept /
  Always-allow / Reject** cards with a live diff preview of proposed edits.
- **Attachments** — attach images & files via the 📎 picker, **paste** (Ctrl+V),
  or **drag & drop**; thumbnails in the composer, images render in the
  conversation and open in a lightbox. Picked files are sent as `file://`
  references; pasted/dropped content rides inline as base64 (≤ 10 MB each,
  10 attachments max).
- **Model picker** — choose any model opencode knows (searchable,
  provider-grouped), like the opencode TUI's `/models`.
- **API keys & sign-in** — Settings (⚙) lets you enter provider API keys and
  do OAuth sign-ins (including OpenCode Go/Console); credentials are stored
  by the local opencode server, so your CLI shares them.
- **Sessions** — create, switch, and **delete** sessions from the
  **session rail** (a VS Code–style history sidebar: search box, the four
  specialists grouped first with live status, token cost and last-active
  time, then your own chats); opening a folder with no existing session
  auto-creates one when you send your first message.
- **Composer, Cursor-style** — a **Plan / Ask / Agent mode** chip that
  shapes the request (plan-only, answer-only, or full agent with tools),
  **`@file` mentions** that autocomplete workspace paths, and a **Send
  split button**: while a run is going you can *steer* it (OpenCode
  accepts a prompt mid-run and inserts it after the current step —
  verified against the server), *queue* it (a pending chip that drains
  when the run ends), or *stop & send*. A live footer reports
  `Thinking… · 12s · 1.1k tokens`, and the current prompt **pins to the
  top** of the transcript when you scroll back.
- **Transcript density & change review** — completed tool runs collapse
  into a single `✓ 5 steps` row (Compact/Verbose toggle, reasoning
  folded), and a **changes strip** above the composer lists every file
  the last turn touched with an inline diff, **Keep** (mark reviewed) and
  **Undo** (restore the pre-change content).
- **File explorer** — gitignore-aware tree with live `notify` updates and
  git status badges.
- **Editor & diffs** — CodeMirror 6 viewer plus side-by-side/inline unified
  diff rendering (staged & unstaged).
- **Integrated terminal** — multi-tab `xterm.js` ⇄ `portable-pty` with
  backpressure, debounced resize, scrollback caps, and clean process-tree
  teardown on exit.
- **Appearance** — four themes (Midnight / Emerald / Violet / Daylight),
  terminal font size 10–22 px, and drag-resizable sidebar & terminal edges —
  all persisted per machine.
- **Run stats** — every finished agent run reports its duration, total
  tokens, and throughput (`✓ Done · 12.4s · 8.3k tokens · 672 tok/s`).
- **Context & usage** — a live `Context 271k · 26%` readout in the chat bar
  (amber/red as the window fills), and **Settings → Usage** with the
  context-window bar, lifetime token/spend totals, and a per-session
  breakdown.
- **Agent team** — opening a project assembles four specialists:
  **Architect** (plan, delegation, integration), **Design** (UI/UX),
  **Engine** (backend/Rust/APIs), and **Review** (tests, quality gate).
  Agent definitions land in `.opencode/agents/`, one session per role
  opens, and the first open fires all four survey briefs *in parallel*
  (once per project — re-opens re-attach free). They interconnect via
  `.opencode/team/<role>.md` handoff files, and the Architect can
  dispatch any specialist natively as a background subagent. Every
  specialist also gets its **own chat section** in the tab bar — a tab
  bound to that role's session with a responsibility header — so the four
  conversations (and yours) stay separate, each showing its full
  transcript in order with the reply right above the run stats. The
  **Team** tab shows live status, an expandable **full report** per
  member (the agent's complete latest reply plus its
  `.opencode/team/<role>.md`, openable in the editor), and per-role
  chat / re-run controls — and the composer accepts **`/agent task`**
  mentions (`/design fix the settings page`, `/qa run the tests`,
  `/arch plan the refactor`; aliases: arch/lead, ui/frontend,
  eng/backend, qa/reviewer) which route the task straight to that
  agent's session.
- **No stray windows** — every child console is created hidden
  (`CREATE_NO_WINDOW`) or on a ConPTY pseudoconsole, and a window guard
  hides any console window a descendant tries to open over the IDE.
- **Over-the-air updates** — startup check against the signed
  `latest.json` on GitHub Releases; a one-click banner downloads the signed
  installer, runs it, and relaunches (Tauri updater, minisign-verified).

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
cargo test --workspace   # all Rust tests (35+)
node scripts/scan-secrets.mjs  # pre-commit secret scan
```

### Releasing

**Every user-facing update ships as a GitHub Release.** One command:

```powershell
powershell -File scripts/release.ps1 -Version 0.1.3 -Message "what changed"
```

It bumps the version in `tauri.conf.json` / `package.json` / `Cargo.toml`
(refreshing `Cargo.lock`), commits, tags `vX.Y.Z`, and pushes — CI then builds
the Windows/Linux/macOS installers and publishes them to the Releases page
automatically (~7 minutes later). The script refuses to run from a dirty tree
or over an existing tag; add `-DryRun` to preview, `-NoPush` to stop before
pushing.

Every release also ships the **OTA manifest**: CI signs the updater artifacts
with the `TAURI_SIGNING_PRIVATE_KEY` repo secret (key generated by
`npx tauri signer generate`, pubkey pinned in `tauri.conf.json` →
`plugins.updater.pubkey`), embeds each `.sig` in `latest.json`, and attaches
it to the release — that file is what installed apps poll for updates.

Manual equivalent: bump the three version fields, then
`git tag -a vX.Y.Z -m "…" && git push origin master vX.Y.Z`.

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
