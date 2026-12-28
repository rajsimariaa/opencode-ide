import { create } from "zustand";
import type { FileNode } from "./lib/tauri";
import { applyDocumentTheme, isThemeName, type ThemeName } from "./lib/themes";

export interface TerminalTab {
  id: string;
  title: string;
  /** Set when the child process has exited. */
  exited: boolean;
  exitCode: number | null;
}

/** Tabs in the center pane. */
export interface CenterTab {
  id: string;
  kind: "chat" | "file" | "diff" | "team";
  title: string;
  /** For file/diff tabs. */
  path?: string;
  /** For diff tabs: diff against the index (staged) vs worktree. */
  staged?: boolean;
}

// ---------- persisted layout & appearance ----------

const LAYOUT_KEY = "ocide.layout";
const APPEARANCE_KEY = "ocide.appearance";

export const DEFAULT_SIDEBAR_W = 256;
export const DEFAULT_TERM_H = 224;
export const MIN_SIDEBAR_W = 180;
export const MAX_SIDEBAR_W = 480;
export const MIN_TERM_H = 140;

const clamp = (v: number, min: number, max: number) =>
  Math.min(max, Math.max(min, v));

function loadLayout(): { sidebarW: number; termH: number } {
  try {
    const raw = localStorage.getItem(LAYOUT_KEY);
    if (raw) {
      const v = JSON.parse(raw) as { sidebarW?: number; termH?: number };
      return {
        sidebarW: clamp(v.sidebarW ?? DEFAULT_SIDEBAR_W, MIN_SIDEBAR_W, MAX_SIDEBAR_W),
        termH: clamp(v.termH ?? DEFAULT_TERM_H, MIN_TERM_H, 1200),
      };
    }
  } catch {
    /* corrupted storage — fall back to defaults */
  }
  return { sidebarW: DEFAULT_SIDEBAR_W, termH: DEFAULT_TERM_H };
}

function loadAppearance(): { theme: ThemeName; termFont: number } {
  try {
    const raw = localStorage.getItem(APPEARANCE_KEY);
    if (raw) {
      const v = JSON.parse(raw) as { theme?: unknown; termFont?: number };
      return {
        theme: isThemeName(v.theme) ? v.theme : "midnight",
        termFont: clamp(Math.round(v.termFont ?? 13), 10, 22),
      };
    }
  } catch {
    /* corrupted storage — fall back to defaults */
  }
  return { theme: "midnight", termFont: 13 };
}

// Debounced persistence: drag sliders fire on every mousemove.
let persistTimer: number | null = null;
function schedulePersist(key: string, value: unknown): void {
  if (persistTimer) window.clearTimeout(persistTimer);
  persistTimer = window.setTimeout(() => {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* storage full/blocked — layout just won't persist */
    }
  }, 250);
}

interface UiState {
  workspaceRoot: string | null;
  sidebarOpen: boolean;
  terminalOpen: boolean;

  // Layout (persisted)
  sidebarW: number;
  termH: number;

  // Appearance (persisted)
  theme: ThemeName;
  termFont: number;

  // Terminal panel
  tabs: TerminalTab[];
  activeTabId: string | null;

  // Center pane
  centerTabs: CenterTab[];
  activeCenterTabId: string | null;

  // File explorer
  fileTree: FileNode[];
  gitStatus: import("./lib/tauri").GitStatusEntry[];
  /** Expanded directory paths (for lazy tree rendering). */
  expandedDirs: Set<string>;

  setWorkspaceRoot: (root: string | null) => void;
  toggleSidebar: () => void;
  toggleTerminal: () => void;
  setSidebarW: (w: number) => void;
  setTermH: (h: number) => void;
  resetLayout: () => void;
  setTheme: (t: ThemeName) => void;
  setTermFont: (px: number) => void;
  addTab: (tab: TerminalTab) => void;
  removeTab: (id: string) => void;
  markExited: (id: string, exitCode: number | null) => void;
  /** Clear a stale exited flag when a fresh shell starts for the tab. */
  markAlive: (id: string) => void;
  setActiveTab: (id: string) => void;

  openCenterTab: (tab: CenterTab) => void;
  closeCenterTab: (id: string) => void;
  setActiveCenterTab: (id: string) => void;

