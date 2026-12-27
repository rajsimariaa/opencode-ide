$run = 52069601577
$repo = "rajsimariaa/opencode-ide"
$jobs = gh run view $run --repo $repo --json jobs | ConvertFrom-Json
$ubuntu = $jobs.jobs | Where-Object { $_.name -eq "test (ubuntu-latest)" }
$lines = gh run view $run --repo $repo --log --job $ubuntu.databaseId 2>&1
$clippy = $lines | Where-Object { $_ -match "`tClippy`t" }
Write-Host "clippy lines: $($clippy.Count)"
# Print anything that looks like a diagnostic (strip ANSI first).
$clippy |
  ForEach-Object { $_ -replace "`e\[[0-9;]*m", "" } |
  Where-Object { $_ -match "error|warning:" } |
  Select-Object -First 25 |
  ForEach-Object { $_ }
