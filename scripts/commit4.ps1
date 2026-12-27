# Files are already staged by this script; commit with an ASCII-only
# message (PS 5.1 reads .ps1 as ANSI, so non-ASCII breaks parsing).
git add -A
$msg = @(
    "Show real activity in chat, declutter UI, shrink bundle, guard stray windows",
    "",
    "Chat activity:",
    "- describeTool() turns tool name + input into a human verb + detail",
    "  (Running command: cargo test, Editing file: src/app.ts, Searching",
    '  "todo" in src/); tool rows are now one compact line instead of a',
    "  bordered card with raw JSON, raw input/output one click away",
    "- The working pill uses the same description and now includes the",
    "  concrete input when it arrives (session.tool.called)",
    "- Removed per-message You/OpenCode labels, the boxed thinking bubble",
    "  and tightened message margins to give the conversation its space",
    "",
    "Storage:",
    "- Release builds no longer emit source maps; ui/dist is 1.16 MB in",
    "  3 files (maps previously roughly doubled the on-disk bundle)",
    "",
    "Stray console windows (the cmd window over the IDE):",
    "- New window guard: hides any ConsoleWindowClass window owned by a",
    "  descendant of the app, covering spawns we do not control (opencode",
    "  serve internals); dialogs/browsers are untouched by the class filter",
    "- window_probe regression test: drives interactive default-shell PTY",
    "  sessions with kill/recreate (folder-open pattern) and asserts no",
    "  shell window ever appears",
    "- window_guard test: spawns a real visible console and verifies the",
    "  sweep hides it (tree-killed so nothing lingers)"
) -join "`n"
git commit -m $msg
if ($LASTEXITCODE -ne 0) { exit 1 }
git push origin master
if ($LASTEXITCODE -ne 0) { exit 1 }
