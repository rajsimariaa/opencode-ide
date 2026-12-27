import { useCallback, useEffect, useState } from "react";
import {
  oc,
  type OcCredential,
  type OcIntegration,
  type OcSession,
} from "../lib/opencode";
import { formatTokens, formatUsd, sumTokens } from "../lib/format";
import { contextLimitFor, useChat } from "../store/chat";
import { THEME_NAMES, THEMES, type ThemeName } from "../lib/themes";
import {
  MAX_SIDEBAR_W,
  MIN_SIDEBAR_W,
  useUi,
} from "../store";

interface SettingsDialogProps {
  open: boolean;
  onClose: () => void;
}

type Tab = "keys" | "signins" | "saved" | "usage" | "appearance";

/**
 * Settings → Usage: context-window readout, lifetime token/spend totals,
 * and a per-session breakdown (live values for the active session).
 */
function UsageTab() {
  const activeSessionId = useChat((s) => s.activeSessionId);
  const contextTokens = useChat((s) => s.contextTokens);
  const sessionCost = useChat((s) => s.sessionCost);
  const sessionTokens = useChat((s) => s.sessionTokens);
  const currentModel = useChat((s) => s.currentModel);
  const models = useChat((s) => s.models);
  const [rows, setRows] = useState<OcSession[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    oc.sessions()
      .then((s) => {
        if (!cancelled) {
          setRows(s);
          setError(null);
        }
      })
      .catch((e) => {
        if (!cancelled) setError(String(e));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const contextLimit = contextLimitFor(models, currentModel);
  const pct =
    contextTokens != null && contextLimit
      ? Math.min(999, Math.round((contextTokens / contextLimit) * 100))
      : null;

  // Sessions with recorded usage; live values override the active row.
  const withUsage = (rows ?? [])
    .map((s) =>
      s.id === activeSessionId && sessionTokens
        ? { ...s, tokens: sessionTokens, cost: sessionCost ?? s.cost }
        : s,
    )
    .filter((s) => sumTokens(s.tokens) > 0 || (s.cost ?? 0) > 0);
  const totals = withUsage.reduce(
    (acc, s) => ({
      tokens: acc.tokens + sumTokens(s.tokens),
      cost: acc.cost + (s.cost ?? 0),
    }),
    { tokens: 0, cost: 0 },
  );

  const barColor =
    pct == null
      ? ""
      : pct >= 90
        ? "bg-red-500"
        : pct >= 70
          ? "bg-amber-500"
          : "bg-cyan-500";

  return (
    <div className="space-y-7">
      {/* Context window */}
      <section>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-500">
          Context window
        </h3>
        {pct != null && contextTokens != null && contextLimit ? (
          <>
            <div className="mb-1.5 flex justify-between gap-3 text-xs">
              <span className="truncate text-zinc-400">
                {currentModel
                  ? `${currentModel.providerID}/${currentModel.id}`
                  : "Current model"}
              </span>
              <span className="shrink-0 font-mono text-zinc-200">
                {contextTokens.toLocaleString()} /{" "}
                {contextLimit.toLocaleString()} tokens · {pct}%
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-800">
              <div
                className={`h-full rounded-full transition-all ${barColor}`}
                style={{ width: `${Math.min(100, pct)}%` }}
              />
            </div>
            <p className="mt-1.5 text-[11px] text-zinc-600">
              Prompt size of the latest request (fresh input + cache) — the
              chat bar shows the same figure live and turns amber/red as the
              window fills up.
            </p>
          </>
        ) : (
          <p className="text-sm text-zinc-500">
            No context data yet — send a prompt and the readout appears here
            and in the chat bar.
          </p>
        )}
      </section>

      {/* Lifetime totals */}
      <section>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-500">
          Usage across sessions
        </h3>
        {error && (
          <p className="text-sm text-red-400">Could not load usage: {error}</p>
        )}
        {!rows && !error && (
          <p className="text-sm text-zinc-500">Loading usage…</p>
        )}
        {rows && (
          <>
            <div className="mb-2 flex gap-8 rounded border border-zinc-800 bg-zinc-950/50 px-4 py-2.5">
              <div>
                <div className="text-[10px] uppercase tracking-wide text-zinc-600">
                  Tokens
                </div>
                <div className="font-mono text-sm text-zinc-100">
                  {formatTokens(totals.tokens)}
                </div>
              </div>
              <div>
                <div className="text-[10px] uppercase tracking-wide text-zinc-600">
                  Spend
                </div>
                <div className="font-mono text-sm text-zinc-100">
                  {formatUsd(totals.cost)}
                </div>
              </div>
              <div>
                <div className="text-[10px] uppercase tracking-wide text-zinc-600">
                  Sessions
                </div>
                <div className="font-mono text-sm text-zinc-100">
                  {withUsage.length}
                </div>
              </div>
            </div>

            {withUsage.length === 0 ? (
              <p className="text-sm text-zinc-500">No usage recorded yet.</p>
            ) : (
              <div className="space-y-1">
                {withUsage.map((s) => (
                  <div
                    key={s.id}
                    className="flex items-center gap-3 rounded border border-zinc-800 bg-zinc-950/50 px-3 py-1.5 text-xs"
                  >
                    <span className="min-w-0 flex-1 truncate text-zinc-300">
                      {s.title || s.id}
                    </span>
                    {s.id === activeSessionId && (
                      <span className="rounded bg-cyan-950 px-1.5 py-0.5 text-[10px] text-cyan-300">
                        current
                      </span>
                    )}
                    <span className="shrink-0 font-mono text-zinc-400">
                      {formatTokens(sumTokens(s.tokens))} tok
                    </span>
                    <span className="w-16 shrink-0 text-right font-mono text-zinc-400">
                      {formatUsd(s.cost ?? 0)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}

/** Settings → Appearance: themes, terminal font size, layout sizes. */
function AppearanceTab() {
  const theme = useUi((s) => s.theme);
  const termFont = useUi((s) => s.termFont);
  const sidebarW = useUi((s) => s.sidebarW);
  const termH = useUi((s) => s.termH);
  const setTheme = useUi((s) => s.setTheme);
  const setTermFont = useUi((s) => s.setTermFont);
  const setSidebarW = useUi((s) => s.setSidebarW);
  const setTermH = useUi((s) => s.setTermH);
  const resetLayout = useUi((s) => s.resetLayout);

  return (
    <div className="space-y-7">
      {/* Themes */}
      <section>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-500">
          Theme
        </h3>
        <div className="grid grid-cols-4 gap-3">
          {THEME_NAMES.map((name) => {
            const def = THEMES[name];
            const active = theme === name;
            return (
              <button
                key={name}
                className={`rounded-lg border p-2 text-left transition-colors ${
                  active
                    ? "border-cyan-600 bg-zinc-800"
                    : "border-zinc-700 bg-zinc-950/60 hover:border-zinc-500"
                }`}
                onClick={() => setTheme(name as ThemeName)}
              >
                <span
                  className="mb-2 flex h-10 w-full items-center gap-1.5 rounded border border-black/20 px-2"
                  style={{ background: def.swatch[0] }}
                >
                  <span
                    className="h-5 w-5 rounded"
                    style={{ background: def.swatch[1] }}
                  />
                  <span
                    className="h-5 flex-1 rounded"
                    style={{ background: def.swatch[2] }}
                  />
                </span>
                <span
                  className={`block text-xs ${active ? "text-cyan-300" : "text-zinc-300"}`}
                >
                  {def.label}
                </span>
              </button>
            );
          })}
        </div>
      </section>

      {/* Terminal font size */}
      <section>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-500">
          Terminal font size — <span className="font-mono text-zinc-300">{termFont}px</span>
        </h3>
        <input
          type="range"
          min={10}
          max={22}
          step={1}
          value={termFont}
          onChange={(e) => setTermFont(Number(e.target.value))}
          className="w-full accent-cyan-500"
        />
        <div className="mt-1 flex justify-between font-mono text-[10px] text-zinc-600">
          <span>10px</span>
          <span>22px</span>
        </div>
      </section>

      {/* Layout sizes */}
      <section>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-500">
          Layout
        </h3>
        <div className="space-y-4">
          <div>
            <div className="mb-1 flex justify-between text-xs text-zinc-400">
              <span>Sidebar width</span>
              <span className="font-mono text-zinc-300">{sidebarW}px</span>
            </div>
            <input
              type="range"
              min={MIN_SIDEBAR_W}
              max={MAX_SIDEBAR_W}
              step={4}
              value={sidebarW}
              onChange={(e) => setSidebarW(Number(e.target.value))}
              className="w-full accent-cyan-500"
            />
          </div>
          <div>
            <div className="mb-1 flex justify-between text-xs text-zinc-400">
              <span>Terminal height</span>
              <span className="font-mono text-zinc-300">{termH}px</span>
            </div>
            <input
              type="range"
              min={140}
              max={900}
              step={10}
              value={Math.min(termH, 900)}
              onChange={(e) => setTermH(Number(e.target.value))}
              className="w-full accent-cyan-500"
            />
          </div>
          <button
            className="rounded border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
            onClick={resetLayout}
          >
            Reset layout to defaults
          </button>
        </div>
        <p className="mt-3 text-[11px] text-zinc-600">
          You can also drag the edges: the sidebar's right edge and the
          terminal's top edge. Sizes are remembered per machine.
        </p>
      </section>
    </div>
  );
}

/**
 * Settings dialog: enter API keys and sign in to providers — the same
 * credentials opencode itself uses (stored by `opencode serve`, so they
 * work for the CLI too).
 */
export function SettingsDialog({ open, onClose }: SettingsDialogProps) {
  const [tab, setTab] = useState<Tab>("keys");
  const [integrations, setIntegrations] = useState<OcIntegration[]>([]);
  const [credentials, setCredentials] = useState<OcCredential[]>([]);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Per-integration key input state.
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [keyValue, setKeyValue] = useState("");
  const [saving, setSaving] = useState(false);

  // OAuth flow state.
  const [oauthBusy, setOauthBusy] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [ints, creds] = await Promise.all([
        oc.integrations(),
        oc.credentials(),
      ]);
      setIntegrations(ints);
      setCredentials(creds);
      setError(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) void refresh();
  }, [open, refresh]);

  // Close on Escape.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const connectedIds = new Set(credentials.map((c) => c.integrationID));
  for (const i of integrations) {
    if (i.connections?.length) connectedIds.add(i.id);
  }

  const q = query.trim().toLowerCase();
  const matches = (i: OcIntegration) =>
    !q || i.name.toLowerCase().includes(q) || i.id.toLowerCase().includes(q);
  // Pin the user's own provider (OpenCode Go / Console) at the top — it's
  // the integration people need most and the list has 300+ entries.
  const opencodeFirst = (a: OcIntegration, b: OcIntegration) =>
    (a.id === "opencode" ? -1 : 0) - (b.id === "opencode" ? -1 : 0) ||
    a.name.localeCompare(b.name);
  const filtered = integrations.filter(matches).sort(opencodeFirst);

  const hasMethod = (i: OcIntegration, type: string) =>
    i.methods?.some((m) => m.type === type);

  const saveKey = async (integration: OcIntegration) => {
    if (!keyValue.trim()) return;
    setSaving(true);
    setNotice(null);
    setError(null);
    try {
      await oc.connectKey(integration.id, keyValue.trim());
      setNotice(`API key saved for ${integration.name}.`);
      setKeyValue("");
      setExpandedId(null);
      await refresh();
    } catch (e) {
      setError(`Save failed: ${String(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const startOauth = async (integration: OcIntegration) => {
    const method = integration.methods?.find((m) => m.type === "oauth");
    const methodId = method?.id;
    if (!methodId) {
      setError(`${integration.name}: no OAuth method available`);
      return;
    }
    setOauthBusy(integration.id);
    setNotice(null);
    setError(null);
    try {
      const attempt = await oc.oauthBegin(integration.id, methodId);
      if (attempt?.url) await oc.openUrl(attempt.url);
      setNotice(
        `${attempt.instructions || `Complete the sign-in for ${integration.name} in your browser…`}`,
      );
      // Poll until the browser flow finishes (max ~3 minutes).
      const attemptId = attempt.attemptID;
      for (let i = 0; i < 90; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        const status = await oc.oauthStatus(integration.id, attemptId);
        if (status?.status === "complete") {
          setNotice(`Signed in to ${integration.name}.`);
          await refresh();
          return;
        }
        if (status?.status === "failed" || status?.status === "expired") {
          setError(
            `${integration.name} sign-in ${status.status}${status.message ? `: ${status.message}` : ""}`,
          );
          return;
        }
      }
      setError(`${integration.name} sign-in timed out.`);
    } catch (e) {
      setError(`Sign-in failed: ${String(e)}`);
    } finally {
      setOauthBusy(null);
    }
  };

  const removeCredential = async (cred: OcCredential) => {
    try {
      await oc.deleteCredential(cred.id);
      await refresh();
    } catch (e) {
      setError(String(e));
    }
  };

  const activateCredential = async (cred: OcCredential) => {
    try {
      await oc.activateCredential(cred.id);
      setNotice(`Activated "${cred.label}".`);
      await refresh();
    } catch (e) {
      setError(String(e));
    }
  };

  const tabs: Array<{ id: Tab; label: string }> = [
    { id: "keys", label: "API Keys" },
    { id: "signins", label: "Sign-ins" },
    { id: "saved", label: `Saved (${credentials.length})` },
    { id: "usage", label: "Usage" },
    { id: "appearance", label: "Appearance" },
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex h-full max-h-[640px] w-full max-w-2xl flex-col overflow-hidden rounded-lg border border-zinc-700 bg-zinc-900 shadow-2xl">
        {/* Header */}
        <div className="flex h-11 shrink-0 items-center border-b border-zinc-800 px-4">
          <span className="text-sm font-semibold text-zinc-100">Settings</span>
          <button
            className="ml-auto rounded px-2 py-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            onClick={onClose}
            aria-label="Close settings"
          >
            ×
          </button>
        </div>

        {/* Tabs */}
        <div className="flex h-9 shrink-0 items-stretch border-b border-zinc-800 px-2">
          {tabs.map((t) => (
            <button
              key={t.id}
              className={`px-3 text-xs ${
                tab === t.id
                  ? "border-b-2 border-cyan-500 text-cyan-300"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>

        {/* Notices */}
        {notice && (
          <div className="shrink-0 border-b border-green-900/50 bg-green-950/40 px-4 py-2 text-xs text-green-400">
            {notice}
          </div>
        )}
        {error && (
          <div className="shrink-0 border-b border-red-900/50 bg-red-950/40 px-4 py-2 text-xs text-red-400">
            {error}
          </div>
        )}

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-auto p-4">
          {loading && <p className="text-sm text-zinc-500">Loading…</p>}

          {!loading && (tab === "keys" || tab === "signins") && (
            <>
              <input
                className="mb-3 w-full rounded border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-200 outline-none placeholder:text-zinc-600 focus:border-cyan-700"
                placeholder="Search providers…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <div className="space-y-1">
                {filtered
                  .filter((i) =>
                    tab === "keys"
                      ? hasMethod(i, "key") || hasMethod(i, "env")
                      : hasMethod(i, "oauth"),
                  )
                  .map((i) => {
                    const connected = connectedIds.has(i.id);
                    const expanded = expandedId === i.id;
                    return (
                      <div
                        key={i.id}
                        className="rounded border border-zinc-800 bg-zinc-950/50"
                      >
                        <div className="flex items-center gap-2 px-3 py-2">
                          <span
                            className={`h-1.5 w-1.5 shrink-0 rounded-full ${connected ? "bg-green-500" : "bg-zinc-600"}`}
                          />
                          <span className="truncate text-sm text-zinc-200">
                            {i.name}
                          </span>
                          <span className="ml-auto flex shrink-0 items-center gap-2">
                            {connected && (
                              <span className="text-[10px] uppercase text-green-500">
                                connected
                              </span>
                            )}
                            {tab === "keys" &&
                              (expanded ? (
                                <button
                                  className="text-xs text-zinc-500 hover:text-zinc-300"
                                  onClick={() => setExpandedId(null)}
                                >
                                  cancel
                                </button>
                              ) : (
                                <button
                                  className="rounded bg-zinc-800 px-2 py-1 text-xs text-zinc-200 hover:bg-zinc-700"
                                  onClick={() => {
                                    setExpandedId(i.id);
                                    setKeyValue("");
                                  }}
                                >
                                  {connected ? "Update key" : "Add key"}
                                </button>
                              ))}
                            {tab === "signins" && (
                              <button
                                className="rounded bg-cyan-700 px-2 py-1 text-xs text-white hover:bg-cyan-600 disabled:opacity-50"
                                disabled={oauthBusy === i.id}
                                onClick={() => void startOauth(i)}
                              >
                                {oauthBusy === i.id
                                  ? "Waiting…"
                                  : connected
                                    ? "Re-sign in"
                                    : "Sign in"}
                              </button>
                            )}
                          </span>
                        </div>
                        {expanded && tab === "keys" && (
                          <div className="flex gap-2 border-t border-zinc-800 p-3">
                            <input
                              type="password"
                              className="flex-1 rounded border border-zinc-700 bg-zinc-950 px-3 py-1.5 font-mono text-sm text-zinc-200 outline-none focus:border-cyan-700"
                              placeholder={`API key for ${i.name}`}
                              value={keyValue}
                              onChange={(e) => setKeyValue(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") void saveKey(i);
                              }}
                              autoFocus
                            />
                            <button
                              className="rounded bg-green-700 px-3 py-1.5 text-sm font-medium text-white hover:bg-green-600 disabled:opacity-50"
                              disabled={saving || !keyValue.trim()}
                              onClick={() => void saveKey(i)}
                            >
                              {saving ? "Saving…" : "Save"}
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                {filtered.filter((i) =>
                  tab === "keys"
                    ? hasMethod(i, "key") || hasMethod(i, "env")
                    : hasMethod(i, "oauth"),
                ).length === 0 && (
                  <p className="text-sm text-zinc-500">No providers match.</p>
                )}
              </div>
              <p className="mt-4 text-xs text-zinc-600">
                Keys are stored by the local opencode server — the same
                credentials your opencode CLI uses.
              </p>
            </>
          )}

          {!loading && tab === "saved" && (
            <div className="space-y-1">
              {credentials.map((c) => {
                const integ = integrations.find((i) => i.id === c.integrationID);
                return (
                  <div
                    key={c.id}
                    className="flex items-center gap-3 rounded border border-zinc-800 bg-zinc-950/50 px-3 py-2"
                  >
                    <span
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${c.active ? "bg-green-500" : "bg-zinc-600"}`}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm text-zinc-200">
                        {integ?.name ?? c.integrationID}
                      </div>
                      <div className="truncate font-mono text-[10px] text-zinc-500">
                        {c.label}
                      </div>
                    </div>
                    {c.active ? (
                      <span className="text-[10px] uppercase text-green-500">
                        active
                      </span>
                    ) : (
                      <button
                        className="rounded bg-zinc-800 px-2 py-1 text-xs text-zinc-200 hover:bg-zinc-700"
                        onClick={() => void activateCredential(c)}
                      >
                        Activate
                      </button>
                    )}
                    <button
                      className="rounded bg-red-900/60 px-2 py-1 text-xs text-red-300 hover:bg-red-800"
                      onClick={() => void removeCredential(c)}
                    >
                      Delete
                    </button>
                  </div>
                );
              })}
              {credentials.length === 0 && (
                <p className="text-sm text-zinc-500">
                  No saved credentials yet — add an API key or sign in.
                </p>
              )}
            </div>
          )}

          {tab === "usage" && <UsageTab />}
          {tab === "appearance" && <AppearanceTab />}
        </div>
      </div>
    </div>
  );
}
