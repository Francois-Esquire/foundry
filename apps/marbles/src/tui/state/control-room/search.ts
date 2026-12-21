import type { WorkspaceSummary } from "~/model/connection";
import type { DashboardSnapshot } from "~/model/dashboard";
import { flattenSteps, runSelection, selectionKey } from "../dashboard-model";
import { workspaceRows } from "../dashboard-rows";
import { type RunTriage, triageRuns } from "./attention";
import type { InventoryItem } from "./inventory";
import type { MenuAction, Page, Search } from "./navigation";
import { PAGE_ORDER, PAGES, PRIMARY_PAGES } from "./pages";
import {
  buildRow,
  definitionItemRows,
  horizonRows,
  inspectRow,
  inventoryRows,
  postRows,
  type RoomRow,
  runRow,
} from "./rows";

export interface MenuSources {
  readonly global: boolean;
  readonly hasWizard: boolean;
  readonly inventory: readonly InventoryItem[];
  readonly snapshot: DashboardSnapshot;
  readonly visibleRows?: number;
  readonly workspaces: readonly WorkspaceSummary[];
}

const NEEDS_YOU_LIMIT = 4;
const ACTIVE_LIMIT = 3;
const SPACES = /\s+/g;

const ACTIONS: Readonly<
  Record<MenuAction, { readonly note: string; readonly title: string }>
> = {
  wizard: {
    note: "Get help building, fixing or understanding a workflow",
    title: "Ask the Wizard",
  },
  workspaces: {
    note: "Switch workspace or view every workspace",
    title: "Workspaces",
  },
};

function pageRow(page: Page): RoomRow {
  const spec = PAGES[page];
  return buildRow({
    color: "accent",
    key: page,
    mark: "›",
    meta: "Page",
    note: spec.description,
    target: { kind: "page", page },
    title: spec.label,
  });
}

function offered(sources: MenuSources, action: MenuAction): boolean {
  return action === "wizard"
    ? sources.hasWizard
    : sources.workspaces.length > 0;
}

function actionRows(
  sources: MenuSources,
  action: MenuAction
): readonly RoomRow[] {
  if (!offered(sources, action)) {
    return [];
  }
  const { note, title } = ACTIONS[action];
  return [
    buildRow({
      color: "secondary",
      key: `action:${action}`,
      mark: "›",
      meta: "Action",
      note,
      target: { action, kind: "action" },
      title,
    }),
  ];
}

function runSlots(visibleRows: number | undefined): number {
  return visibleRows === undefined
    ? Number.POSITIVE_INFINITY
    : Math.max(0, visibleRows - PRIMARY_PAGES.length);
}

function launchpadRows(sources: MenuSources, triage: RunTriage): RoomRow[] {
  const runs = sources.snapshot.runs.toSorted(triage.byUrgency);
  const slots = runSlots(sources.visibleRows);
  const urgent = runs
    .filter(triage.needsOperator)
    .slice(0, Math.min(NEEDS_YOU_LIMIT, slots));
  const active = runs
    .filter(triage.isActive)
    .slice(0, Math.min(ACTIVE_LIMIT, slots - urgent.length));
  return [
    ...[...urgent, ...active].map(runRow),
    ...PRIMARY_PAGES.map(pageRow),
    ...actionRows(sources, "workspaces"),
    pageRow("settings"),
    ...actionRows(sources, "wizard"),
  ];
}

function scopeRows(sources: MenuSources): RoomRow[] {
  const { snapshot, workspaces } = sources;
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
  ];
}

function candidateRows(sources: MenuSources, triage: RunTriage): RoomRow[] {
  const { global, inventory, snapshot } = sources;
  return [
    ...PAGE_ORDER.map(pageRow),
    ...actionRows(sources, "workspaces"),
    ...actionRows(sources, "wizard"),
    ...snapshot.runs.toSorted(triage.byUrgency).flatMap((run) => [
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
  ];
}

function searchableText(item: RoomRow): string {
  return [
    item.title,
    item.meta,
    item.note,
    item.key,
    item.post?.body,
    item.post?.lines.join(" "),
  ]
    .join(" ")
    .toLowerCase();
}

function nameRank(item: RoomRow, query: string): number {
  const names = [
    item.title,
    item.target.kind === "page" ? item.target.page : "",
  ].map((name) => name.toLowerCase().replace(SPACES, " "));
  if (names.includes(query)) {
    return 0;
  }
  if (names.some((name) => name.startsWith(query))) {
    return 1;
  }
  if (names.some((name) => name.includes(query))) {
    return 2;
  }
  const joined = names.join(" ");
  return query.split(" ").every((term) => joined.includes(term)) ? 3 : 4;
}

function intentRank(item: RoomRow, urgent: ReadonlySet<string>): number {
  if (item.target.kind === "page") {
    return PRIMARY_PAGES.includes(item.target.page) ? 0 : 2;
  }
  if (urgent.has(item.key)) {
    return 1;
  }
  return item.target.kind === "action" ? 2 : 3;
}

function ranked(
  rows: readonly RoomRow[],
  sources: MenuSources,
  triage: RunTriage,
  query: string
) {
  const urgent = new Set(
    sources.snapshot.runs
      .filter(triage.needsOperator)
      .map((run) => selectionKey(runSelection(run)))
  );
  return rows
    .map((row) => ({
      intent: intentRank(row, urgent),
      name: nameRank(row, query),
      row,
    }))
    .toSorted((a, b) => a.name - b.name || a.intent - b.intent)
    .map(({ row }) => row);
}

export function searchRows(search: Search, sources: MenuSources): RoomRow[] {
  const query = search.query.toLowerCase().trim().replace(SPACES, " ");
  const terms = query ? query.split(" ") : [];
  const matches = (item: RoomRow) => {
    const text = searchableText(item);
    return terms.every((term) => text.includes(term));
  };
  if (search.scopes) {
    return scopeRows(sources).filter(matches);
  }
  const triage = triageRuns(sources.snapshot.runs);
  if (!query) {
    return launchpadRows(sources, triage);
  }
  return ranked(
    candidateRows(sources, triage).filter(matches),
    sources,
    triage,
    query
  );
}
