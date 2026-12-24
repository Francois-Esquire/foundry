import type { DashboardSnapshot } from "~/model/dashboard";
import { type CatalogSelection, scopedRuns } from "../dashboard-tree";
import { nextSchedule } from "../operating-model";
import { costCell, tokensLabel } from "../usage-format";
import { triageRuns } from "./attention";
import type { InventoryItem, InventoryKind } from "./inventory";
import type { Page } from "./navigation";
import {
  activityRows,
  agentRows,
  comparisonRows,
  costRows,
  definitionItemRows,
  horizonRows,
  insightRows,
  inventoryRows,
  projects,
  type RoomRow,
  runSpendRows,
  usageRows,
  workRows,
} from "./rows";
import { insightsSummary, liveResources } from "./summary";

type PageSurface =
  | { readonly kind: "room" }
  | { readonly kind: "view"; readonly view: "catalog" | "feed" | "providers" }
  | { readonly kind: "drawer"; readonly drawer: "logs" | "settings" }
  | { readonly kind: "breakdown" };

export interface PageTitleContext {
  readonly filter?: string;
  readonly workspace: string;
}

export interface PageProjectInput {
  readonly filter?: CatalogSelection;
  readonly global: boolean;
  readonly inventory: readonly InventoryItem[];
  readonly section?: number;
  readonly snapshot: DashboardSnapshot;
}

export interface PageProjection {
  readonly rows: readonly RoomRow[];
  readonly summary: string;
}

