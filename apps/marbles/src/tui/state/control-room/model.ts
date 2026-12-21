import { commandMenuSize } from "~/components/blocks/control-room/shell";
import {
  type RoomLayoutMetrics,
  roomLayout,
} from "~/components/layouts/control-room";
import type { WorkspaceSummary } from "~/model/connection";
import type {
  DashboardMetricsView,
  DashboardSnapshot,
} from "~/model/dashboard";
import { dashboardMetrics } from "../dashboard-metrics";
import type { ResolvedSelection } from "../dashboard-model";
import { describeFilter } from "../dashboard-rows";
import type { DashboardState } from "../dashboard-state";
import type { InventoryState } from "./inventory";
import type { Navigation, Page, Search } from "./navigation";
import { PAGES, pageTitle, projectPage } from "./pages";
import {
  ACTIVITY_FILTER_LABELS,
  inProgress,
  projects,
  type RoomRow,
} from "./rows";
import { searchRows } from "./search";
import { liveResources } from "./summary";
import { pendingRequests, type WorkflowModel, workflowModel } from "./workflow";

interface ThreadState {
  readonly compact: boolean;
  readonly scrolling: boolean;
}

export interface RoomModel {
  readonly activity: boolean;
  readonly awaiting: readonly string[];
  readonly browsing: boolean;
  readonly detail?: RoomRow;
  readonly empty: string;
  readonly filters: readonly string[];
  readonly global: boolean;
  readonly hasRibbon: boolean;
  readonly home: boolean;
  readonly items: readonly RoomRow[];
  readonly layout: RoomLayoutMetrics;
  readonly map: boolean;
  readonly match?: RoomRow;
  readonly matches: readonly RoomRow[];
  readonly menu?: Search;
  readonly metrics?: DashboardMetricsView;
  readonly nav: Navigation;
  readonly newPosts: ReadonlySet<string>;
  readonly nextPage?: string;
  readonly nextPageId?: Page;
  readonly pageLimited: boolean;
  readonly projects: readonly RoomRow[];
  readonly refresh: boolean;
  readonly refreshError?: string;
  readonly resourcesLabel: string;
  readonly rows: readonly RoomRow[];
  readonly running: readonly RoomRow[];
  readonly scope: string;
  readonly searchLimited: boolean;
  readonly selected?: RoomRow;
  readonly side: boolean;
  readonly summary: string;
  readonly thread: ThreadState;
  readonly title: string;
  readonly unavailable: string;
  readonly workflow?: WorkflowModel;
}

export interface RoomModelInput {
  readonly bodyHeight: number;
  readonly bodyWidth: number;
  readonly global: boolean;
  readonly hasWizard?: boolean;
  readonly inventory: InventoryState;
  readonly menuHeight?: number;
  readonly newPosts: ReadonlySet<string>;
  readonly overflowingPost?: string;
  readonly resolved: ResolvedSelection;
  readonly snapshot: DashboardSnapshot;
  readonly state: DashboardState;
  readonly workspaces: readonly WorkspaceSummary[];
}

export function isBrowsingRoom(
  state: Pick<DashboardState, "breakdown" | "inspecting" | "view">
): boolean {
  return state.view === "overview" && !state.inspecting && !state.breakdown;
}

function current<T extends { readonly key: string }>(
  items: readonly T[],
  cursor?: string
): T | undefined {
  return items.find((item) => item.key === cursor) ?? items[0];
}

function activeWorkflow(
  state: DashboardState,
  resolved: ResolvedSelection
): WorkflowModel | undefined {
  if (
    state.view === "overview" &&
    state.inspecting &&
    resolved.kind === "run" &&
    !state.room.facts &&
    state.tab === "overview"
  ) {
    return workflowModel(resolved.run, state.room.track);
  }
  return undefined;
}

function resolveBrowsing(
  browsing: boolean,
  nav: Navigation,
  state: DashboardState,
  snapshot: DashboardSnapshot,
  global: boolean,
  inventory: InventoryState
) {
  if (!browsing) {
    return { rows: [] as readonly RoomRow[], summary: "" };
  }
  const projection = projectPage(nav.page, {
    filter: state.filter,
    global,
    inventory: inventory.items,
    section: nav.section,
    snapshot,
  });
  return {
    rows: projection.rows,
    summary: projection.rows.length > 0 ? projection.summary : "",
  };
}

