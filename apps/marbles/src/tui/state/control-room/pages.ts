import type { WorkspaceSummary } from "~/model/connection";
import type { DashboardSnapshot } from "~/model/dashboard";
import { flattenSteps, runSelection } from "../dashboard-model";
import { workspaceRows } from "../dashboard-rows";
import { type CatalogSelection, scopedRuns } from "../dashboard-tree";
import { nextSchedule, operatingStats } from "../operating-model";
import { costCell, tokensLabel } from "../usage-format";
import type { InventoryItem, InventoryKind } from "./inventory";
import type { Page, Search } from "./navigation";
import {
  activityRows,
  agentRows,
  buildRow,
  comparisonRows,
  costRows,
  definitionItemRows,
  horizonRows,
  insightRows,
  inspectRow,
  inventoryRows,
  postRows,
  projects,
  type RoomRow,
  runRow,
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
  readonly inventory?: InventoryKind;
  readonly label: string;
  readonly listShortcut?: string;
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
    label: "Provider accounts & limits",
    surface: { kind: "view", view: "providers" },
  },
  activity: {
    label: "Activity",
    project: ({ global, section, snapshot }) => ({
      rows: activityRows(snapshot, global, section),
      summary: "",
    }),
    shortcut: "f",
    surface: { kind: "room" },
  },
  agents: {
    inventory: "agents",
    label: "Agent coverage",
    project: ({ inventory, snapshot }) => ({
      rows: agentRows(snapshot, inventory),
      summary: liveResources(snapshot),
    }),
    related: "infrastructure",
    surface: { kind: "room" },
    title: ({ workspace }) =>
      `Agent coverage   /   registration and usage · ${workspace}`,
  },
  artifacts: {
    inventory: "artifacts",
    label: "Artifacts",
    project: ({ inventory, snapshot }) => {
      const ready = inventory.filter(
        (item) => item.kind === "Artifact" && item.status === "ready"
      ).length;
      return {
        rows: inventoryRows(inventory),
        summary: `${ready} ready   ·   ${snapshot.workspace}`,
      };
    },
    surface: { kind: "room" },
    title: ({ workspace }) => `Artifacts   /   ${workspace}`,
  },
  breakdown: {
    label: "Run usage breakdown",
    listShortcut: "u",
    surface: { kind: "breakdown" },
  },
  catalog: {
    label: "Catalog & triggers",
    shortcut: "c",
    surface: { kind: "view", view: "catalog" },
  },
  compare: {
    label: "Compare runs",
    project: ({ snapshot }) => ({
      rows: comparisonRows(snapshot),
      summary:
        "Consecutive runs of the same workflow · Enter opens the later run",
    }),
    related: "insights",
    surface: { kind: "room" },
  },
  costs: {
    label: "Cost drivers",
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
    label: "Dashboard",
    project: ({ global, section, snapshot }) => ({
      rows: activityRows(snapshot, global, section),
      summary: "",
    }),
    shortcut: "d",
    surface: { kind: "room" },
  },
  feed: {
    label: "Feed reader",
    surface: { kind: "view", view: "feed" },
  },
  horizon: {
    label: "Horizon",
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
    inventory: "infrastructure",
    label: "Infrastructure",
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
    label: "Insights",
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
    label: "Library",
    listShortcut: "m",
    project: ({ snapshot }) => {
      const { definitions, triggers } = snapshot;
      return {
        rows: [...definitionItemRows(snapshot), ...horizonRows(snapshot)],
        summary: `${plural(definitions.filter((item) => item.kind === "workflow").length, "workflow")}   ${plural(definitions.filter((item) => item.kind === "step").length, "step")}   ${plural(triggers.length, "trigger")}`,
      };
    },
    surface: { kind: "room" },
  },
  logs: {
    label: "Diagnostics",
    shortcut: "l",
    surface: { drawer: "logs", kind: "drawer" },
  },
  mix: {
    label: "Project mix",
    project: ({ snapshot }) => ({
      rows: projects(snapshot),
      summary: "Run volume by workspace",
    }),
    related: "usage",
    ribbon: true,
    surface: { kind: "room" },
    title: () => "Project mix   /   runs in snapshot",
  },
  "run-spend": {
    label: "Run spend",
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
    label: "Settings",
    shortcut: "s",
    surface: { drawer: "settings", kind: "drawer" },
  },
  usage: {
    label: "Run Usage",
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
      `Run Usage   /   per-run token history · ${workspace}`,
  },
  work: {
    clearFiltersOnEnter: true,
    label: "Work",
    listShortcut: "3",
    project: ({ filter, snapshot }) => {
      const { counts } = operatingStats(scopedRuns(snapshot, filter));
      return {
        rows: workRows(snapshot, filter),
        summary: `${counts.running} running   ${counts.waiting} waiting   ${counts.queued} queued   ${counts.failed} failed`,
      };
    },
    related: "horizon",
    surface: { kind: "room" },
    title: ({ filter }) => (filter ? `Work   /   ${filter}` : "Work"),
  },
};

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

const SPACE = /\s+/;

export function searchRows(
  search: Search,
  snapshot: DashboardSnapshot,
  global: boolean,
  workspaces: readonly WorkspaceSummary[],
  inventory: readonly InventoryItem[]
): RoomRow[] {
  const terms = search.query.toLowerCase().trim().split(SPACE);
  const matches = (item: RoomRow) => {
    const text = [
      item.title,
      item.meta,
      item.note,
      item.key,
      item.post?.body,
      item.post?.lines.join(" "),
    ]
      .join(" ")
      .toLowerCase();
    return terms.every((term) => text.includes(term));
  };
  if (search.scopes) {
    return [
      ...workspaceRows(workspaces)
        .toSorted(
          (a, b) =>
            Number(b.id === snapshot.workspaceId) -
            Number(a.id === snapshot.workspaceId)
        )
        .map((item) =>
          buildRow({
            key: item.id,
            meta: item.state,
            note: item.root,
            target: { id: item.id, kind: "scope" },
            title: item.label,
          })
        ),
      buildRow({
        key: "global",
        meta: "Runs & triggers",
        note: "View work across workspaces",
        target: { id: "", kind: "scope" },
        title: "Global",
      }),
    ].filter(matches);
  }
  const routes = PAGE_ORDER.map((page) =>
    buildRow({
      color: "accent",
      key: page,
      mark: "›",
      meta: "Page",
      note: "",
      target: { kind: "page", page },
      title: PAGES[page].label,
    })
  );
  if (!search.query) {
    return routes;
  }
  return [
    ...routes,
    ...snapshot.runs.flatMap((run) => [
      runRow(run),
      ...flattenSteps(run.steps).map(({ step }) =>
        inspectRow({
          meta: `Step · ${step.status}`,
          note: [run.workspace?.name, run.name, run.id, step.id]
            .filter(Boolean)
            .join(" · "),
          selection: runSelection(run, { stepId: step.id }),
          title: step.name,
        })
      ),
    ]),
    ...definitionItemRows(snapshot),
    ...horizonRows(snapshot),
    ...postRows(snapshot, global),
    ...inventoryRows(inventory),
  ].filter(matches);
}
