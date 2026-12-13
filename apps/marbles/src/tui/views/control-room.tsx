import { Ribbon } from "~/components/blocks/control-room/ribbon";
import { Section } from "~/components/blocks/control-room/section";
import {
  CommandMenu,
  Detail,
  RoomHeader,
} from "~/components/blocks/control-room/shell";
import { Delivery } from "~/components/blocks/control-room/summary";
import { RoomLayout, roomLayout } from "~/components/layouts/control-room";
import { cellWidth } from "~/components/ui/cells";
import { roomTheme } from "~/components/ui/theme";
import type { RoomController } from "../state/control-room/controller";
import type { useDashboard } from "../state/use-dashboard";
import { DashboardMain } from "./dashboard-main";
import { WorkflowView } from "./workflow";

type Dashboard = ReturnType<typeof useDashboard>;
interface Frame {
  readonly height: number;
  readonly room: RoomController;
  readonly ui: Dashboard;
  readonly width: number;
}
function listSpacing(
  { spacing, nav, rows, summary: label, refreshError }: RoomController,
  height: number
) {
  const ribbon =
    height >= 14 &&
    ["mix", "tasks", "costs"].includes(nav.page) &&
    rows.some((row) => row.amount);
  const warning =
    refreshError && rows.length ? `Refresh failed · ${refreshError}` : "";
  const summary = warning || (height >= 12 ? label : "");
  const listHeight = spacing.listHeight - (ribbon ? 1 : 0) - (summary ? 1 : 0);
  return { ...spacing, listHeight, ribbon, summary };
}
function RoomPage({ room, ui, width, height }: Frame) {
  const { rows, selected, open, home, metrics, side, nav, detail } = room;
  const layout = roomLayout(width, height);
  const { spaced, globalBand, ribbon, summary, listHeight } = listSpacing(
    room,
    height
  );
  const focused = pageFocused(room, ui) && !ui.state.drawer && !ui.state.picker;
  const banner = summary && (
    <text
      fg={
        room.refreshError
          ? roomTheme().colors.warning
          : roomTheme().colors.mutedForeground
      }
      flexShrink={0}
      height={1}
      truncate
      wrapMode="none"
    >
      {summary}
    </text>
  );
  if (detail) {
    return (
      <box flexGrow={1} minHeight={0}>
        {room.refreshError && banner}
        <Detail focused={focused} item={detail} />
      </box>
    );
  }
  const primary = (
    <Section
      active={!side}
      compact={room.activity && room.thread.compact}
      empty={room.empty}
      expanded={nav.expanded}
      filter={nav.section}
      filters={room.filters}
      height={listHeight}
      newPosts={room.newPosts}
      onFilter={room.onFilter}
      onPostOverflow={ui.setOverflowingPost}
      open={open}
      prefix="item"
      previewFocused={focused}
      rows={rows}
      scrolling={room.thread.scrolling}
      selected={side ? undefined : selected}
      thread={room.activity}
      title={room.activity ? "Activity" : room.title}
      width={home ? layout.feed : width}
    />
  );
  return (
    <box
      flexGrow={1}
      gap={spaced ? 1 : 0}
      marginTop={spaced ? 1 : 0}
      overflow="hidden"
    >
      {metrics && (
        <Delivery
          metrics={metrics}
          openAgents={room.openAgents}
          openUsage={room.openUsage}
          resources={room.resourcesLabel}
          spendScope={room.global ? `${ui.snapshot.workspace} · ` : ""}
          width={width}
        />
      )}
      {globalBand && (
        <box flexShrink={0}>
          <text height={1} truncate wrapMode="none">
            {room.projects.map((item) => (
              <span fg={roomTheme().colors[item.color]} key={item.key}>
                {item.title} {item.meta}{" "}
              </span>
            ))}
          </text>
          <Ribbon items={room.projects} width={width} />
        </box>
      )}
      {home ? (
        <RoomLayout
          height={height}
          primary={primary}
          secondary={
            <Section
              active={Boolean(side)}
              empty="No active runs."
              height={listHeight}
              open={open}
              prefix="work"
              rows={room.running}
              selected={side ? selected : undefined}
              title="In progress"
              width={layout.split ? layout.side : width}
            />
          }
          side={Boolean(side)}
          width={width}
        />
      ) : (
        <box flexGrow={1} minHeight={0}>
          {banner}
          {ribbon && <Ribbon items={rows} selected={selected} width={width} />}
          {primary}
        </box>
      )}
    </box>
  );
}
export function RoomMain({
  wide,
  ...frame
}: Frame & { readonly wide: boolean }) {
  const { room, ui, height, width } = frame;
  if (room.browsing) {
    return <RoomPage {...frame} />;
  }
  const main = ui.main({ wide });
  if (room.workflow && main.kind === "details") {
    return (
      <box flexGrow={1} marginTop={height >= 14 ? 1 : 0} minHeight={0}>
        <WorkflowView
          height={height - 1}
          inspector={main.inspector}
          model={room.workflow}
          width={width}
        />
      </box>
    );
  }
  return (
    <DashboardMain height={height} main={main} wide={wide} width={width} />
  );
}
function pageFocused(room: RoomController, ui: Dashboard) {
  return !(
    ui.quit.quitting ||
    ui.state.prompt ||
    ui.state.help ||
    ui.state.searching ||
    room.menu ||
    ui.answering
  );
}
export function Header({ room, ui, width }: Frame) {
  const active = pageFocused(room, ui);
  function guard(action: () => void) {
    return () => {
      if (active) {
        action();
      }
    };
  }
  return (
    <RoomHeader
      home={guard(room.homePage)}
      scope={room.scope}
      search={guard(room.openMenu)}
      settings={guard(room.settings)}
      width={width}
      workspaces={ui.workspaces.length ? guard(room.openScopes) : undefined}
    />
  );
}
export function Menu({ room, ui, width, height }: Frame) {
  if (!room.menu) {
    return null;
  }
  return (
    <CommandMenu
      {...room.menu}
      empty={room.unavailable ? "Search incomplete" : "No matches"}
      focused={!ui.quit.quitting}
      height={height}
      limited={room.limited}
      onQuery={room.changeQuery}
      open={room.open}
      prefix="menu"
      rows={room.matches}
      selected={room.match}
      unavailable={room.unavailable}
      width={width}
    />
  );
}
function pageHints(room: RoomController, ui: Dashboard) {
  const { state } = ui;

  if (room.detail) {
    return "Esc back";
  }
  if (room.thread.scrolling) {
    return "↑↓ scroll   Space fold   Esc fold   ↵ open";
  }
  const keys = ["↑↓ select", "↵ open"];
  if (room.home && ui.workspaces.length > 0) {
    keys.unshift("w Workspaces");
  }
  if (room.home) {
    keys.push(room.side ? "Tab Activity" : "Tab In progress");
  }
  if (room.activity) {
    keys.push("←→ filter");
    if (room.selected?.post) {
      keys.push(
        room.nav.expanded === room.selected.key ? "Space fold" : "Space expand"
      );
    }
  }
  if (room.nextPage) {
    keys.push(`Tab ${room.nextPage}`);
  }
  if (room.selected?.linkedRun) {
    keys.push("r run");
  }
  if (room.refresh) {
    keys.push("r refresh");
  }
  if (state.filter) {
    keys.push("x clear filter");
  }
  return keys.join("   ");
}

