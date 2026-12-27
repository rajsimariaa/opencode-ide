import { useCallback, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";

import { b64ToBytes, onPtyExit, onPtyOutput, pty } from "../lib/tauri";
import {
  forEachTerminal,
  getTerminal,
  registerSession,
  registerTerminal,
  tabForSession,
  unregisterSession,
  unregisterTerminal,
} from "../lib/terminalRegistry";
import { THEMES } from "../lib/themes";
import { useUi } from "../store";

/** Trailing debounce for resize storms (window drag, split changes, ...). */
const RESIZE_DEBOUNCE_MS = 120;
/** Cap xterm's own scrollback so runaway output can't bloat the renderer. */
const SCROLLBACK_LINES = 5000;

/** Custom event: appearance changed — every view should re-fit. */
const REFIT_EVENT = "ocide-refit";

interface TerminalViewProps {
  /** Stable tab id (UI identity). */
  id: string;
  cwd: string;
  active: boolean;
}

/**
 * Monotonic counter for PTY session ids. Each (re)creation of a tab's PTY —
 * initial mount, workspace change, StrictMode re-run — gets a fresh session
 * id, so `Exited` events from an old session can never be confused with the
 * new session's lifecycle.
 */
let sessionCounter = 0;
function nextSessionId(tabId: string): string {
  sessionCounter += 1;
  return `${tabId}#${sessionCounter}`;
}

/**
 * One xterm.js instance bound to one PTY session.
 *
 * All views stay mounted (hidden with CSS) so background tabs keep
 * receiving output and preserve scrollback.
 */
function TerminalView({ id, cwd, active }: TerminalViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const resizeTimer = useRef<number | null>(null);
  /** Current PTY session id (unique per effect run). */
  const sessionIdRef = useRef<string | null>(null);
  const [created, setCreated] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Create the terminal + PTY exactly once per effect run.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const sessionId = nextSessionId(id);
    sessionIdRef.current = sessionId;

    const term = new Terminal({
      fontFamily: '"Cascadia Mono", "Consolas", "DejaVu Sans Mono", monospace',
      fontSize: useUi.getState().termFont,
      lineHeight: 1.2,
      cursorBlink: true,
      scrollback: SCROLLBACK_LINES,
      allowProposedApi: true,
      theme: THEMES[useUi.getState().theme].xterm,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(container);
    let initialSize: { cols: number; rows: number } | undefined;
    try {
      fit.fit();
      if (term.cols >= 2 && term.rows >= 1) {
        initialSize = { cols: term.cols, rows: term.rows };
      }
    } catch {
      // container may be zero-sized during first paint; resize handler retries
    }

    termRef.current = term;
    fitRef.current = fit;
    registerTerminal(sessionId, term);
    registerSession(sessionId, id);

    // keystrokes / paste -> PTY stdin
    const dataSub = term.onData((data) => {
      pty.write(sessionId, data).catch(() => {/* session gone */});
    });

    let disposed = false;
    pty
      .create({ id: sessionId, cwd, ...initialSize })
      .then(() => {
        if (disposed) return;
        setCreated(true);
        setError(null);
        // A fresh shell is alive — clear any stale "exited" flag.
        useUi.getState().markAlive(id);
      })
      .catch((e) => {
        if (!disposed) setError(String(e));
      });

    return () => {
      disposed = true;
      dataSub.dispose();
      unregisterTerminal(sessionId);
      unregisterSession(sessionId);
      // Tear the PTY down with the view (tab close / restart / cwd change).
      // The backend suppresses `Exited` for detached sessions, and the
      // session id is never reused, so no stale exit event can land here.
      pty.close(sessionId).catch(() => {});
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      if (sessionIdRef.current === sessionId) sessionIdRef.current = null;
      if (resizeTimer.current) window.clearTimeout(resizeTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, cwd]);

  // Debounced resize -> PTY (prevents ConPTY churn during window drags).
  const scheduleResize = useCallback(() => {
    if (resizeTimer.current) window.clearTimeout(resizeTimer.current);
    resizeTimer.current = window.setTimeout(() => {
      const term = termRef.current;
      const fit = fitRef.current;
      const sessionId = sessionIdRef.current;
      if (!term || !fit || !sessionId) return;
      try {
        fit.fit();
      } catch {
        return; // hidden tab or zero size
      }
      const { cols, rows } = term;
      if (cols < 2 || rows < 1) return;
      pty.resize(sessionId, cols, rows).catch(() => {});
    }, RESIZE_DEBOUNCE_MS);
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const ro = new ResizeObserver(() => scheduleResize());
    ro.observe(container);
    scheduleResize();
    // Appearance changes (theme / font size) re-fit every view: font size
    // changes the cell metrics, so cols/rows must be recomputed.
    const onRefit = () => scheduleResize();
    window.addEventListener(REFIT_EVENT, onRefit);
    return () => {
      ro.disconnect();
      window.removeEventListener(REFIT_EVENT, onRefit);
    };
  }, [scheduleResize]);

  // Fit when the tab becomes visible (hidden containers report 0x0).
  useEffect(() => {
    if (active) scheduleResize();
  }, [active, scheduleResize]);

  return (
    <div
      className="h-full w-full"
      style={{ display: active ? "block" : "none" }}
      ref={containerRef}
      data-testid={`terminal-${id}`}
    >
      {error && (
        <div className="p-3 font-mono text-sm text-red-400">
          Failed to start terminal: {error}
        </div>
      )}
      {!error && !created && (
        <div className="p-3 font-mono text-sm text-zinc-500">Starting shell…</div>
      )}
    </div>
  );
}

let tabCounter = 0;
function nextTabId(): string {
  tabCounter += 1;
  return `term-${Date.now().toString(36)}-${tabCounter}`;
}

export function TerminalPanel() {
  const { tabs, activeTabId, workspaceRoot, addTab, removeTab, markExited, setActiveTab } =
    useUi();
  const theme = useUi((s) => s.theme);
  const termFont = useUi((s) => s.termFont);

  // Push appearance changes into every live xterm instance, then ask each
  // view to re-fit (font size changes cols/rows).
  useEffect(() => {
    const xtermTheme = THEMES[theme].xterm;
    forEachTerminal((term) => {
      term.options.theme = xtermTheme;
      term.options.fontSize = termFont;
    });
    window.dispatchEvent(new Event(REFIT_EVENT));
  }, [theme, termFont]);

  // Global PTY event listeners: dispatch output to the owning xterm instance.
  //
  // The `disposed` guard matters: `listen()` resolves asynchronously, so a
  // StrictMode remount (mount → cleanup → mount) can run cleanup *before*
  // the first promise resolves. Without the guard that first listener is
  // never unsubscribed and every output chunk gets written to xterm twice.
  useEffect(() => {
    let disposed = false;
    const unsubs: Array<() => void> = [];
    const track = (p: Promise<() => void>) =>
      p.then((u) => {
        if (disposed) u();
        else unsubs.push(u);
      });
    track(
      onPtyOutput((p) => {
        const term = getTerminal(p.id);
        // xterm consumes bytes directly; no string decode needed.
        term?.write(b64ToBytes(p.data));
      }),
    );
    track(
      onPtyExit((p) => {
        // Route by session -> tab. Unknown sessions are stale (already
        // closed/replaced) and must not touch any tab's state.
        const tabId = tabForSession(p.id);
        if (tabId) markExited(tabId, p.exitCode);
      }),
    );
    return () => {
      disposed = true;
      unsubs.forEach((u) => u());
    };
  }, [markExited]);

  // Spawn the first tab automatically.
  useEffect(() => {
    if (useUi.getState().tabs.length === 0) {
      addTab({ id: nextTabId(), title: "Terminal", exited: false, exitCode: null });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const newTab = () => {
    addTab({ id: nextTabId(), title: `Terminal ${tabs.length + 1}`, exited: false, exitCode: null });
  };

  const closeTab = (id: string) => {
    // PTY teardown happens in TerminalView's cleanup via pty.close.
    removeTab(id);
  };

  return (
    <div className="flex h-full flex-col bg-zinc-950">
      {/* Tab strip */}
      <div className="flex h-8 shrink-0 items-center gap-px overflow-x-auto border-b border-zinc-800 bg-zinc-900/60 pl-1">
        {tabs.map((t) => (
          <div
            key={t.id}
            className={`group flex h-full cursor-pointer items-center gap-2 border-r border-zinc-800 px-3 text-xs ${
              t.id === activeTabId
                ? "bg-zinc-950 text-zinc-100"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
            onClick={() => setActiveTab(t.id)}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                t.exited ? "bg-red-500" : "bg-green-500"
              }`}
            />
            <span>{t.title}</span>
            <button
              className="ml-1 hidden rounded px-1 text-zinc-500 hover:text-zinc-200 group-hover:block"
              onClick={(e) => {
                e.stopPropagation();
                closeTab(t.id);
              }}
              aria-label={`Close ${t.title}`}
            >
              ×
            </button>
          </div>
        ))}
        <button
          className="ml-1 h-full px-2 text-xs text-zinc-500 hover:text-zinc-200"
          onClick={newTab}
          aria-label="New terminal"
        >
          +
        </button>
      </div>

      {/* Terminal stack */}
      <div className="relative min-h-0 flex-1 p-1">
        {tabs.map((t) => (
          <div
            key={t.id}
            className="absolute inset-1"
            style={{ display: t.id === activeTabId ? "block" : "none" }}
          >
            <TerminalView
              id={t.id}
              cwd={workspaceRoot ?? ""}
              active={t.id === activeTabId}
            />
            {t.exited && t.id === activeTabId && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-zinc-950/80">
                <p className="font-mono text-sm text-zinc-400">
                  Process exited{t.exitCode != null ? ` (code ${t.exitCode})` : ""}
                </p>
                <button
                  className="rounded bg-cyan-600 px-3 py-1 text-sm text-white hover:bg-cyan-500"
                  onClick={() => {
                    // Restart: drop the dead session and open a fresh one.
                    closeTab(t.id);
                    newTab();
                  }}
                >
                  Restart
                </button>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
