import type { WorkspaceSummary } from "~/model/connection";
import type { DashboardSnapshot } from "~/model/dashboard";
import type { KeyPress } from "../dashboard-commands";
import { dashboardMetrics } from "../dashboard-metrics";
import type { ResolvedSelection } from "../dashboard-model";
import { describeFilter } from "../dashboard-rows";
import type { DashboardEvent, DashboardState } from "../dashboard-state";
import { feedKey } from "../feed-model";
import type { FeedState } from "../use-feed";
import type { useInventory } from "./inventory";
import { type Navigation, type Page, pages, type Search } from "./navigation";
import {
  filters,
  inProgress,
  pageRows,
  projects,
  type RoomRow,
  searchRows,
} from "./rows";
import { liveResources, pageSummary } from "./summary";
import { pendingRequests, workflowModel } from "./workflow";

interface RoomOptions {
  readonly bodyHeight: number;
  readonly choose: (id: string) => void;
  readonly feed: FeedState;
  readonly global: boolean;
  readonly inventory: ReturnType<typeof useInventory>;
  readonly newPosts: ReadonlySet<string>;
  readonly resolved: ResolvedSelection;
  readonly scope: (global: boolean) => void;
  readonly send: (event: DashboardEvent) => void;
  readonly snapshot: DashboardSnapshot;
  readonly state: DashboardState;
  readonly workspaces: readonly WorkspaceSummary[];
}

function current<T extends { key: string }>(
  items: readonly T[],
  cursor?: string
) {
  return items.find((item) => item.key === cursor) ?? items[0];
}
function move<T>(items: readonly T[], item: T | undefined, by: number) {
  return items[
    Math.max(
      0,
      Math.min(items.length - 1, (item ? items.indexOf(item) : 0) + by)
    )
  ];
}
function cycle(items: RoomRow[], selected: RoomRow | undefined, name: string) {
  if (!(selected && items.length)) {
    return;
  }
  return items[
    (items.indexOf(selected) + direction(name) + items.length) % items.length
  ]?.key;
}
function direction(name: string) {
  if (name === "up" || name === "left") {
    return -1;
  }
  if (name === "down" || name === "right") {
    return 1;
  }
  return 0;
}

function menuAction(
  key: KeyPress,
  menu: Search,
  items: RoomRow[],
  selected: RoomRow | undefined,
  update: (menu?: Search) => void,
  open: (row: RoomRow) => void
) {
  const { name } = key;
  if (name === "escape") {
    return () => update(menu.peek ? { ...menu, peek: false } : undefined);
  }
  const preview =
    name === "tab" || (name === "space" && (menu.peek || menu.selecting));
  if (preview && selected && selected.target.kind !== "page") {
    return () => update({ ...menu, peek: !menu.peek });
  }
  if (name === "up" || name === "down") {
    return () =>
      update({
        ...menu,
        cursor: cycle(items, selected, name),
        selecting: true,
      });
  }
  if (name === "return" || name === "enter") {
    return () => {
      if (selected) {
        open(selected);
      }
    };
  }
}

function titleFor(page: Page, filter: string | undefined, workspace: string) {
  if (page === "work" && filter) {
    return `Work   /   ${filter}`;
  }
  if (page === "agents") {
    return `Agent coverage   /   registration and usage · ${workspace}`;
  }
  if (page === "costs") {
    return `Cost drivers   /   ranked USD spend · ${workspace}`;
  }
  if (page === "tasks") {
    return `Task spend   /   per run · ${workspace}`;
  }
  if (page === "insights") {
    return `Insights   /   total execution time · ${workspace}`;
  }
  if (page === "mix") {
    return "Project mix   /   runs in snapshot";
  }
  if (page === "usage" || page === "artifacts" || page === "infrastructure") {
    return `${pages[page]}   /   ${workspace}`;
  }
  return pages[page];
}
const inventoryPages = new Set<Page>(["agents", "artifacts", "infrastructure"]);
const external = new Set<Page>([
  "logs",
  "settings",
  "accounts",
  "feed",
  "catalog",
  "breakdown",
]);
const shortcuts: Partial<Record<string, Page>> = {
  c: "catalog",
  d: "dashboard",
  f: "activity",

  u: "usage",
};
function writing(state: DashboardState, feed: FeedState) {
  return (
    state.help ||
    state.prompt ||
    state.searching ||
    state.picker !== undefined ||
    (state.view === "feed" && feed.answer.typing)
  );
}
const pairs: Partial<Record<Page, Page>> = {
  agents: "infrastructure",
  compare: "insights",
  costs: "tasks",
  horizon: "work",
  infrastructure: "agents",
  insights: "compare",
  mix: "usage",
  tasks: "mix",
  usage: "costs",
  work: "horizon",
};

