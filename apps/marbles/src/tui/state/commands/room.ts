import type { Page } from "../control-room/navigation";
import { pageForListShortcut, pageForShortcut } from "../control-room/pages";
import { ACTIVITY_FILTERS, type RoomRow } from "../control-room/rows";
import {
  type Command,
  type CommandContext,
  capturesKeys,
  inFacts,
  inMenu,
  inspectingRun,
  isBrowsingList,
  type KeyPress,
  onDashboard,
  workspaceShortcut,
} from "./types";

function direction(name: string): -1 | 0 | 1 {
  if (name === "up" || name === "left") {
    return -1;
  }
  if (name === "down" || name === "right") {
    return 1;
  }
  return 0;
}

function cycleKey(
  items: readonly RoomRow[],
  selected: RoomRow | undefined,
  name: string
): string | undefined {
  if (!(selected && items.length)) {
    return undefined;
  }
  return items[
    (items.indexOf(selected) + direction(name) + items.length) % items.length
  ]?.key;
}

function moveClamped<T>(
  items: readonly T[],
  item: T | undefined,
  by: number
): T | undefined {
  return items[
    Math.max(
      0,
      Math.min(items.length - 1, (item ? items.indexOf(item) : 0) + by)
    )
  ];
}

function shiftedPage(key: KeyPress): Page | undefined {
  const typed =
    key.sequence.length === 1 && key.sequence !== key.sequence.toLowerCase()
      ? key.sequence.toLowerCase()
      : undefined;
  const letter = typed ?? (key.shift ? key.name : undefined);
  return letter ? pageForShortcut(letter) : undefined;
}

function canPreviewMatch(context: CommandContext): boolean {
  return Boolean(
    context.state.room.menu &&
      context.room.match &&
      context.room.match.target.kind !== "page" &&
      context.room.match.target.kind !== "action"
  );
}

function canRunWorkflowNav(context: CommandContext): boolean {
  return (
    context.room.workflow !== undefined &&
    context.state.drawer === undefined &&
    !capturesKeys(context)
  );
}

function canToggleFacts(context: CommandContext): boolean {
  return (
    context.state.view === "overview" &&
    context.state.inspecting &&
    context.resolved.kind === "run" &&
    context.state.tab === "overview" &&
    context.state.drawer === undefined &&
    !capturesKeys(context)
  );
}

export const ROOM_MENU_COMMANDS: readonly Command[] = [
  {
    key: "Esc",
    keys: ["escape"],
    preventDefault: true,
    run: ({ send }) => send({ type: "room-menu-close" }),
    section: "Control Room",
    when: inMenu,
  },
  {
    key: "Tab",
    keys: ["tab"],
    preventDefault: true,
    run: ({ send }) => send({ type: "room-menu-peek" }),
    section: "Control Room",
    when: canPreviewMatch,
  },
  {
    key: "Space",
    keys: ["space"],
    preventDefault: true,
    run: ({ send }) => send({ type: "room-menu-peek" }),
    section: "Control Room",
    when: (context) =>
      canPreviewMatch(context) &&
      Boolean(
        context.state.room.menu?.peek || context.state.room.menu?.selecting
      ),
  },
  {
    key: "↑ / ↓",
    keys: ["up", "down"],
    preventDefault: true,
    run: ({ room, send }, key) => {
      const cursor = cycleKey(room.matches, room.match, key.name);
      if (cursor !== undefined) {
        send({ cursor, type: "room-menu-cursor" });
      }
    },
    section: "Control Room",
    when: inMenu,
  },
  {
    key: "Enter",
    keys: ["return", "enter"],
    preventDefault: true,
    run: ({ openItem, room }) => {
      if (room.match) {
        openItem(room.match);
      }
    },
    section: "Control Room",
    when: inMenu,
  },
];

export const ROOM_GLOBAL_COMMANDS: readonly Command[] = [
  {
    allowModified: true,
    help: "Search pages and resources. Tab previews a match, or select with ↑↓ and press Space.",
    key: "Ctrl+K / ⌘K",
    keys: (key) =>
      Boolean(key.ctrl || key.meta || key.super) && key.name === "k",
    preventDefault: true,
    run: ({ send }) => send({ type: "room-menu-open" }),
    section: "Control Room",
    when: (context) => !capturesKeys(context),
  },
];

