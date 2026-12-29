import {
  type DashboardSelection,
  type DashboardSnapshot,
  selectionKey,
} from "../dashboard-model";
import type { BrowserPane, DashboardState } from "../dashboard-state";
import type { Destination, Navigation, Page, Search } from "./navigation";
import { PAGES } from "./pages";

export type RoomEvent =
  | {
      readonly page: Page;
      readonly returnMenu?: Search;
      readonly type: "room-go";
    }
  | {
      readonly key: string;
      readonly target: Destination;
      readonly type: "room-open";
    }
  | { readonly type: "room-back" }
  | { readonly type: "room-close-drawer" }
  | {
      readonly cursor?: string;
      readonly scopes?: boolean;
      readonly type: "room-menu-open";
    }
  | { readonly type: "room-menu-close" }
  | { readonly query: string; readonly type: "room-menu-query" }
  | { readonly cursor: string; readonly type: "room-menu-cursor" }
  | { readonly type: "room-menu-peek" }
  | { readonly cursor?: string; readonly type: "room-cursor" }
  | { readonly key?: string; readonly type: "room-expand" }
  | { readonly section: number; readonly type: "room-filter" }
  | { readonly side?: boolean; readonly type: "room-side" }
  | { readonly track?: string; readonly type: "room-track" }
  | { readonly open?: boolean; readonly type: "room-facts" }
  | { readonly type: "room-open-feed-origin" };

export interface RoomReducerOps {
  readonly focusPane: (
    state: DashboardState,
    snapshot: DashboardSnapshot,
    pane: BrowserPane
  ) => DashboardState;
  readonly selectSelection: (
    state: DashboardState,
    selection: DashboardSelection
  ) => DashboardState;
}

const NO_QUERIES = { definition: "", run: "", trigger: "" } as const;

function resolvedTrack(
  active: DashboardSelection | undefined,
  previous: string | undefined,
  resetTrack: boolean
): string | undefined {
  if (active?.kind === "run" && (active.stepId || active.activityId)) {
    return selectionKey(active);
  }
  return resetTrack ? undefined : previous;
}

export function roomInspect(
  state: DashboardState,
  selection: DashboardSelection | undefined,
  selectSelection: RoomReducerOps["selectSelection"],
  resetTrack = false
): DashboardState {
  const next = selection ? selectSelection(state, selection) : state;
  const track = resolvedTrack(next.selected, state.room.track, resetTrack);
  return {
    ...next,
    inspecting: true,
    room: { ...next.room, facts: undefined, track },
    tab: "overview",
  };
}

export function roomGo(
  state: DashboardState,
  snapshot: DashboardSnapshot,
  page: Page,
  ops: RoomReducerOps,
  returnMenu?: Search
): DashboardState {
  const spec = PAGES[page];
  const { surface } = spec;
  if (surface.kind === "drawer") {
    return {
      ...state,
      drawer: surface.drawer,
      logs:
        surface.drawer === "logs"
          ? { ...state.logs, runId: undefined }
          : state.logs,
      picker: undefined,
      room: { ...state.room, drawerMenu: returnMenu, menu: undefined },
      searching: false,
    };
  }
  if (surface.kind === "view") {
    if (surface.view === "catalog") {
      const focused = ops.focusPane(state, snapshot, state.catalogPane);
      return {
        ...focused,
        room: { page, returnMenu },
      };
    }
    return {
      ...state,
      breakdown: false,
      configuration: false,
      drawer: undefined,
      inspecting: false,
      picker: undefined,
      room: { page, returnMenu },
      searching: false,
      view: surface.view,
    };
  }
  if (surface.kind === "breakdown") {
    return {
      ...state,
      breakdown: true,
      configuration: false,
      drawer: undefined,
      inspecting: false,
      picker: undefined,
      room: { page, returnMenu },
      searching: false,
      view: "overview",
    };
  }
  return {
    ...state,
    breakdown: false,
    configuration: false,
    drawer: undefined,
    ...(spec.clearFiltersOnEnter
      ? { filter: undefined, queries: NO_QUERIES }
      : {}),
    inspecting: false,
    picker: undefined,
    room: { page, returnMenu },
    searching: false,
    view: "overview",
  };
}

