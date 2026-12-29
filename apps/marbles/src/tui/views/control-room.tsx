import { type ReactNode, useCallback } from "react";
import { Ribbon } from "~/components/blocks/control-room/ribbon";
import { Section } from "~/components/blocks/control-room/section";
import {
  CommandMenu,
  Detail,
  RoomHeader,
} from "~/components/blocks/control-room/shell";
import { Delivery } from "~/components/blocks/control-room/summary";
import {
  RoomLayout,
  type RoomLayoutMetrics,
  roomLayout,
} from "~/components/layouts/control-room";
import { cellWidth } from "~/components/ui/cells";
import { theme } from "~/components/ui/theme";
import type { HintItem } from "../state/commands/types";
import type { RoomModel } from "../state/control-room/model";
import type { Page } from "../state/control-room/navigation";
import {
  destinationOf,
  PAGES,
  PRIMARY_PAGES,
} from "../state/control-room/pages";
import type { RoomRow } from "../state/control-room/rows";
import type { DashboardHandle } from "../state/use-dashboard";
import { DashboardMain } from "./dashboard-main";
import { WorkflowView } from "./workflow";

const DESTINATIONS = PRIMARY_PAGES.map((page) => ({
  id: page,
  label: PAGES[page].label,
}));

function currentDestination(
  drawer: DashboardHandle["state"]["drawer"],
  page: Page
): Page | undefined {
  if (drawer === "settings") {
    return;
  }
  return drawer === "logs" ? "logs" : destinationOf(page);
}

interface Frame {
  readonly height: number;
  readonly room: RoomModel;
  readonly ui: DashboardHandle;
  readonly width: number;
}

function pageFocused(room: RoomModel, ui: DashboardHandle): boolean {
  return !(
    ui.quit.quitting ||
    ui.state.prompt ||
    ui.state.help ||
    ui.state.searching ||
    room.menu ||
    ui.answering
  );
}

function SummaryBanner({
  summary,
  warning,
}: {
  readonly summary: string;
  readonly warning: boolean;
}) {
  if (!summary) {
    return null;
  }
  return (
    <text
      fg={warning ? theme.colors.warning : theme.colors.mutedForeground}
      flexShrink={0}
      height={1}
      truncate
      wrapMode="none"
    >
      {summary}
    </text>
  );
}

function GlobalProjectsBand({
  projects,
  width,
}: {
  readonly projects: readonly RoomRow[];
  readonly width: number;
}) {
  return (
    <box flexShrink={0}>
      <text height={1} truncate wrapMode="none">
        {projects.map((item) => (
          <span fg={theme.colors[item.color]} key={item.key}>
            {item.title} {item.meta}{" "}
          </span>
        ))}
      </text>
      <Ribbon items={projects} width={width} />
    </box>
  );
}

function RoomPageBody({
  hasRefreshError,
  height,
  layout,
  primary,
  room,
  summary,
  ui,
  width,
}: {
  readonly hasRefreshError: boolean;
  readonly height: number;
  readonly layout: RoomLayoutMetrics;
  readonly primary: ReactNode;
  readonly room: RoomModel;
  readonly summary: string;
  readonly ui: DashboardHandle;
  readonly width: number;
}) {
  if (!room.home) {
    return (
      <box flexGrow={1} minHeight={0}>
        <SummaryBanner summary={summary} warning={hasRefreshError} />
        {layout.showRibbon && (
          <Ribbon items={room.rows} selected={room.selected} width={width} />
        )}
        {primary}
      </box>
    );
  }
  return (
    <RoomLayout
      height={height}
      primary={primary}
      secondary={
        <Section
          active={Boolean(room.side)}
          empty="No active runs."
          height={layout.listHeight}
          innerHeight={layout.listInnerHeight}
          open={ui.openItem}
          prefix="work"
          rows={room.running}
          selected={room.side ? room.selected : undefined}
          spacious={layout.spaciousSection}
          title="In progress"
          width={layout.split ? layout.side : width}
        />
      }
      side={Boolean(room.side)}
      width={width}
    />
  );
}