function hints(room: RoomController, ui: Dashboard) {
  const { state, footer } = ui;
  if (room.menu) {
    return "";
  }
  if (state.help) {
    return "Esc close help";
  }
  const labels = footer.hints.actions
    .toSorted(
      (a, b) => Number(Boolean(b.priority)) - Number(Boolean(a.priority))
    )
    .map((action) => action.label);
  if (state.prompt || state.drawer || state.picker || ui.answering) {
    return labels.join("   ");
  }
  if (room.browsing) {
    return pageHints(room, ui);
  }
  if (room.nav.facts && state.inspecting) {
    return "o overview   [ ] details   Esc back";
  }
  if (room.workflow) {
    const controls = footer.hints.actions
      .filter((action) => action.priority)
      .map((action) => action.label);
    return [
      room.map
        ? `${ui.snapshot.runs.length} Runs   ↑↓ select   ↵ step`
        : "←→ step",
      ...controls,
      "o facts",
      "[ ] details",
      "Esc back",
    ].join("   ");
  }
  return labels.slice(0, 5).join("   ");
}
function fitHints(value: string, width: number) {
  const keys = value.split("   ");
  let line = "";
  for (const key of keys) {
    const next = line ? `${line}   ${key}` : key;
    if (cellWidth(next) <= width) {
      line = next;
    }
  }
  return line;
}
export function RoomFooter({ room, ui, width }: Frame) {
  const help = width >= 96 && !room.menu;

  return (
    <box
      flexDirection="row"
      flexShrink={0}
      height={1}
      justifyContent="space-between"
    >
      <text
        fg={roomTheme().colors.mutedForeground}
        flexShrink={1}
        truncate
        wrapMode="none"
      >
        {fitHints(hints(room, ui), width - (help ? 16 : 0))}
      </text>
      {help && (
        <text fg={roomTheme().colors.mutedForeground}> Ctrl K ? help</text>
      )}
    </box>
  );
}
