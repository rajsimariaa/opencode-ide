import { create } from "zustand";
import type { FileNode, GitStatusEntry } from "./lib/tauri";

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
  kind: "chat" | "file" | "diff";
  title: string;
  /** For file/diff tabs. */
  path?: string;
  /** For diff tabs: diff against the index (staged) vs worktree. */
  staged?: boolean;
}

interface UiState {
  workspaceRoot: string | null;
  sidebarOpen: boolean;
  terminalOpen: boolean;

  // Terminal panel
  tabs: TerminalTab[];
  activeTabId: string | null;

  // Center pane
  centerTabs: CenterTab[];
  activeCenterTabId: string | null;

  // File explorer
  fileTree: FileNode[];
  gitStatus: GitStatusEntry[];
  /** Expanded directory paths (for lazy tree rendering). */
  expandedDirs: Set<string>;

  setWorkspaceRoot: (root: string | null) => void;
  toggleSidebar: () => void;
  toggleTerminal: () => void;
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
  setGitStatus: (status: GitStatusEntry[]) => void;
  toggleDir: (path: string) => void;
}

/** The chat tab is always present as the first center tab. */
const CHAT_TAB: CenterTab = { id: "chat", kind: "chat", title: "Chat" };

export const useUi = create<UiState>((set) => ({
  workspaceRoot: null,
  sidebarOpen: true,
  terminalOpen: true,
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