  setFileTree: (tree: FileNode[]) => void;
  setGitStatus: (status: import("./lib/tauri").GitStatusEntry[]) => void;
  toggleDir: (path: string) => void;
}

/** The chat tab is always present as the first center tab. */
const CHAT_TAB: CenterTab = { id: "chat", kind: "chat", title: "Chat" };

const initialLayout = loadLayout();
const initialAppearance = loadAppearance();

export const useUi = create<UiState>((set) => ({
  workspaceRoot: null,
  sidebarOpen: true,
  terminalOpen: true,

  sidebarW: initialLayout.sidebarW,
  termH: initialLayout.termH,

  theme: initialAppearance.theme,
  termFont: initialAppearance.termFont,

  tabs: [],
  activeTabId: null,

  centerTabs: [CHAT_TAB],
  activeCenterTabId: "chat",

  fileTree: [],
  gitStatus: [],
  expandedDirs: new Set<string>(),

  setWorkspaceRoot: (root) => set({ workspaceRoot: root }),
  toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),
  toggleTerminal: () => set((s) => ({ terminalOpen: !s.terminalOpen })),
  setSidebarW: (w) => {
    const sidebarW = clamp(w, MIN_SIDEBAR_W, MAX_SIDEBAR_W);
    set({ sidebarW });
    schedulePersist(LAYOUT_KEY, { sidebarW, termH: useUi.getState().termH });
  },
  setTermH: (h) => {
    const termH = Math.max(MIN_TERM_H, Math.round(h));
    set({ termH });
    schedulePersist(LAYOUT_KEY, { sidebarW: useUi.getState().sidebarW, termH });
  },
  resetLayout: () => {
    set({ sidebarW: DEFAULT_SIDEBAR_W, termH: DEFAULT_TERM_H });
    schedulePersist(LAYOUT_KEY, {
      sidebarW: DEFAULT_SIDEBAR_W,
      termH: DEFAULT_TERM_H,
    });
  },
  setTheme: (theme) => {
    set({ theme });
    applyDocumentTheme(theme);
    schedulePersist(APPEARANCE_KEY, {
      theme,
      termFont: useUi.getState().termFont,
    });
  },
  setTermFont: (px) => {
    const termFont = clamp(Math.round(px), 10, 22);
    set({ termFont });
    schedulePersist(APPEARANCE_KEY, {
      theme: useUi.getState().theme,
      termFont,
    });
  },

  addTab: (tab) => set((s) => ({ tabs: [...s.tabs, tab], activeTabId: tab.id })),
  removeTab: (id) =>
    set((s) => {
      const tabs = s.tabs.filter((t) => t.id !== id);
      const activeTabId =
        s.activeTabId === id ? (tabs.at(-1)?.id ?? null) : s.activeTabId;
      return { tabs, activeTabId };
    }),
  markExited: (id, exitCode) =>
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === id ? { ...t, exited: true, exitCode } : t,
      ),
    })),
  markAlive: (id) =>
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === id ? { ...t, exited: false, exitCode: null } : t,
      ),
    })),
  setActiveTab: (id) => set({ activeTabId: id }),

  openCenterTab: (tab) =>
    set((s) => {
      const existing = s.centerTabs.find(
        (t) => t.kind === tab.kind && t.path === tab.path && t.staged === tab.staged,
      );
      if (existing) {
        return { activeCenterTabId: existing.id };
      }
      return {
        centerTabs: [...s.centerTabs, tab],
        activeCenterTabId: tab.id,
      };
    }),
  closeCenterTab: (id) =>
    set((s) => {
      if (id === "chat") return {}; // chat is permanent
      const centerTabs = s.centerTabs.filter((t) => t.id !== id);
      const activeCenterTabId =
        s.activeCenterTabId === id
          ? (centerTabs.at(-1)?.id ?? "chat")
          : s.activeCenterTabId;
      return { centerTabs, activeCenterTabId };
    }),
  setActiveCenterTab: (id) => set({ activeCenterTabId: id }),

  setFileTree: (fileTree) => set({ fileTree }),
  setGitStatus: (gitStatus) => set({ gitStatus }),
  toggleDir: (path) =>
    set((s) => {
      const next = new Set(s.expandedDirs);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return { expandedDirs: next };
    }),
}));

// Apply the persisted theme before anything renders (App also re-applies on
// change; this covers the very first paint after a reload).
applyDocumentTheme(initialAppearance.theme);