function activeWorkflow(
  state: DashboardState,
  resolved: ResolvedSelection,
  nav: Navigation
): ReturnType<typeof workflowModel> | undefined {
  if (
    state.view === "overview" &&
    state.inspecting &&
    resolved.kind === "run" &&
    !nav.facts &&
    state.tab === "overview"
  ) {
    return workflowModel(resolved.run, nav.track);
  }
  return undefined;
}
const listPages: Partial<Record<string, Page>> = {
  "3": "work",
  m: "library",
  u: "breakdown",
};

function roomSpacing(height: number, home: boolean, projectCount: number) {
  const spaced = height >= 15;
  const globalBand = home && projectCount > 1 && height >= 21;
  const deliveryRows = home ? 2 : 0;
  const gaps = spaced ? 1 + Number(home) + Number(globalBand) : 0;
  const listHeight = height - deliveryRows - gaps - (globalBand ? 2 : 0);
  return { globalBand, listHeight, spaced };
}

function activityLayout(
  listHeight: number,
  selected: RoomRow | undefined,
  expanded?: string
) {
  const post = selected?.key === expanded ? selected?.post : undefined;
  const headerRows = listHeight >= 10 ? 3 : 2;
  const available = listHeight - headerRows;
  const expandedRows = post
    ? 2 + post.body.split("\n").length + post.lines.length
    : 0;
  const compact = available < Math.max(5, expandedRows);
  return { compact, scrolling: compact && Boolean(post) };
}

