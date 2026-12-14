import type {
  DashboardSnapshot,
  RunSnapshot,
  StepSnapshot,
} from "~/model/dashboard";
import type {
  InventoryItem,
  InventoryLoader,
  InventoryPage,
} from "~/tui/state/control-room/inventory";
import { dashboardSnapshot } from "./snapshot";

const start = Date.parse("2026-09-22T14:31:44Z");
const offsets: Record<string, number> = {
  find: 0,
  read: 2,
  update: 2,
  write: 6,
};
function timed(step: StepSnapshot): StepSnapshot {
  const startedAt = start + (offsets[step.id] ?? 0) * 1000;
  const endedAt =
    step.status === "complete"
      ? startedAt + Number.parseInt(step.elapsed ?? "0", 10) * 1000
      : undefined;
  return {
    ...step,
    children: step.children.map(timed),
    timing: { endedAt, startedAt },
  };
}
const previous: RunSnapshot = {
  definitionId: "docs",
  elapsed: "30s",
  id: "run-101",
  name: "update-documentation",
  started: "14:26:00",
  status: "complete",
  steps: [],
  timing: {
    createdAt: start - 345_000,
    endedAt: start - 314_000,
    startedAt: start - 344_000,
  },
};
export const controlSnapshot: DashboardSnapshot = {
  ...dashboardSnapshot,
  feed: dashboardSnapshot.feed.map((post) =>
    post.input ? { ...post, input: { ...post.input, mode: "approval" } } : post
  ),
  runs: [
    ...dashboardSnapshot.runs.map((run) =>
      run.id === "run-104"
        ? {
            ...run,
            steps: run.steps.map(timed),
            timing: {
              createdAt: start - 1000,
              sampledAt: start + 24_000,
              startedAt: start,
            },
          }
        : run
    ),
    previous,
    {
      ...previous,
      elapsed: "42s",
      id: "run-099",
      started: "14:16:00",
      timing: {
        createdAt: start - 945_000,
        endedAt: start - 902_000,
        startedAt: start - 944_000,
      },
    },
    {
      ...previous,
      definitionId: "translate",
      id: "handbook-06",
      name: "translate-pages",
      workspace: { id: "ws-handbook", name: "handbook" },
    },
  ],
};
export const resources: readonly InventoryItem[] = [
  {
    description: "Maintains the CLI reference",
    id: "writer",
    kind: "Agent",
    status: "registered",
    title: "Documentation writer",
    workspace: "foundry",
  },
  {
    description: "Generated CLI reference",
    id: "guide",
    kind: "Artifact",
    status: "ready",
    title: "cli.md",
    workspace: "foundry",
  },
  {
    description: "Isolated documentation build",
    id: "preview",
    kind: "Sandbox",
    status: "running",
    title: "Docs preview",
    workspace: "foundry",
  },
  {
    description: "Documentation writer",
    id: "session-write",
    kind: "Session",
    status: "active",
    title: "Write changes",
    workspace: "foundry",
  },
];

export const controlInventory: InventoryLoader = (
  kind
): Promise<InventoryPage> =>
  Promise.resolve({
    items: resources.filter((item) => {
      if (item.kind === "Agent") {
        return kind === "agents";
      }
      if (item.kind === "Artifact") {
        return kind === "artifacts";
      }
      return kind === "infrastructure";
    }),
    limited: false,
  });
