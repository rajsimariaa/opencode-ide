# Bump is already applied to tauri.conf.json / package.json / Cargo.toml.
# Refresh Cargo.lock for the package version bump, then commit + tag.
cargo metadata --format-version 1 > $null 2>$null
if ($LASTEXITCODE -ne 0) { cargo check -p opencode-ide 2>&1 | Select-Object -Last 2 }
Remove-Item scripts\commit-fix.ps1 -Force -ErrorAction SilentlyContinue
git add -A
git commit -m "Release v0.1.1: hide child console windows on Windows"
if ($LASTEXITCODE -ne 0) { exit 1 }
git push origin master
if ($LASTEXITCODE -ne 0) { exit 1 }
git tag -a v0.1.1 -m "OpenCode IDE v0.1.1

Fixes:
- No more stray console window when opening a folder (the server now runs
  headless via CREATE_NO_WINDOW); closing that window used to kill the
  server and show 'exited' in the IDE.
- taskkill helpers and open_url no longer flash a window either.
- Per-user NSIS installer guidance added to the README."
git push origin v0.1.1