function roomOpen(
  state: DashboardState,
  snapshot: DashboardSnapshot,
  key: string,
  target: Destination,
  ops: RoomReducerOps
): DashboardState {
  const { room } = state;
  const returnMenu =
    room.menu && !room.menu.scopes ? { ...room.menu, peek: false } : undefined;
  if (target.kind === "page") {
    return roomGo(state, snapshot, target.page, ops, returnMenu);
  }
  if (target.kind === "scope" || target.kind === "action") {
    return { ...state, room: { ...room, menu: undefined } };
  }
  const nextRoom: Navigation = {
    ...room,
    cursor: room.menu ? room.cursor : key,
    menu: undefined,
    returnMenu: returnMenu ?? room.returnMenu,
  };
  if (target.kind === "detail") {
    if (room.menu && target.page) {
      return {
        ...state,
        breakdown: false,
        configuration: false,
        drawer: undefined,
        inspecting: false,
        picker: undefined,
        room: {
          cursor: key,
          detail: key,
          page: target.page,
          returnMenu,
        },
        searching: false,
        view: "overview",
      };
    }
    return { ...state, room: { ...nextRoom, detail: key } };
  }
  if (target.kind === "post") {
    return {
      ...state,
      breakdown: false,
      configuration: false,
      drawer: undefined,
      inspecting: false,
      picker: undefined,
      room: nextRoom,
      searching: false,
      view: "feed",
    };
  }
  return roomInspect(
    { ...state, room: nextRoom },
    target.selection,
    ops.selectSelection,
    true
  );
}

function finishBack(
  state: DashboardState,
  snapshot: DashboardSnapshot,
  wasInspecting: boolean,
  ops: RoomReducerOps
): DashboardState {
  const isExternal = PAGES[state.room.page].surface.kind !== "room";
  if (state.room.returnMenu) {
    const base: Navigation = isExternal ? { page: "dashboard" } : state.room;
    return {
      ...state,
      room: {
        ...base,
        detail: undefined,
        menu: state.room.returnMenu,
        returnMenu: undefined,
      },
    };
  }
  if (isExternal && !wasInspecting) {
    return roomGo(state, snapshot, "dashboard", ops);
  }
  return state;
}

function roomBack(
  state: DashboardState,
  snapshot: DashboardSnapshot,
  ops: RoomReducerOps
): DashboardState {
  if (state.view === "feed" && state.room.feedOrigin) {
    return roomInspect(
      { ...state, room: { ...state.room, feedOrigin: undefined } },
      state.room.feedOrigin,
      ops.selectSelection
    );
  }
  if (state.inspecting && state.view !== "feed") {
    const selection = state.selected;
    if (
      selection?.kind === "run" &&
      (selection.stepId || selection.activityId)
    ) {
      return roomInspect(
        state,
        {
          id: selection.id,
          kind: "run",
          workspace: selection.workspace,
        },
        ops.selectSelection
      );
    }
    const closed: DashboardState = {
      ...state,
      configuration: false,
      inspecting: false,
      ...(state.room.page === "catalog"
        ? {}
        : {
            breakdown: false,
            drawer: undefined,
            view: "overview" as const,
          }),
    };
    return finishBack(closed, snapshot, true, ops);
  }
  if (state.view !== "overview" || state.breakdown) {
    const reset: DashboardState = {
      ...state,
      breakdown: false,
      configuration: false,
      drawer: undefined,
      inspecting: false,
      picker: undefined,
      searching: false,
      view: "overview",
    };
    return finishBack(reset, snapshot, false, ops);
  }
  if (state.room.detail) {
    return { ...state, room: { ...state.room, detail: undefined } };
  }
  if (!state.room.returnMenu) {
    return roomGo(state, snapshot, "dashboard", ops);
  }
  return finishBack(state, snapshot, false, ops);
}