function RoomPage({ room, ui, width, height }: Frame) {
  const { rows, selected, home, metrics, side, nav, detail } = room;
  const openAgents = useCallback(() => ui.go("agents"), [ui]);
  const openUsage = useCallback(() => ui.go("usage"), [ui]);
  const warningText =
    room.refreshError && rows.length
      ? `Refresh failed · ${room.refreshError}`
      : "";
  const layout = roomLayout(width, height, {
    hasRibbon: room.hasRibbon,
    hasSummary: room.summary.length > 0,
    home,
    projectCount: room.projects.length,
    warning: warningText.length > 0,
  });
  const summary = warningText || (layout.showSummary ? room.summary : "");
  const focused = pageFocused(room, ui) && !ui.state.drawer && !ui.state.picker;
  const hasRefreshError = Boolean(room.refreshError);

  if (detail) {
    return (
      <box flexGrow={1} minHeight={0}>
        {hasRefreshError && <SummaryBanner summary={summary} warning />}
        <Detail focused={focused} item={detail} />
      </box>
    );
  }

  const primary = (
    <Section
      active={!side}
      compact={room.activity && layout.compact}
      empty={room.empty}
      expanded={nav.expanded}
      filter={nav.section}
      filters={room.filters}
      height={layout.listHeight}
      innerHeight={layout.listInnerHeight}
      newPosts={room.newPosts}
      onFilter={ui.setFilter}
      onPostOverflow={ui.setOverflowingPost}
      open={ui.openItem}
      prefix="item"
      previewFocused={focused}
      rows={rows}
      scrolling={room.thread.scrolling}
      selected={side ? undefined : selected}
      spacious={layout.spaciousSection}
      thread={room.activity}
      title={room.activity ? "Activity" : room.title}
      width={home ? layout.feed : width}
    />
  );

  return (
    <box
      flexGrow={1}
      gap={layout.spaced ? 1 : 0}
      marginTop={layout.spaced ? 1 : 0}
      overflow="hidden"
    >
      {metrics && (
        <Delivery
          metrics={metrics}
          openAgents={openAgents}
          openUsage={openUsage}
          resources={room.resourcesLabel}
          spendScope={room.global ? `${ui.snapshot.workspace} · ` : ""}
          width={width}
        />
      )}
      {layout.globalBand && (
        <GlobalProjectsBand projects={room.projects} width={width} />
      )}
      <RoomPageBody
        hasRefreshError={hasRefreshError}
        height={height}
        layout={layout}
        primary={primary}
        room={room}
        summary={summary}
        ui={ui}
        width={width}
      />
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
  if (!main) {
    return null;
  }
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
  return <DashboardMain main={main} wide={wide} width={width} />;
}

export function Header({ room, ui, width }: Frame) {
  const active = pageFocused(room, ui);
  const goDashboard = useCallback(() => {
    if (active) {
      ui.go("dashboard");
    }
  }, [active, ui]);
  const openSearch = useCallback(() => {
    if (active) {
      ui.openMenu();
    }
  }, [active, ui]);
  const openSettings = useCallback(() => {
    if (active) {
      ui.openSettings();
    }
  }, [active, ui]);
  const openScopes = useCallback(() => {
    if (active) {
      ui.openScopes();
    }
  }, [active, ui]);
  const openDestination = useCallback(
    (page: Page) => {
      if (active) {
        ui.go(page);
      }
    },
    [active, ui]
  );
  return (
    <RoomHeader
      destinations={{
        current: currentDestination(ui.state.drawer, room.nav.page),
        items: DESTINATIONS,
        open: openDestination,
      }}
      home={goDashboard}
      scope={room.scope}
      search={openSearch}
      settings={openSettings}
      width={width}
      workspaces={ui.workspaces.length ? openScopes : undefined}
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
      limited={room.searchLimited}
      onQuery={ui.changeQuery}
      open={ui.openItem}
      prefix="menu"
      rows={room.matches}
      selected={room.match}
      unavailable={room.unavailable}
      width={width}
    />
  );
}

function fitHints(items: readonly HintItem[], width: number): string {
  const ordered = items.toSorted(
    (a, b) => Number(Boolean(b.priority)) - Number(Boolean(a.priority))
  );
  let line = "";
  for (const { label } of ordered) {
    const next = line ? `${line}   ${label}` : label;
    if (cellWidth(next) <= width) {
      line = next;
    }
  }
  return line;
}

export function RoomFooter({ room, ui, width, height }: Frame) {
  const layout = roomLayout(width, height);
  const help = layout.showFooterHelp && !room.menu;
  const actions = room.menu ? [] : ui.footer.hints.actions;

  return (
    <box
      flexDirection="row"
      flexShrink={0}
      height={1}
      justifyContent="space-between"
    >
      <text
        fg={theme.colors.mutedForeground}
        flexShrink={1}
        truncate
        wrapMode="none"
      >
        {fitHints(actions, width - (help ? 16 : 0))}
      </text>
      {help && <text fg={theme.colors.mutedForeground}> Ctrl K ? help</text>}
    </box>
  );
}
