import { useEffect, useMemo, useRef, useState } from "react";
import { oc, type OcModel } from "../lib/opencode";

interface ModelPickerProps {
  /** Currently selected model ref, if any. */
  current: { providerID: string; id: string } | null;
  disabled?: boolean;
  /** Called with (providerID, modelID) when a model is picked. */
  onPick: (providerID: string, modelID: string) => void;
}

function formatContext(n?: number): string {
  if (!n) return "";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}

/**
 * Model selector styled like opencode's `/models` picker: a button showing
 * the active model that opens a searchable, provider-grouped list.
 */
export function ModelPicker({ current, disabled, onPick }: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [models, setModels] = useState<OcModel[]>([]);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  // Load models lazily on first open.
  useEffect(() => {
    if (!open || models.length > 0 || loading) return;
    setLoading(true);
    oc
      .models()
      .then((m) => {
        setModels(m);
        setError(null);
      })
      .catch((e) => setError(String(e)))
      .finally(() => setLoading(false));
  }, [open, models.length, loading]);

  // Focus search on open; close on outside click / Escape.
  useEffect(() => {
    if (!open) return;
    searchRef.current?.focus();
    const onDown = (e: MouseEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const enabled = models.filter((m) => m.enabled !== false);
    const matched = q
      ? enabled.filter(
          (m) =>
            m.name.toLowerCase().includes(q) ||
            m.modelID.toLowerCase().includes(q) ||
            m.providerID.toLowerCase().includes(q),
        )
      : enabled;
    const byProvider = new Map<string, OcModel[]>();
    for (const m of matched) {
      const list = byProvider.get(m.providerID) ?? [];
      list.push(m);
      byProvider.set(m.providerID, list);
    }
    // Sort providers alphabetically; keep model order from the server
    // (it sorts by capability/recency).
    return [...byProvider.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [models, query]);

  const label = current
    ? `${current.providerID}/${current.id}`
    : "Select model…";

  return (
    <div className="relative" ref={containerRef}>
      <button
        className="max-w-64 truncate rounded border border-zinc-800 bg-zinc-900 px-2 py-1 font-mono text-xs text-cyan-300 hover:border-zinc-600 disabled:opacity-50"
        onClick={() => setOpen((o) => !o)}
        disabled={disabled}
        title="Choose model"
      >
        ⚡ {label} ▾
      </button>

      {open && (
        <div className="absolute left-0 top-9 z-30 w-96 overflow-hidden rounded border border-zinc-700 bg-zinc-900 shadow-2xl">
          <div className="border-b border-zinc-800 p-2">
            <input
              ref={searchRef}
              className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-sm text-zinc-200 outline-none placeholder:text-zinc-600 focus:border-cyan-700"
              placeholder="Search models…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <div className="max-h-80 overflow-auto py-1">
            {loading && (
              <div className="px-3 py-2 text-sm text-zinc-500">Loading models…</div>
            )}
            {error && (
              <div className="px-3 py-2 text-sm text-red-400">{error}</div>
            )}
            {!loading && !error && groups.length === 0 && (
              <div className="px-3 py-2 text-sm text-zinc-500">No models match.</div>
            )}
            {groups.map(([provider, list]) => (
              <div key={provider}>
                <div className="px-3 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wide text-zinc-500">
                  {provider}
                </div>
                {list.map((m) => {
                  const active =
                    current?.providerID === m.providerID && current?.id === m.modelID;
                  return (
                    <button
                      key={`${m.providerID}/${m.modelID}`}
                      className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm hover:bg-zinc-800 ${
                        active ? "bg-zinc-800 text-cyan-300" : "text-zinc-200"
                      }`}
                      onClick={() => {
                        onPick(m.providerID, m.modelID);
                        setOpen(false);
                      }}
                    >
                      <span className="w-4 shrink-0 text-xs">
                        {active ? "✓" : ""}
                      </span>
                      <span className="truncate">{m.name}</span>
                      <span className="ml-auto shrink-0 font-mono text-[10px] text-zinc-500">
                        {formatContext(m.limit?.context)}
                      </span>
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