export function roomCloseDrawer(state: DashboardState): DashboardState {
  return {
    ...state,
    drawer: undefined,
    room: state.room.drawerMenu
      ? { ...state.room, drawerMenu: undefined, menu: state.room.drawerMenu }
      : state.room,
  };
}

function reduceMenuEvent(
  state: DashboardState,
  event: Extract<
    RoomEvent,
    {
      type:
        | "room-menu-open"
        | "room-menu-close"
        | "room-menu-query"
        | "room-menu-cursor"
        | "room-menu-peek";
    }
  >
): DashboardState {
  const { room } = state;
  if (event.type === "room-menu-open") {
    return {
      ...state,
      room: {
        ...room,
        menu: {
          query: "",
          ...(event.scopes ? { cursor: event.cursor, scopes: true } : {}),
        },
      },
    };
  }
  if (!room.menu) {
    return state;
  }
  switch (event.type) {
    case "room-menu-close":
      return {
        ...state,
        room: {
          ...room,
          menu: room.menu.peek ? { ...room.menu, peek: false } : undefined,
        },
      };
    case "room-menu-query":
      return {
        ...state,
        room: {
          ...room,
          menu: { query: event.query, scopes: room.menu.scopes },
        },
      };
    case "room-menu-cursor":
      return {
        ...state,
        room: {
          ...room,
          menu: { ...room.menu, cursor: event.cursor, selecting: true },
        },
      };
    case "room-menu-peek":
      return {
        ...state,
        room: {
          ...room,
          menu: { ...room.menu, peek: !room.menu.peek },
        },
      };
    default:
      return state;
  }
}

export function reduceRoomEvent(
  state: DashboardState,
  event: RoomEvent,
  snapshot: DashboardSnapshot,
  ops: RoomReducerOps
): DashboardState {
  const { room } = state;
  switch (event.type) {
    case "room-go":
      return roomGo(state, snapshot, event.page, ops, event.returnMenu);
    case "room-open":
      return roomOpen(state, snapshot, event.key, event.target, ops);
    case "room-back":
      return roomBack(state, snapshot, ops);
    case "room-close-drawer":
      return roomCloseDrawer(state);
    case "room-menu-open":
    case "room-menu-close":
    case "room-menu-query":
    case "room-menu-cursor":
    case "room-menu-peek":
      return reduceMenuEvent(state, event);
    case "room-cursor":
      return {
        ...state,
        room: {
          ...room,
          cursor: event.cursor,
          detail: undefined,
          expanded: undefined,
        },
      };
    case "room-expand":
      return {
        ...state,
        room:
          event.key === undefined
            ? { ...room, expanded: undefined }
            : {
                ...room,
                cursor: event.key,
                expanded: room.expanded === event.key ? undefined : event.key,
              },
      };
    case "room-filter":
      return {
        ...state,
        room: {
          ...room,
          cursor: undefined,
          expanded: undefined,
          section: event.section,
          side: false,
        },
      };
    case "room-side":
      return {
        ...state,
        room: {
          ...room,
          cursor: undefined,
          expanded: undefined,
          side: event.side ?? !room.side,
        },
      };
    case "room-track":
      return { ...state, room: { ...room, track: event.track } };
    case "room-facts": {
      const next = event.open ?? !room.facts;
      return { ...state, room: { ...room, facts: next ? true : undefined } };
    }
    case "room-open-feed-origin":
      return {
        ...state,
        breakdown: false,
        configuration: false,
        drawer: undefined,
        inspecting: false,
        picker: undefined,
        room: { ...room, feedOrigin: state.selected },
        searching: false,
        view: "feed",
      };
    default:
      return state;
  }
}
