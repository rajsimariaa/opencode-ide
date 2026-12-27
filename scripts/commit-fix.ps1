git add -A
git commit -m "Fix stray console window on Windows: CREATE_NO_WINDOW on every child spawn

The IDE is a GUI app with no console to inherit, and opencode serve resolves
through cmd.exe via the npm shim. Spawning it without CREATE_NO_WINDOW gave
the server a visible console window on folder open; closing that window killed
the server and showed 'exited' in the status pill. Same flag applied to the
taskkill helpers and open_url so none of them flash a window either."
if ($LASTEXITCODE -ne 0) { exit 1 }
git push origin master
