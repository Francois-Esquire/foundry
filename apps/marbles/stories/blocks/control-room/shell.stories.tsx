import { defineStories, story } from "textbook-sh";
import {
  CommandMenu,
  Detail,
  RoomHeader,
} from "~/components/blocks/control-room/shell";
import { pageRows } from "~/tui/state/control-room/pages";
import { type MenuSources, searchRows } from "~/tui/state/control-room/search";
import {
  resources,
  controlSnapshot as snapshot,
} from "../../fixtures/control-room";
import { workspaceSummaries } from "../../fixtures/inspector";
import { ignore, renderFrame } from "../../frame";

export default defineStories({
  component: "RoomHeader, CommandMenu, Detail",
  description:
    "Control Room shell chrome: header bar, command menu states, and item detail pane.",
  title: "Blocks/Room Shell",
});

const sources: MenuSources = {
  actions: ["workspaces"],
  global: false,
  inventory: resources,
  snapshot,
  workspaces: workspaceSummaries,
};

const defaultMatches = searchRows({ query: "" }, sources);

const filteredMatches = searchRows({ query: "doc" }, sources);

const scopeMatches = searchRows({ query: "", scopes: true }, sources);

const detailItem =
  pageRows("activity", snapshot, false, [])[1] ??
  pageRows("work", snapshot, false, [])[0];

if (!detailItem) {
  throw new Error("Missing detail fixture row");
}

export const HeaderWide = story({
  description: "Control Room header bar with workspace switcher.",
  name: "Header · wide",
  render: (renderer) =>
    renderFrame(
      renderer,
      <RoomHeader
        home={ignore}
        scope="foundry"
        search={ignore}
        settings={ignore}
        width={100}
        workspaces={ignore}
      />,
      { height: 1, padded: false, width: 100 }
    ),
});

export const HeaderCompact = story({
  description: "Compact header bar at 36 columns without workspace switcher.",
  name: "Header · compact",
  render: (renderer) =>
    renderFrame(
      renderer,
      <RoomHeader
        home={ignore}
        scope="foundry"
        search={ignore}
        settings={ignore}
        width={36}
      />,
      { height: 1, padded: false, width: 36 }
    ),
});

export const MenuNormal = story({
  description: "Command menu listing pages and shortcuts.",
  name: "Menu · pages",
  render: (renderer) =>
    renderFrame(
      renderer,
      <CommandMenu
        empty="No matches"
        focused
        height={24}
        onQuery={ignore}
        open={ignore}
        prefix="menu"
        query=""
        rows={defaultMatches}
        selected={defaultMatches[0]}
        width={90}
      />,
      { height: 24, padded: false, width: 90 }
    ),
});

export const MenuPeek = story({
  description: "Command menu previewing the selected search match.",
  name: "Menu · peek",
  render: (renderer) => {
    const selected =
      filteredMatches.find((row) => row.target.kind !== "page") ??
      filteredMatches[0];
    return renderFrame(
      renderer,
      <CommandMenu
        empty="No matches"
        focused
        height={24}
        onQuery={ignore}
        open={ignore}
        peek
        prefix="menu"
        query="doc"
        rows={filteredMatches}
        selected={selected}
        selecting
        width={90}
      />,
      { height: 24, padded: false, width: 90 }
    );
  },
});

export const MenuUnavailable = story({
  description:
    "Command menu showing partial search when an inventory source failed.",
  name: "Menu · unavailable",
  render: (renderer) =>
    renderFrame(
      renderer,
      <CommandMenu
        empty="Search incomplete"
        focused
        height={24}
        onQuery={ignore}
        open={ignore}
        prefix="menu"
        query="doc"
        rows={filteredMatches}
        selected={filteredMatches[0]}
        unavailable="Artifacts, Agents"
        width={90}
      />,
      { height: 24, padded: false, width: 90 }
    ),
});

export const MenuLimited = story({
  description: "Command menu when inventory search results are capped.",
  name: "Menu · limited",
  render: (renderer) =>
    renderFrame(
      renderer,
      <CommandMenu
        empty="No matches"
        focused
        height={24}
        limited
        onQuery={ignore}
        open={ignore}
        prefix="menu"
        query="doc"
        rows={filteredMatches}
        selected={filteredMatches[0]}
        width={90}
      />,
      { height: 24, padded: false, width: 90 }
    ),
});

export const MenuScopes = story({
  description: "Workspace scope switcher menu.",
  name: "Menu · workspaces",
  render: (renderer) =>
    renderFrame(
      renderer,
      <CommandMenu
        empty="No workspaces"
        focused
        height={20}
        onQuery={ignore}
        open={ignore}
        prefix="scope"
        query=""
        rows={scopeMatches}
        scopes
        selected={scopeMatches[0]}
        width={80}
      />,
      { height: 20, padded: false, width: 80 }
    ),
});

export const ItemDetail = story({
  description:
    "Scrollable detail view for a selected Activity or resource row.",
  name: "Detail",
  render: (renderer) =>
    renderFrame(renderer, <Detail focused item={detailItem} />, {
      height: 16,
      width: 72,
    }),
});
