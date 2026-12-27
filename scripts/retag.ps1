# The BOM-stripped config files + BOM-safe release script are the fix;
# the old v0.1.3 tag pointed at a broken commit (BOM in tauri.conf.json),
# so move the tag to this commit.
Remove-Item scripts\strip-bom.ps1 -Force -ErrorAction SilentlyContinue

git add -A
git commit -m "Fix release script: write UTF-8 without BOM (Tauri config rejects BOM)

Windows PowerShell 5.1 Set-Content -Encoding utf8 writes a UTF-8 BOM;
tauri-build failed to parse src-tauri/tauri.conf.json with
'expected value at line 1 column 1', breaking CI and the v0.1.3 release
build. The release script now writes via File.WriteAllText (no BOM) and
anchors itself at the repo root; the three bumped files are BOM-stripped."
if ($LASTEXITCODE -ne 0) { exit 1 }

# Move the failed v0.1.3 tag onto this fixed commit.
git tag -d v0.1.3
if ($LASTEXITCODE -ne 0) { exit 1 }
git push origin :refs/tags/v0.1.3
git tag -a v0.1.3 -m "OpenCode IDE v0.1.3

Themes (Midnight / Emerald / Violet / Daylight), drag-resizable sidebar
and terminal, terminal font size 10-22px, and end-of-run stats
(duration, tokens, tokens/sec)."
if ($LASTEXITCODE -ne 0) { exit 1 }
git push origin master
if ($LASTEXITCODE -ne 0) { exit 1 }
git push origin v0.1.3
