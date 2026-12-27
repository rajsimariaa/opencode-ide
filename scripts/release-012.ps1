# Refresh Cargo.lock for the version bump, commit, tag, and push v0.1.2.
cargo metadata --format-version 1 > $null 2>$null
if ($LASTEXITCODE -ne 0) { cargo check -p opencode-ide 2>&1 | Select-Object -Last 2 }
git add -A
git commit -m "Release v0.1.2: chat attachments and agent-working indicator"
if ($LASTEXITCODE -ne 0) { exit 1 }
git push origin master
if ($LASTEXITCODE -ne 0) { exit 1 }
git tag -a v0.1.2 -m "OpenCode IDE v0.1.2

New in this release:
- Attachments: attach images and files via the paperclip picker, paste
  (Ctrl+V), or drag-and-drop; thumbnails in the composer, images render
  in the conversation with a click-to-zoom lightbox.
- Working indicator: pulsing activity pill with elapsed seconds, a
  thinking bubble, and a shimmer bar so you always know the agent is
  working."
git push origin v0.1.2
