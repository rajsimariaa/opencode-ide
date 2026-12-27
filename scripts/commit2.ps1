Remove-Item scripts\probe-attachments.ps1 -Force -ErrorAction SilentlyContinue
git add -A
git commit -m "Add chat attachments (picker/paste/drag-drop) and a live agent-working indicator

Attachments:
- Native multi-select picker (paperclip), Ctrl+V paste, and drag-and-drop
  onto the chat pane; thumbnails in the composer, images render in the
  conversation and open in a lightbox
- Picked files are referenced via file:// URIs (the server reads them);
  pasted/dropped content is sent inline as base64 data URIs
- Backend validates everything: 10 attachments max, 50 MB picked, 10 MB
  inline, mime sanitized so it cannot break the data: URI; unit tests cover
  the URI shapes and every rejection path
- The contract was verified live against opencode serve (both forms -> 200,
  history stores data+mime so images survive reloads)

Working indicator:
- Pulsing amber pill in the session bar: activity label (Sending/Thinking/
  Running shell/Writing) plus an elapsed-seconds counter
- Three-dot thinking bubble while waiting for the first output
- Indeterminate shimmer bar under the session bar during a run
- State machine driven by execution/step/tool/text events, cleared on
  execution end, idle, disconnect, and session switch" 2>&1 | Select-Object -Last 2
git push origin master 2>&1 | Select-Object -Last 1; echo "PUSH=$LASTEXITCODE"