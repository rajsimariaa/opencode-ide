import { Terminal } from "@xterm/xterm";

/**
 * Live xterm instances keyed by **PTY session id**.
 *
 * Session ids are unique per creation (a tab may recreate its PTY when the
 * workspace changes), so stale events from an old session never find a
 * terminal here and are dropped.
 */
const terminals = new Map<string, Terminal>();

/** Maps the current PTY session id of a tab back to its stable tab id. */
const sessionToTab = new Map<string, string>();

export function registerTerminal(sessionId: string, term: Terminal): void {
  terminals.set(sessionId, term);
}

export function unregisterTerminal(sessionId: string): void {
  terminals.delete(sessionId);
}

export function getTerminal(sessionId: string): Terminal | undefined {
  return terminals.get(sessionId);
}

/** Bind a PTY session to the tab that owns it (for exit-event routing). */
export function registerSession(sessionId: string, tabId: string): void {
  sessionToTab.set(sessionId, tabId);
}

export function unregisterSession(sessionId: string): void {
  sessionToTab.delete(sessionId);
}

/**
 * Tab id that owns `sessionId`, or `undefined` if the session is stale
 * (already closed/replaced) — the caller should ignore such events.
 */
export function tabForSession(sessionId: string): string | undefined {
  return sessionToTab.get(sessionId);
}

/** Apply a callback to every live terminal (theme / font-size changes). */
export function forEachTerminal(cb: (term: Terminal, sessionId: string) => void): void {
  for (const [id, term] of terminals) cb(term, id);
}
