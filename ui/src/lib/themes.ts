import type { ITheme } from "@xterm/xterm";

export type ThemeName = "midnight" | "emerald" | "violet" | "daylight";

export interface ThemeDef {
  label: string;
  /** [page background, panel, accent] — drives the settings swatch. */
  swatch: [string, string, string];
  /** Per-theme xterm.js colors (applied to every open terminal). */
  xterm: ITheme;
}

const DARK_ANSI = {
  black: "#18181b",
  red: "#f87171",
  green: "#4ade80",
  yellow: "#facc15",
  blue: "#60a5fa",
  magenta: "#c084fc",
  white: "#e4e4e7",
  brightBlack: "#52525b",
  brightRed: "#fca5a5",
  brightGreen: "#86efac",
  brightYellow: "#fde047",
  brightBlue: "#93c5fd",
  brightMagenta: "#d8b4fe",
  brightCyan: "#67e8f9",
  brightWhite: "#fafafa",
};

export const THEMES: Record<ThemeName, ThemeDef> = {
  midnight: {
    label: "Midnight",
    swatch: ["#09090b", "#18181b", "#22d3ee"],
    xterm: {
      ...DARK_ANSI,
      background: "#09090b",
      foreground: "#e4e4e7",
      cursor: "#22d3ee",
      selectionBackground: "#3f3f46",
      cyan: "#22d3ee",
    },
  },
  emerald: {
    label: "Emerald",
    swatch: ["#09090b", "#18181b", "#34d399"],
    xterm: {
      ...DARK_ANSI,
      background: "#09090b",
      foreground: "#e4e4e7",
      cursor: "#34d399",
      selectionBackground: "#3f3f46",
      cyan: "#34d399",
    },
  },
  violet: {
    label: "Violet",
    swatch: ["#09090b", "#18181b", "#a78bfa"],
    xterm: {
      ...DARK_ANSI,
      background: "#09090b",
      foreground: "#e4e4e7",
      cursor: "#a78bfa",
      selectionBackground: "#3f3f46",
      cyan: "#a78bfa",
    },
  },
  daylight: {
    label: "Daylight",
    swatch: ["#f7f8fa", "#ffffff", "#2563eb"],
    xterm: {
      background: "#ffffff",
      foreground: "#18181b",
      cursor: "#2563eb",
      selectionBackground: "#dbeafe",
      black: "#18181b",
      red: "#dc2626",
      green: "#16a34a",
      yellow: "#ca8a04",
      blue: "#2563eb",
      magenta: "#9333ea",
      cyan: "#0891b2",
      white: "#d4d4d8",
      brightBlack: "#71717a",
      brightRed: "#ef4444",
      brightGreen: "#22c55e",
      brightYellow: "#eab308",
      brightBlue: "#3b82f6",
      brightMagenta: "#a855f7",
      brightCyan: "#06b6d4",
      brightWhite: "#f5f5f5",
    },
  },
};

export const THEME_NAMES = Object.keys(THEMES) as ThemeName[];

export function isThemeName(v: unknown): v is ThemeName {
  return typeof v === "string" && v in THEMES;
}

/** Apply a theme to the document (drives every `--color-*` override). */
export function applyDocumentTheme(name: ThemeName): void {
  document.documentElement.dataset.theme = name;
}
