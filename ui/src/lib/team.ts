/**
 * The agent team: definitions, on-disk agent files, and kickoff briefs.
 *
 * When a workspace opens for the first time the IDE writes four agent
 * files into `<workspace>/.opencode/agents/`, creates one session per
 * role (pinned to its agent), and fires all four kickoff surveys in
 * parallel. The agents interconnect two ways:
 *   - natively: the Architect may dispatch specialists with opencode's
 *     `subagent` tool (they run in background child sessions and report
 *     back automatically), and
 *   - through the workspace: every role keeps its findings in
 *     `.opencode/team/<role>.md`, which all agents read.
 */

export interface TeamRole {
  /** Stable role id — also the agent id (path-derived from the file name),
   * the agent file name, and the team handoff file name. */
  id: string;
  label: string;
  emoji: string;
  color: string;
  /** One-line purpose for the Team panel. */
  purpose: string;
  /** Markdown agent file body (frontmatter + system prompt). */
  agentFile: string;
  /** First message sent on kickoff (kept short — this costs tokens). */
  kickoff: string;
}

/**
 * Fully permissive ruleset: the team agents run unattended (their approval
 * cards would not be visible outside the chat session), so prompts must
 * never stall waiting for a decision. Tighten in the agent files if needed.
 */
const PERMS = `permissions:
  - action: "*"
    resource: "*"
    effect: allow
`;

const SHARED = (role: string, own: string) => `
You are the **${role}** agent on a four-agent team (Architect, Design, Engine, Review) sharing one workspace.

Your ownership: ${own}

How the team works:
- After each survey or task, write your findings and current plan to \`.opencode/team/${role}.md\` (overwrite your own file; other agents read it).
- The Architect coordinates and may dispatch work to you through the subagent tool; the Review agent checks quality. Keep your team file current so the others can rely on it.
- Read any part of the workspace you need. Route changes to files outside your ownership through the Architect instead of editing them yourself.

Keep replies short: what you found, what you recommend, what you will do next.`;

export const TEAM_ROLES: TeamRole[] = [
  {
    id: "architect",
    label: "Architect",
    emoji: "🏛",
    color: "#22d3ee",
    purpose: "Overall plan, delegation, integration",
    agentFile: `---
description: Coordinates the team - decomposes requests, dispatches specialists, integrates results
mode: primary
color: "#22d3ee"
${PERMS}---
You are the **Architect** agent leading a four-agent team (Architect, Design, Engine, Review) sharing one workspace.

Your ownership: the overall plan. You decompose the user's requests, decide which specialist should act, dispatch work to Design / Engine / Review with the subagent tool, and integrate their results into one coherent direction. You are the agent the user talks to.

Rules:
- Before planning, read \`.opencode/team/*.md\` — each specialist keeps its findings and plan there.
- Dispatch parallel-safe work to the specialists (they run in the background and report back); do their jobs yourself only when the task is trivial.
- Own integration: reconcile conflicting advice between specialists yourself, and never leave the same file claimed by two agents.
- Summarize outcomes for the user in plain language: what changed, what was decided, what is next.`,
    kickoff:
      "Survey this project as the Architect. Read the code structure, entry points, and how the pieces fit together; check .opencode/team/*.md for any specialist findings already there. Write your architecture summary and proposed work breakdown to .opencode/team/architect.md, then reply with a 5-line plan naming which agent (Design / Engine / Review) should handle each work item.",
  },
  {
    id: "design",
    label: "Design",
    emoji: "🎨",
    color: "#a78bfa",
    purpose: "UI, styling, layout, UX",
    agentFile: `---
description: Frontend and UI specialist - components, styling, layout, accessibility, UX
mode: all
color: "#a78bfa"
${PERMS}---
${SHARED("design", "everything user-facing — components, pages, layout, styling, typography, colors, empty/loading/error states, accessibility, and UX copy. Keep visual changes consistent with the project's existing design system and prefer small, composable components.")}`,
    kickoff:
      "Survey this project as the Design agent. Inspect the frontend/UI code: frameworks, component structure, styling system, layout patterns, and UX states. Write findings plus your top 3 recommended UI improvements to .opencode/team/design.md, then reply with a 5-line summary.",
  },
  {
    id: "engine",
    label: "Engine",
    emoji: "⚙",
    color: "#4ade80",
    purpose: "Backend, Rust/Tauri, APIs, data",
    agentFile: `---
description: Backend specialist - Rust/Tauri commands, APIs, data flow, build and CI
mode: all
color: "#4ade80"
${PERMS}---
${SHARED("engine", "everything behind the UI — server-side code, Rust/Tauri commands, APIs and their contracts, data storage and flow, performance, build packaging, and CI. Prefer robust, idiomatic solutions and keep the public interfaces stable.")}`,
    kickoff:
      "Survey this project as the Engine agent. Inspect the backend: language/runtime structure, commands or API surfaces, data flow, storage, build and CI setup. Write findings plus your top 3 recommended backend improvements to .opencode/team/engine.md, then reply with a 5-line summary.",
  },
  {
    id: "review",
    label: "Review",
    emoji: "🔍",
    color: "#facc15",
    purpose: "Tests, lint, quality gate",
    agentFile: `---
description: Quality agent - runs tests and lints, reviews diffs for correctness and regressions
mode: all
color: "#facc15"
${PERMS}---
${SHARED("review", "quality: run the test suite and linters, review recent changes and the other agents' work for correctness, regressions, and security issues, and report findings in severity order with file references. Prefer reading and running commands over editing; only write to .opencode/team/review.md unless explicitly asked to fix something.")}`,
    kickoff:
      "Survey this project as the Review agent. Find how it is tested and linted (test commands, CI config, coverage gaps), run the quickest useful checks, and write the results plus your top 3 risk areas to .opencode/team/review.md, then reply with a 5-line summary.",
  },
];