export interface PageSpec {
  readonly clearFiltersOnEnter?: boolean;
  readonly description: string;
  readonly inventory?: InventoryKind;
  readonly label: string;
  readonly listShortcut?: string;
  readonly parent?: Page;
  readonly primary?: true;
  readonly project?: (input: PageProjectInput) => PageProjection;
  readonly related?: Page;
  readonly ribbon?: boolean;
  readonly shortcut?: string;
  readonly surface: PageSurface;
  readonly title?: (context: PageTitleContext) => string;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export const PAGE_ORDER: readonly Page[] = [
  "dashboard",
  "work",
  "activity",
  "horizon",
  "library",
  "artifacts",
  "infrastructure",
  "agents",
  "usage",
  "costs",
  "run-spend",
  "mix",
  "insights",
  "compare",
  "accounts",
  "breakdown",
  "catalog",
  "feed",
  "logs",
  "settings",
];

export const PAGES: Readonly<Record<Page, PageSpec>> = {
  accounts: {
    description: "Provider limits, quotas, plans and model prices",
    label: "Provider accounts & limits",
    parent: "usage",
    surface: { kind: "view", view: "providers" },
  },
  activity: {
    description: "Posts, results, approvals and questions",
    label: "Activity",
    parent: "dashboard",
    project: ({ global, section, snapshot }) => ({
      rows: activityRows(snapshot, global, section),
      summary: "",
    }),
    shortcut: "f",
    surface: { kind: "room" },
  },
  agents: {
    description: "Registered agents, sessions and their usage",
    inventory: "agents",
    label: "Agent coverage",
    parent: "logs",
    project: ({ inventory, snapshot }) => ({
      rows: agentRows(snapshot, inventory),
      summary: liveResources(snapshot),
    }),
    related: "logs",
    surface: { kind: "room" },
    title: ({ workspace }) =>
      `Agent coverage   /   registration and usage · ${workspace}`,
  },
  artifacts: {
    description: "Files, reports and media that runs produced",
    inventory: "artifacts",
    label: "Artifacts",
    parent: "library",
    project: ({ inventory, snapshot }) => {
      const ready = inventory.filter(
        (item) => item.kind === "Artifact" && item.status === "ready"
      ).length;
      return {
        rows: inventoryRows(inventory),
        summary: `${ready} ready   ·   ${snapshot.workspace}`,
      };
    },
    related: "library",
    surface: { kind: "room" },
    title: ({ workspace }) => `Artifacts   /   ${workspace}`,
  },
  breakdown: {
    description: "Tokens and cost for every workflow and agent",
    label: "Run usage breakdown",
    listShortcut: "u",
    parent: "usage",
    surface: { kind: "breakdown" },
  },
  catalog: {
    description: "Triggers, workflow and step definitions",
    label: "Catalog & triggers",
    parent: "library",
    shortcut: "c",
    surface: { kind: "view", view: "catalog" },
  },
  compare: {
    description: "Consecutive runs of the same workflow side by side",
    label: "Compare runs",
    parent: "work",
    project: ({ snapshot }) => ({
      rows: comparisonRows(snapshot),
      summary:
        "Consecutive runs of the same workflow · Enter opens the later run",
    }),
    related: "insights",
    surface: { kind: "room" },
  },
  costs: {
    description: "Spend ranked by workflow",
    label: "Cost drivers",
    parent: "usage",
    project: ({ snapshot }) => ({
      rows: costRows(snapshot),
      summary: "Share of ranked USD spend · highest cost first",
    }),
    related: "run-spend",
    ribbon: true,
    surface: { kind: "room" },
    title: ({ workspace }) =>
      `Cost drivers   /   ranked USD spend · ${workspace}`,
  },
  dashboard: {
    description: "Overview, activity and what is in progress",
    label: "Dashboard",
    primary: true,
    project: ({ global, section, snapshot }) => ({
      rows: activityRows(snapshot, global, section),
      summary: "",
    }),
    shortcut: "d",
    surface: { kind: "room" },
  },
  feed: {
    description: "Read and answer posts from runs",
    label: "Feed reader",
    parent: "dashboard",
    surface: { kind: "view", view: "feed" },
  },
  horizon: {
    description: "Upcoming schedules and monitors",
    label: "Horizon",
    parent: "library",
    project: ({ snapshot }) => {
      const { triggers } = snapshot;
      const next = nextSchedule(triggers);
      return {
        rows: horizonRows(snapshot),
        summary: [
          `${triggers.filter((trigger) => trigger.kind === "monitor").length} monitors`,
          `${triggers.filter((trigger) => trigger.kind === "schedule").length} schedules`,
          next && `Next · ${next.name} ${next.next}`,
        ]
          .filter(Boolean)
          .join("   "),
      };
    },
    related: "work",
    surface: { kind: "room" },
  },
  infrastructure: {
    description: "Sandboxes, sessions, containers and host health",
    inventory: "infrastructure",
    label: "Infrastructure",
    parent: "logs",
    project: ({ inventory }) => {
      const sandboxes = inventory.filter(
        (item) => item.kind === "Sandbox"
      ).length;
      const sessions = inventory.filter(
        (item) => item.kind === "Session"
      ).length;
      return {
        rows: inventoryRows(inventory),
        summary: `${sandboxes} sandboxes   ${sessions} sessions`,
      };
    },
    related: "agents",
    surface: { kind: "room" },
    title: ({ workspace }) => `Infrastructure   /   ${workspace}`,
  },
  insights: {
    description: "Execution time and duration by workflow",
    label: "Insights",
    parent: "work",
    project: ({ snapshot }) => ({
      rows: insightRows(snapshot),
      summary: insightsSummary(snapshot),
    }),
    related: "compare",
    surface: { kind: "room" },
    title: ({ workspace }) =>
      `Insights   /   total execution time · ${workspace}`,
  },
  library: {
    description: "Workflows, steps, schedules and monitors",
    label: "Library",
    listShortcut: "m",
    primary: true,
    project: ({ snapshot }) => {
      const { definitions, triggers } = snapshot;
      return {
        rows: [...definitionItemRows(snapshot), ...horizonRows(snapshot)],
        summary: `${plural(definitions.filter((item) => item.kind === "workflow").length, "workflow")}   ${plural(definitions.filter((item) => item.kind === "step").length, "step")}   ${plural(triggers.length, "trigger")}`,
      };
    },
    related: "artifacts",
    surface: { kind: "room" },
  },
  logs: {
    description: "Logs, host health and investigation",
    label: "Diagnostics",
    primary: true,
    related: "infrastructure",
    shortcut: "l",
    surface: { drawer: "logs", kind: "drawer" },
  },
  mix: {
    description: "Run volume by workspace",
    label: "Project mix",
    parent: "usage",
    project: ({ snapshot }) => ({
      rows: projects(snapshot),
      summary: "Run volume by workspace",
    }),
    related: "accounts",
    ribbon: true,
    surface: { kind: "room" },
    title: () => "Project mix   /   runs in snapshot",
  },
  "run-spend": {
    description: "Spend per run",
    label: "Run spend",
    parent: "usage",
    project: ({ snapshot }) => ({
      rows: runSpendRows(snapshot),
      summary: "Share of priced USD spend · one segment per run",
    }),
    related: "mix",
    ribbon: true,
    surface: { kind: "room" },
    title: ({ workspace }) => `Run spend   /   per run · ${workspace}`,
  },
  settings: {
    description: "Theme, providers and the workspace rail",
    label: "Settings",
    shortcut: "s",
    surface: { drawer: "settings", kind: "drawer" },
  },
  usage: {
    description: "Spend, tokens, cost drivers and limits",
    label: "Usage",
    primary: true,
    project: ({ snapshot }) => {
      const { usage } = snapshot;
      return {
        rows: [
          ...usageRows(usage?.byWorkflow ?? [], "Workflow"),
          ...usageRows(usage?.byAgent ?? []),
        ],
        summary: usage
          ? `${costCell(usage.total) || "—"}   ·   ${tokensLabel(usage.total)}   ·   Bars show USD`
          : "No recorded usage",
      };
    },
    related: "costs",
    shortcut: "u",
    surface: { kind: "room" },
    title: ({ workspace }) =>
      `Usage   /   per-run token history · ${workspace}`,
  },
  work: {
    clearFiltersOnEnter: true,
    description: "Runs that need you, live work and history",
    label: "Runs",
    listShortcut: "3",
    primary: true,
    project: ({ filter, snapshot }) => {
      const runs = scopedRuns(snapshot, filter);
      const triage = triageRuns(snapshot.runs);
      const counts = triage.counts(runs);
      return {
        rows: workRows(runs, triage),
        summary: `${counts.needYou} need you   ${counts.failed} failed   ${counts.running} running   ${counts.queued} queued`,
      };
    },
    related: "horizon",
    surface: { kind: "room" },
    title: ({ filter }) => (filter ? `Runs   /   ${filter}` : "Runs"),
  },
};

export const PRIMARY_PAGES: readonly Page[] = PAGE_ORDER.filter(
  (page) => PAGES[page].primary
);

export function destinationOf(page: Page): Page | undefined {
  const spec = PAGES[page];
  return spec.primary ? page : spec.parent;
}

export function pageTitle(page: Page, context: PageTitleContext): string {
  const spec = PAGES[page];
  return spec.title ? spec.title(context) : spec.label;
}

export function pageForShortcut(letter: string): Page | undefined {
  return PAGE_ORDER.find((page) => PAGES[page].shortcut === letter);
}

export function pageForListShortcut(key: string): Page | undefined {
  return PAGE_ORDER.find((page) => PAGES[page].listShortcut === key);
}

export function projectPage(
  page: Page,
  input: PageProjectInput
): PageProjection {
  const { project } = PAGES[page];
  return project ? project(input) : { rows: [], summary: "" };
}

export function pageRows(
  page: Page,
  snapshot: DashboardSnapshot,
  global: boolean,
  inventory: readonly InventoryItem[],
  filter?: CatalogSelection,
  section?: number
): readonly RoomRow[] {
  return projectPage(page, { filter, global, inventory, section, snapshot })
    .rows;
}
