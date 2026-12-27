/** Shared display formatting for counts and money. */

import type { TokenTotals } from "./opencode";

/** 1234 → "1.2k", 5_400_000 → "5.4M" (exact values under 1000). */
export function formatTokens(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const abs = Math.abs(n);
  if (abs < 1000) return Math.round(n).toString();
  if (abs < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** Sum every bucket of a TokenUsage.Info-style object. */
export function sumTokens(t?: TokenTotals | null): number {
  if (!t) return 0;
  return (
    (t.input ?? 0) +
    (t.output ?? 0) +
    (t.reasoning ?? 0) +
    (t.cache?.read ?? 0) +
    (t.cache?.write ?? 0)
  );
}

/** `$0.0042` / `$12.31` — two decimals below $100, none above. */
export function formatUsd(n: number): string {
  if (!Number.isFinite(n)) return "$0.00";
  if (n !== 0 && Math.abs(n) < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}