export function roomController(nav: Navigation, options: RoomOptions) {
  const {
    state,
    global,
    snapshot,
    workspaces,
    inventory,
    send,
    resolved,
    feed,
  } = options;
  const { menu, page } = nav;
  const browsing =
    state.view === "overview" && !state.inspecting && !state.breakdown;
  const home = page === "dashboard";
  const activity = home || page === "activity";
  const side = home && Boolean(nav.side);
  const resources = inventoryPages.has(page);
  const rows = browsing
    ? pageRows(
        page,
        snapshot,
        global,
        inventory.items,
        state.filter,
        nav.section
      )
    : [];
  const showingHome = home && browsing;
  const running = showingHome ? inProgress(snapshot) : [];
  const items = side ? running : rows;
  const selected = current(items, nav.cursor);
  const projectRows = global && showingHome ? projects(snapshot) : [];
  const spacing = roomSpacing(options.bodyHeight, home, projectRows.length);
  const thread = activityLayout(spacing.listHeight, selected, nav.expanded);
  const matches = menu
    ? searchRows(menu, snapshot, global, workspaces, inventory.search)
    : [];
  const match = current(matches, menu?.cursor);
  const workflow = activeWorkflow(state, resolved, nav);
  const map = workflow && resolved.kind === "run" && !resolved.path.length;
  const navigate = (navigation: Navigation) =>
    send({ navigation, type: "room" });
  const update = (patch: Partial<Navigation>) => navigate({ ...nav, ...patch });
  const changeMenu = (next?: Search) => update({ menu: next });
  const openMenu = () => changeMenu({ query: "" });
  const openScopes = () =>
    changeMenu({
      cursor: global ? "global" : snapshot.workspaceId,
      query: "",
      scopes: true,
    });
  function go(destination: Page, returnMenu?: Search) {
    if (destination === "logs" || destination === "settings") {
      update({ drawerMenu: returnMenu, menu: undefined });
      send({ type: "view", view: destination });
      return;
    }
    send({ type: "view", view: "overview" });
    navigate({ page: destination, returnMenu });
    if (destination === "catalog" || destination === "feed") {
      send({ type: "view", view: destination });
    }
    if (destination === "accounts") {
      send({ type: "view", view: "providers" });
    }
    if (destination === "breakdown") {
      send({ open: true, type: "breakdown" });
    }
    if (destination === "work") {
      send({ type: "clear-filters" });
    }
  }
  function scope(id: string) {
    changeMenu();
    options.scope(!id);
    if (id) {
      options.choose(id);
    }
  }
  function openPost(key: string, next: Navigation) {
    const entry = snapshot.feed.find((post) => feedKey(post) === key);
    if (!entry) {
      return;
    }
    navigate(next);
    send({ type: "view", view: "feed" });
    feed.open(entry.id, key);
  }
  function open(item: RoomRow) {
    const { target } = item;
    const returnMenu =
      menu && !menu.scopes ? { ...menu, peek: false } : undefined;
    if (target.kind === "page") {
      go(target.page, returnMenu);
      return;
    }
    if (target.kind === "scope") {
      scope(target.id);
      return;
    }
    const next = {
      ...nav,
      cursor: menu ? nav.cursor : item.key,
      menu: undefined,
      returnMenu: returnMenu ?? nav.returnMenu,
    };
    if (target.kind === "detail") {
      if (menu && target.page) {
        send({ type: "view", view: "overview" });
        navigate({
          cursor: item.key,
          detail: item.key,
          page: target.page,
          returnMenu,
        });
        return;
      }
      navigate({ ...next, detail: item.key });
      return;
    }
    if (target.kind === "post") {
      openPost(target.key, next);
      return;
    }
    navigate({ ...next, track: undefined });
    send({ selection: target.selection, type: "inspect" });
  }

  function closeDetail() {
    const selection = state.selected;
    if (
      selection?.kind === "run" &&
      (selection.stepId || selection.activityId)
    ) {
      send({
        selection: {
          id: selection.id,
          kind: "run",
          workspace: selection.workspace,
        },
        type: "inspect",
      });
      return true;
    }
    send({ type: "back" });
    if (page !== "catalog") {
      send({ type: "view", view: "overview" });
    }
    return false;
  }
  function finishBack() {
    if (nav.returnMenu) {
      const previous = external.has(page)
        ? { page: "dashboard" as const }
        : nav;
      navigate({
        ...previous,
        detail: undefined,
        menu: nav.returnMenu,
        returnMenu: undefined,
      });
    } else if (external.has(page) && !state.inspecting) {
      go("dashboard");
    }
  }
  function closeDrawer() {
    send({ type: "close-utility" });
    if (nav.drawerMenu) {
      update({ drawerMenu: undefined, menu: nav.drawerMenu });
    }
  }
  function back() {
    if (state.view === "feed" && nav.feedOrigin) {
      send({ selection: nav.feedOrigin, type: "inspect" });
      update({ feedOrigin: undefined });
      return;
    }
    if (state.inspecting && state.view !== "feed") {
      if (closeDetail()) {
        return;
      }
    } else if (state.view !== "overview" || state.breakdown) {
      send({ type: "view", view: "overview" });
    } else if (nav.detail) {
      update({ detail: undefined });
      return;
    } else if (!nav.returnMenu) {
      go("dashboard");
    }
    finishBack();
  }

  function trackAction(key: KeyPress) {
    if (!workflow) {
      return;
    }
    const { name } = key;
    const by = direction(name);
    if (map && (name === "return" || name === "enter")) {
      return () => {
        if (workflow.selected) {
          send({ selection: workflow.selected.selection, type: "inspect" });
        }
      };
    }
    if (!(by && (map || name === "left" || name === "right"))) {
      return;
    }
    const next = move(
      map ? workflow.rows : workflow.steps,
      workflow.selected,
      by
    );
    return () => {
      if (!next) {
        return;
      }
      if (map) {
        update({ track: next.key });
      } else {
        send({ selection: next.selection, type: "inspect" });
      }
    };
  }
  const nextPage = pairs[page];
  function changeSection() {
    if (home) {
      update({ cursor: undefined, expanded: undefined, side: !side });
    } else if (nextPage) {
      go(nextPage, nav.returnMenu);
    }
  }
  function openSelected() {
    if (selected) {
      open(selected);
    }
  }
  function listAction(key: KeyPress) {
    const { name } = key;
    if (name === "tab") {
      return changeSection;
    }
    if (name === "space" && selected?.post) {
      return () =>
        update({
          cursor: selected.key,
          expanded: nav.expanded === selected.key ? undefined : selected.key,
        });
    }
    const destination = listPages[name];
    if (destination) {
      return () => go(destination);
    }
    if (name === "r" && selected?.linkedRun) {
      const selection = selected.linkedRun;
      return () => send({ selection, type: "inspect" });
    }
    if (name === "r" && resources) {
      return inventory.refresh;
    }
    if (name === "x" && state.filter) {
      return () => send({ type: "clear-filters" });
    }
    if (name === "return" || name === "enter") {
      return openSelected;
    }
    return moveList(name);
  }
  function moveList(name: string) {
    if (name === "up" || name === "down") {
      if (thread.scrolling) {
        return;
      }
      return () =>
        update({
          cursor: cycle(items, selected, name),
          detail: undefined,
          expanded: undefined,
        });
    }
    if (activity && (name === "left" || name === "right")) {
      return () =>
        update({
          cursor: undefined,
          expanded: undefined,
          section:
            ((nav.section ?? 0) + direction(name) + filters.length) %
            filters.length,
          side: false,
        });
    }
  }
  function escapeAction() {
    if (state.drawer) {
      return closeDrawer;
    }
    if (browsing && nav.expanded) {
      return () => update({ expanded: undefined });
    }
    if (nav.facts && state.inspecting && state.view === "overview") {
      return () => update({ facts: undefined });
    }
    if (state.view === "feed" && page === "feed" && feed.focus === "reader") {
      return;
    }
    return back;
  }
  function command(key: KeyPress) {
    const { name } = key;
    if (menu) {
      return menuAction(key, menu, matches, match, changeMenu, open);
    }
    if (writing(state, feed)) {
      return;
    }
    if (key.ctrl || key.meta || key.super) {
      return name === "k" ? openMenu : undefined;
    }
    if (name === "escape") {
      return escapeAction();
    }
    if (state.drawer) {
      return;
    }
    return pageCommand(key);
  }
  function pageCommand(key: KeyPress) {
    const { name } = key;
    if (name === "w" && !key.shift && workspaces.length) {
      return openScopes;
    }
    const shortcut = key.shift && shortcuts[name];
    if (shortcut) {
      return () => go(shortcut);
    }
    if (!browsing) {
      return inspectorAction(key);
    }
    if (nav.detail && rows.some((item) => item.key === nav.detail)) {
      return;
    }
    if (name === "/") {
      return openMenu;
    }
    return listAction(key);
  }
  function inspectorAction(key: KeyPress) {
    const { name } = key;
    if (state.view === "catalog" && !state.inspecting) {
      if (name === "tab") {
        return () =>
          send({
            pane: state.focus === "trigger" ? "definition" : "trigger",
            type: "focus",
          });
      }
      if (name === "3") {
        return () => go("work");
      }
    }
    if (
      name === "o" &&
      state.view === "overview" &&
      state.inspecting &&
      resolved.kind === "run" &&
      state.tab === "overview"
    ) {
      return () => update({ facts: !nav.facts });
    }
    return trackAction(key);
  }
  const filter = describeFilter(snapshot, state.filter);
  const metrics = showingHome ? dashboardMetrics(snapshot) : undefined;
  function summary() {
    if (!(browsing && rows.length)) {
      return "";
    }
    return pageSummary(page, snapshot, rows, state.filter);
  }
  return {
    activity,
    awaiting:
      resolved.kind === "run"
        ? pendingRequests(snapshot, resolved).map((item) => item.id)
        : [],
    browsing,
    changeQuery: (query: string) => changeMenu({ query, scopes: menu?.scopes }),
    command,
    detail: rows.find((item) => item.key === nav.detail),
    empty: resources ? inventory.message : "Nothing to show here yet.",
    filters: activity ? filters : [],
    global,
    go: (target: Page) => go(target),
    home,
    homePage: () => go("dashboard"),
    limited: inventory.limited,
    map,
    match,
    matches,
    menu,
    metrics,
    nav,
    newPosts: options.newPosts,
    nextPage: nextPage && pages[nextPage],
    onFilter: (section: number) =>
      update({ cursor: undefined, expanded: undefined, section, side: false }),
    open,
    openAgents: () => go("agents"),
    openMenu,
    openScopes,
    openUsage: () => go("usage"),
    projects: projectRows,
    refresh: resources,
    refreshError: resources ? inventory.error : undefined,
    resourcesLabel: showingHome ? liveResources(snapshot) : "",
    rows,
    running,
    scope: global ? "Global" : snapshot.workspace,
    selected,
    settings: () => send({ type: "view", view: "settings" }),
    side,
    spacing,
    summary: summary(),
    thread,
    title: titleFor(page, filter, snapshot.workspace),
    unavailable: inventory.unavailable,
    workflow,
  };
}
export type RoomController = ReturnType<typeof roomController>;