export const ROOM_ESCAPE_COMMANDS: readonly Command[] = [
  {
    help: "Close Diagnostics or Settings",
    key: "Esc",
    keys: ["escape"],
    label: "Esc close",
    preventDefault: true,
    run: ({ send }) => send({ type: "room-close-drawer" }),
    section: "Anywhere",
    when: (context) =>
      context.state.drawer !== undefined && !capturesKeys(context),
  },
  {
    key: "Esc",
    keys: ["escape"],
    label: (context) =>
      context.room.thread.scrolling ? "Esc fold" : undefined,
    preventDefault: true,
    priority: (context) => context.room.thread.scrolling,
    run: ({ send }) => send({ type: "room-expand" }),
    section: "Control Room",
    when: (context) =>
      isBrowsingList(context) && context.state.room.expanded !== undefined,
  },
  {
    key: "Esc",
    keys: ["escape"],
    label: "Esc back",
    preventDefault: true,
    run: ({ send }) => send({ open: false, type: "room-facts" }),
    section: "Control Room",
    when: inFacts,
  },
  {
    key: "Esc",
    keys: ["escape"],
    label: (context) => {
      if (
        context.room.browsing &&
        !context.room.detail &&
        !context.room.thread.scrolling
      ) {
        return;
      }
      if (
        context.state.view === "feed" &&
        context.state.room.page === "feed" &&
        context.feed.focus === "list"
      ) {
        return;
      }
      return "Esc back";
    },
    preventDefault: true,
    run: ({ send }) => send({ type: "room-back" }),
    section: "Control Room",
    when: (context) =>
      context.state.drawer === undefined &&
      !capturesKeys(context) &&
      !(
        context.state.view === "feed" &&
        context.state.room.page === "feed" &&
        context.feed.focus === "reader"
      ),
  },
];