function resolveSearch(menu: Search | undefined, input: RoomModelInput) {
  if (!menu) {
    return { match: undefined, matches: [] as readonly RoomRow[] };
  }
  const matches = searchRows(menu, {
    global: input.global,
    hasWizard: input.hasWizard ?? false,
    inventory: input.inventory.search,
    snapshot: input.snapshot,
    visibleRows:
      input.menuHeight === undefined
        ? undefined
        : commandMenuSize(
            input.menuHeight,
            Boolean(input.inventory.unavailable)
          ).resultsHeight,
    workspaces: input.workspaces,
  });
  return { match: current(matches, menu.cursor), matches };
}

function isThreadScrolling(
  selected: RoomRow | undefined,
  expanded: string | undefined,
  compact: boolean,
  overflowingPost?: string
): boolean {
  if (!selected?.post || selected.key !== expanded) {
    return false;
  }
  return compact || expanded === overflowingPost;
}

export function roomModel(input: RoomModelInput): RoomModel {
  const {
    bodyHeight,
    bodyWidth,
    global,
    inventory,
    newPosts,
    overflowingPost,
    resolved,
    snapshot,
    state,
  } = input;
  const nav = state.room;
  const { menu, page } = nav;
  const spec = PAGES[page];
  const browsing = isBrowsingRoom(state);
  const home = page === "dashboard";
  const activity = home || page === "activity";
  const side = home && Boolean(nav.side);
  const resources = spec.inventory !== undefined;

  const { rows, summary } = resolveBrowsing(
    browsing,
    nav,
    state,
    snapshot,
    global,
    inventory
  );
  const refreshError = resources ? inventory.error : undefined;
  const hasRibbon = Boolean(spec.ribbon && rows.some((row) => row.amount));

  const showingHome = home && browsing;
  const running = showingHome ? inProgress(snapshot) : [];
  const items = side ? running : rows;
  const selected = current(items, nav.cursor);
  const projectRows = global && showingHome ? projects(snapshot) : [];

  const layout = roomLayout(bodyWidth, bodyHeight, {
    hasRibbon,
    hasSummary: summary.length > 0,
    home,
    projectCount: projectRows.length,
    warning: Boolean(refreshError && rows.length > 0),
  });

  const scrolling = isThreadScrolling(
    selected,
    nav.expanded,
    layout.compact,
    overflowingPost
  );
  const { match, matches } = resolveSearch(menu, input);
  const workflow = activeWorkflow(state, resolved);
  const map = Boolean(
    workflow && resolved.kind === "run" && !resolved.path.length
  );
  const filter = describeFilter(snapshot, state.filter);
  const nextPageId = spec.related;

  return {
    activity,
    awaiting:
      resolved.kind === "run"
        ? pendingRequests(snapshot, resolved).map((item) => item.id)
        : [],
    browsing,
    detail: rows.find((item) => item.key === nav.detail),
    empty: resources ? inventory.message : "Nothing to show here yet.",
    filters: activity ? ACTIVITY_FILTER_LABELS : [],
    global,
    hasRibbon,
    home,
    items,
    layout,
    map,
    match,
    matches,
    menu,
    metrics: showingHome ? dashboardMetrics(snapshot) : undefined,
    nav,
    newPosts,
    nextPage: nextPageId ? PAGES[nextPageId].label : undefined,
    nextPageId,
    pageLimited: inventory.pageLimited,
    projects: projectRows,
    refresh: resources,
    refreshError,
    resourcesLabel: showingHome ? liveResources(snapshot) : "",
    rows,
    running,
    scope: global ? "Global" : snapshot.workspace,
    searchLimited: inventory.searchLimited,
    selected,
    side,
    summary,
    thread: { compact: layout.compact, scrolling },
    title: pageTitle(page, { filter, workspace: snapshot.workspace }),
    unavailable: inventory.unavailable,
    workflow,
  };
}
