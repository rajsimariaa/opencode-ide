# One-command release: bump version -> commit -> tag -> push.
# CI builds the Windows/Linux/macOS installers and publishes the GitHub
# Release automatically (~7 minutes after the tag lands).
#
#   powershell -File scripts/release.ps1 -Version 0.1.3 -Message "what changed"
#
#   -DryRun   show what would change, touch nothing
#   -NoPush   commit + tag locally only (for testing the flow)
param(
    [Parameter(Mandatory = $true)]
    [string]$Version,
    [string]$Message = "",
    [switch]$DryRun,
    [switch]$NoPush
)

$ErrorActionPreference = "Stop"

if ($Version -notmatch '^\d+\.\d+\.\d+$') {
    Write-Error "Version must be semver X.Y.Z (got: $Version)"
    exit 1
}

# Repo coordinates from the remote (works for forks too).
$remote = git remote get-url origin
if ($remote -match 'github\.com[:/]([^/]+)/(.+?)(\.git)?$') {
    $repo = "$($Matches[1])/$($Matches[2])"
} else {
    Write-Error "origin is not a GitHub remote: $remote"
    exit 1
}
$tag = "v$Version"

# Refuse to release from a dirty tree or over an existing tag.
$dirty = git status --porcelain
if ($dirty) {
    Write-Error "Working tree is not clean - commit or stash first."
    exit 1
}
if (git tag -l $tag) {
    Write-Error "Tag $tag already exists."
    exit 1
}

# Current version (from tauri.conf.json) for reporting.
$conf = Get-Content src-tauri/tauri.conf.json -Raw
if ($conf -match '"version":\s*"([^"]+)"') {
    $current = $Matches[1]
} else {
    Write-Error "Could not read current version from tauri.conf.json"
    exit 1
}
if ($current -eq $Version) {
    Write-Error "Version is already $Version - bump it first."
    exit 1
}

Write-Output "Release plan: $current -> $Version (tag $tag) on $repo"
if ($DryRun) {
    Write-Output "DryRun: no files were changed."
    exit 0
}

# 1. Bump the three version sources (Cargo.lock refreshes via cargo metadata).
$conf = $conf -replace '"version":\s*"[^"]+"', ('"version": "' + $Version + '"')
Set-Content src-tauri/tauri.conf.json $conf -NoNewline -Encoding utf8

$pkg = Get-Content package.json -Raw
$pkg = $pkg -replace ('"version":\s*"' + [regex]::Escape($current) + '"'), ('"version": "' + $Version + '"')
Set-Content package.json $pkg -NoNewline -Encoding utf8

$cargo = Get-Content src-tauri/Cargo.toml -Raw
$cargo = $cargo -replace ('(?m)^version = "' + [regex]::Escape($current) + '"'), ('version = "' + $Version + '"')
Set-Content src-tauri/Cargo.toml $cargo -NoNewline -Encoding utf8

# Verify every file actually changed.
$ok = (Select-String src-tauri/tauri.conf.json -Pattern ('"version": "' + $Version + '"')) -and
      (Select-String package.json -Pattern ('"version": "' + $Version + '"')) -and
      (Select-String src-tauri/Cargo.toml -Pattern ('(?m)^version = "' + $Version + '"'))
if (-not $ok) {
    Write-Error "Version bump did not apply everywhere - aborting."
    exit 1
}
cargo metadata --format-version 1 > $null

# 2. Commit + tag.
$notes = if ($Message) { $Message } else { "OpenCode IDE $Version" }
git add -A
git commit -m ("Release " + $tag + ": " + $notes)
if ($LASTEXITCODE -ne 0) { Write-Error "commit failed"; exit 1 }

git tag -a $tag -m ("OpenCode IDE " + $tag + "`n`n" + $notes)
if ($LASTEXITCODE -ne 0) { Write-Error "tag failed"; exit 1 }

# 3. Push branch + tag (the tag triggers the installer build).
if ($NoPush) {
    Write-Output "NoPush: created local commit and tag $tag only."
    exit 0
}
git push origin master
if ($LASTEXITCODE -ne 0) { Write-Error "push failed"; exit 1 }
git push origin $tag
if ($LASTEXITCODE -ne 0) { Write-Error "tag push failed"; exit 1 }

Write-Output "Tagged $tag - CI publishes installers in ~7 min:"
Write-Output ("https://github.com/" + $repo + "/releases/tag/" + $tag)
