import type { ProtoLibraryItem, WorkspaceScopeId } from "./types";

export const LIBRARY_ITEMS: readonly ProtoLibraryItem[] = [
  {
    description:
      "Reviews pull requests against repository ADRs, clean-code standards, and domain glossaries.",
    id: "lib-agent-reviewer",
    kind: "agent",
    launchable: true,
    model: "claude-opus-5-5",
    name: "Architecture Reviewer",
    originLabel: "~/.foundry/agents/architecture-reviewer.md",
    preview: [
      "Focus on package tier boundaries (ADR-0001), authorization control plane (ADR-0002), and domain naming.",
      "Report concrete file:line citations only; skip style nits handled by Ultracite.",
    ],
    recentRuns: [
      {
        cost: "$0.42",
        elapsed: "1m 18s",
        id: "r1",
        started: "12m ago",
        status: "complete",
      },
      {
        cost: "$0.31",
        elapsed: "54s",
        id: "r2",
        started: "3h ago",
        status: "complete",
      },
    ],
    scope: "global",
    skills: ["codebase-design", "clean-code", "domain-modeling"],
    workspaceName: "Global",
  },
  {
    description:
      "Audits CLI docs and README snippets against live command help and opens a PR.",
    id: "lib-wf-docs",
    kind: "workflow",
    launchable: true,
    model: "gemini-4-neon",
    name: "Docs Refresh",
    originLabel: ".foundry/marbles/docs-refresh.ts",
    preview: [
      "Steps: scan-cli-help → diff-docs → rewrite-sections → validate → publish-pr",
      "Runs in an ephemeral worktree with copy-on-write sandbox.",
    ],
    recentRuns: [
      {
        cost: "$0.19",
        elapsed: "2m 04s",
        id: "r3",
        started: "4m ago",
        status: "waiting",
      },
      {
        cost: "$0.24",
        elapsed: "1m 46s",
        id: "r4",
        started: "Yesterday",
        status: "complete",
      },
    ],
    scope: "workspace",
    workspaceId: "ws-foundry",
    workspaceName: "foundry",
  },
  {
    description:
      "Triages newly filed issues, reproduces failures in a sandbox, and posts a concise diagnosis.",
    id: "lib-agent-triage",
    kind: "agent",
    launchable: true,
    model: "gpt-6.1-sol",
    name: "Bug Triage",
    originLabel: ".foundry/agents/bug-triage.md",
    preview: [
      "Reproduce before proposing a fix. Attach minimal test case and root-cause hypothesis.",
    ],
    recentRuns: [
      {
        cost: "$0.14",
        elapsed: "41s",
        id: "r5",
        started: "25m ago",
        status: "running",
      },
    ],
    scope: "workspace",
    skills: ["diagnosing-bugs", "test-discipline"],
    workspaceId: "ws-foundry",
    workspaceName: "foundry",
  },
  {
    description: "Drafts release notes from merged PRs every Friday at 16:00.",
    id: "lib-trig-release",
    kind: "trigger",
    launchable: true,
    name: "Weekly Release Notes",
    originLabel: ".foundry/marbles/release.ts",
    preview: [
      "Schedule: Fri 16:00 local · Target: Release Notes workflow",
      "Next run in 2d 15h",
    ],
    recentRuns: [
      {
        cost: "$0.11",
        elapsed: "38s",
        id: "r6",
        started: "6m ago",
        status: "waiting",
      },
    ],
    schedule: "Fri 16:00 · next in 2d",
    scope: "workspace",
    status: "waiting",
    workspaceId: "ws-handbook",
    workspaceName: "handbook",
  },
  {
    description:
      "Watches TypeScript changes and runs fast incremental typecheck.",
    id: "lib-trig-typecheck",
    kind: "trigger",
    launchable: true,
    name: "Typecheck Guard",
    originLabel: ".foundry/marbles/monitors.ts",
    preview: [
      "Monitor: src/**/*.ts · Target: verify-types step",
      "Last failure 14m ago: 2 type errors in driver.ts",
    ],
    recentRuns: [
      { elapsed: "9s", id: "r7", started: "14m ago", status: "failed" },
    ],
    schedule: "on file change",
    scope: "workspace",
    status: "failed",
    workspaceId: "ws-spyglass",
    workspaceName: "spyglass",
  },
  {
    description:
      "OpenTUI components, Yoga layout, keyboard focus, and Textbook story patterns.",
    id: "lib-skill-opentui",
    kind: "skill",
    launchable: false,
    name: "opentui",
    originLabel: ".foundry/skills/opentui/SKILL.md",
    preview: [
      "Preloaded by default for workspace agents.",
      "Covers @opentui/react, scrollbox, focus handling, and Textbook stories.",
    ],
    recentRuns: [],
    scope: "workspace",
    workspaceId: "ws-foundry",
    workspaceName: "foundry",
  },
  {
    description:
      "Smallest clean change that fully solves the task without over-engineering.",
    id: "lib-skill-ponytail",
    kind: "skill",
    launchable: false,
    name: "ponytail",
    originLabel: "~/.foundry/skills/ponytail/SKILL.md",
    preview: [
      "Global skill preloaded across all workspaces unless opted out via skills.none().",
    ],
    recentRuns: [],
    scope: "global",
    workspaceName: "Global",
  },
];

export function matchesScope(
  workspaceId: string | undefined,
  scope: WorkspaceScopeId
): boolean {
  if (scope === "all") {
    return true;
  }
  return workspaceId === undefined || workspaceId === scope;
}