export const ROOM_COMMANDS: readonly Command[] = [
  {
    help: "Open the workspace scope switcher",
    key: "w",
    keys: (key) => workspaceShortcut(key, false),
    label: (context) =>
      isBrowsingList(context) &&
      context.room.home &&
      !context.room.thread.scrolling
        ? "w Workspaces"
        : undefined,
    preventDefault: true,
    run: ({ send, snapshotWorkspaceId, workspaces }) =>
      send({
        cursor: workspaces.everywhere ? "global" : snapshotWorkspaceId,
        scopes: true,
        type: "room-menu-open",
      }),
    section: "Workspaces",
    when: (context) =>
      context.state.drawer === undefined &&
      !capturesKeys(context) &&
      context.canSwitchWorkspace,
  },
  {
    help: "Dashboard, Catalog, Activity, Usage, Diagnostics, or Settings",
    key: "Shift+D / C / F / U / L / S",
    keys: (key) => shiftedPage(key) !== undefined,
    preventDefault: true,
    run: ({ send }, key) => {
      const page = shiftedPage(key);
      if (page) {
        send({ page, type: "room-go" });
      }
    },
    section: "Anywhere",
    when: (context) => !capturesKeys(context),
  },

  {
    key: "/",
    keys: ["/"],
    preventDefault: true,
    run: ({ send }) => send({ type: "room-menu-open" }),
    section: "Control Room",
    when: isBrowsingList,
  },
  {
    key: "↑ / ↓",
    label: "↑↓ scroll",
    priority: true,
    section: "Control Room",
    when: (context) => isBrowsingList(context) && context.room.thread.scrolling,
  },
  {
    help: "Select work or a step. Esc returns.",
    key: "↑ / ↓",
    keys: ["up", "down"],
    label: "↑↓ select",
    preventDefault: true,
    run: ({ room, send }, key) => {
      const cursor = cycleKey(room.items, room.selected, key.name);
      send({ cursor, type: "room-cursor" });
    },
    section: "Control Room",
    when: (context) =>
      isBrowsingList(context) && !context.room.thread.scrolling,
  },
  {
    help: "Open the selected item",
    key: "Enter",
    keys: ["return", "enter"],
    label: "↵ open",
    preventDefault: true,
    run: ({ openItem, room }) => {
      if (room.selected) {
        openItem(room.selected);
      }
    },
    section: "Control Room",
    when: isBrowsingList,
  },
  {
    help: "Switch dashboard columns or related pages",
    key: "Tab",
    keys: ["tab"],
    label: (context) => {
      if (context.room.thread.scrolling) {
        return;
      }
      if (context.room.home) {
        return context.room.side ? "Tab Activity" : "Tab In progress";
      }
      return context.room.nextPage ? `Tab ${context.room.nextPage}` : undefined;
    },
    preventDefault: true,
    run: ({ room, send }) => {
      if (room.home) {
        send({ type: "room-side" });
      } else if (room.nextPageId) {
        send({
          page: room.nextPageId,
          returnMenu: room.nav.returnMenu,
          type: "room-go",
        });
      }
    },
    section: "Control Room",
    when: (context) =>
      isBrowsingList(context) &&
      (context.room.home || context.room.nextPageId !== undefined),
  },
  {
    help: "Filter Activity entries",
    key: "← / →",
    keys: ["left", "right"],
    label: (context) =>
      context.room.thread.scrolling ? undefined : "←→ filter",
    preventDefault: true,
    run: ({ state, send }, key) => {
      const count = ACTIVITY_FILTERS.length;
      const section =
        ((state.room.section ?? 0) + direction(key.name) + count) % count;
      send({ section, type: "room-filter" });
    },
    section: "Control Room",
    when: (context) => isBrowsingList(context) && context.room.activity,
  },
  {
    help: "Expand or fold the selected Activity entry",
    key: "Space on a post",
    keys: ["space"],
    label: (context) =>
      context.state.room.expanded === context.room.selected?.key
        ? "Space fold"
        : "Space expand",
    preventDefault: true,
    priority: (context) => context.room.thread.scrolling,
    run: ({ room, send }) => {
      if (room.selected?.post) {
        send({ key: room.selected.key, type: "room-expand" });
      }
    },
    section: "Control Room",
    when: (context) =>
      isBrowsingList(context) && context.room.selected?.post !== undefined,
  },
  {
    help: "Open Library, Runs, or Usage breakdown",
    key: "m / 3 / u",
    keys: (key) => pageForListShortcut(key.name) !== undefined,
    preventDefault: true,
    run: ({ send }, key) => {
      const page = pageForListShortcut(key.name);
      if (page) {
        send({ page, type: "room-go" });
      }
    },
    section: "Control Room",
    when: isBrowsingList,
  },
  {
    help: "Open the run linked to this Activity entry",
    key: "r on a post",
    keys: ["r"],
    label: (context) => (context.room.thread.scrolling ? undefined : "r run"),
    preventDefault: true,
    run: ({ room, send }) => {
      if (room.selected?.linkedRun) {
        send({ selection: room.selected.linkedRun, type: "inspect" });
      }
    },
    section: "Control Room",
    when: (context) =>
      isBrowsingList(context) && context.room.selected?.linkedRun !== undefined,
  },
  {
    help: "Refresh inventory on resource pages",
    key: "r on resources",
    keys: ["r"],
    label: "r refresh",
    preventDefault: true,
    run: ({ refreshInventory }) => refreshInventory(),
    section: "Control Room",
    when: (context) =>
      isBrowsingList(context) &&
      context.room.refresh &&
      context.room.selected?.linkedRun === undefined,
  },
  {
    key: "x",
    keys: ["x"],
    label: "x clear filter",
    preventDefault: true,
    run: ({ send }) => send({ type: "clear-filters" }),
    section: "Control Room",
    when: (context) =>
      isBrowsingList(context) && context.state.filter !== undefined,
  },

  {
    help: "Switch lists in Catalog",
    key: "Tab in Catalog",
    keys: ["tab"],
    label: "Tab focus",
    preventDefault: true,
    run: ({ send, state }) =>
      send({
        pane: state.focus === "trigger" ? "definition" : "trigger",
        type: "focus",
      }),
    section: "Dashboard",
    when: (context) =>
      onDashboard(context) &&
      context.state.view === "catalog" &&
      !context.state.inspecting,
  },
  {
    key: "3",
    keys: ["3"],
    preventDefault: true,
    run: ({ send }) => send({ page: "work", type: "room-go" }),
    section: "Control Room",
    when: (context) =>
      onDashboard(context) &&
      context.state.view === "catalog" &&
      !context.state.inspecting,
  },

  {
    help: "Select a step on the run map",
    key: "↑ / ↓ / ← / →",
    keys: ["up", "down", "left", "right"],
    label: (context) => `${context.runCount} Runs   ↑↓ select`,
    preventDefault: true,
    run: ({ room, send }, key) => {
      const { workflow } = room;
      if (!workflow) {
        return;
      }
      const next = moveClamped(
        workflow.rows,
        workflow.selected,
        direction(key.name)
      );
      if (next) {
        send({ track: next.key, type: "room-track" });
      }
    },
    section: "Control Room",
    when: (context) => canRunWorkflowNav(context) && context.room.map,
  },
  {
    help: "Open the selected step thread",
    key: "Enter on map",
    keys: ["return", "enter"],
    label: "↵ step",
    preventDefault: true,
    run: ({ room, send }) => {
      const selected = room.workflow?.selected;
      if (selected) {
        send({ selection: selected.selection, type: "inspect" });
      }
    },
    section: "Control Room",
    when: (context) => canRunWorkflowNav(context) && context.room.map,
  },
  {
    help: "Move between sibling step threads",
    key: "← / → on a step",
    keys: ["left", "right"],
    label: "←→ step",
    preventDefault: true,
    run: ({ room, send }, key) => {
      const { workflow } = room;
      if (!workflow) {
        return;
      }
      const next = moveClamped(
        workflow.steps,
        workflow.selected,
        direction(key.name)
      );
      if (next) {
        send({ selection: next.selection, type: "inspect" });
      }
    },
    section: "Control Room",
    when: (context) => canRunWorkflowNav(context) && !context.room.map,
  },
  {
    help: "Show or hide timing, usage and metadata for the open run or step",
    key: "o",
    keys: ["o"],
    label: (context) => (context.state.room.facts ? "o overview" : "o facts"),
    preventDefault: true,
    run: ({ send }) => send({ type: "room-facts" }),
    section: "Control Room",
    when: canToggleFacts,
  },
  {
    help: "Inspect input, output, logs and stream from a run or step",
    key: "[ / ]",
    keys: ["[", "]"],
    label: "[ ] details",
    preventDefault: true,
    run: ({ send }, key) =>
      send({ by: key.name === "[" ? -1 : 1, type: "cycle-tab" }),
    section: "Control Room",
    when: (context) => inspectingRun(context),
  },
];