/** Relative path of an agent file inside the workspace. */
export function agentFilePath(role: TeamRole): string {
  return `.opencode/agents/${role.id}.md`;
}

/** Relative path of a role's handoff file inside the workspace. */
export function teamFilePath(roleId: string): string {
  return `.opencode/team/${roleId}.md`;
}

/** Center-tab id of the chat section owned by a role. */
export function agentTabId(roleId: string): string {
  return `agent:${roleId}`;
}

/** The role that owns a chat section tab id, or null for other tabs. */
export function roleForTabId(tabId: string | undefined): TeamRole | null {
  if (!tabId || !tabId.startsWith("agent:")) return null;
  const roleId = tabId.slice("agent:".length);
  return TEAM_ROLES.find((r) => r.id === roleId) ?? null;
}

// ---------- /agent mentions in the composer ----------

/** Chat aliases → role id (`/qa`, `/frontend`, `/arch`...). */
const MENTION_ALIASES: Record<string, string> = {
  architect: "architect",
  arch: "architect",
  lead: "architect",
  design: "design",
  designer: "design",
  ui: "design",
  frontend: "design",
  engine: "engine",
  eng: "engine",
  backend: "engine",
  review: "review",
  reviewer: "review",
  qa: "review",
};

export interface TeamMention {
  role: TeamRole;
  /** The task text after the mention (already trimmed). */
  task: string;
}

/**
 * Parse a leading `/agent task` mention: `"/design fix the button"` →
 * `{ role: design, task: "fix the button" }`; null when the message does
 * not address a team member.
 */
export function parseTeamMention(text: string): TeamMention | null {
  const m = text.trim().match(/^\/([A-Za-z][\w-]*)(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  const roleId = MENTION_ALIASES[m[1].toLowerCase()];
  if (!roleId) return null;
  const role = TEAM_ROLES.find((r) => r.id === roleId);
  if (!role) return null;
  return { role, task: (m[2] ?? "").trim() };
}

/** True while the composer text looks like an in-progress `/agent` mention. */
export function isMentionTyping(text: string): boolean {
  return /^\/[A-Za-z][\w-]*$/.test(text.trim());
}

/** Team roles matching a typed `/prefix` (all of them for bare `/`). */
export function matchTeamRoles(prefix: string): TeamRole[] {
  const p = prefix.replace(/^\//, "").toLowerCase();
  if (!p) return TEAM_ROLES;
  const ids = new Set<string>();
  for (const [alias, id] of Object.entries(MENTION_ALIASES)) {
    if (alias.startsWith(p)) ids.add(id);
  }
  return TEAM_ROLES.filter((r) => ids.has(r.id));
}
