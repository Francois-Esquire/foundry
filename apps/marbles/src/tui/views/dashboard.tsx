import { useTerminalDimensions } from "@opentui/react";
import { type ReactNode, useState } from "react";
import { KeyboardHelp } from "~/components/blocks/keyboard-help";
import { PromptBar } from "~/components/blocks/prompt-bar";
import { QuitDialog } from "~/components/blocks/quit-dialog";
import { WorkStatus } from "~/components/blocks/work-status";
import { WorkspacesPanel } from "~/components/blocks/workspaces-panel";
import {
  DashboardLayout,
  type DashboardPanels,
  dashboardMain,
} from "~/components/layouts/dashboard";
import { PanelShortcuts, PanelStyle } from "~/components/ui/panel";
import { Text } from "~/components/ui/text";
import { theme } from "~/components/ui/theme";
import { helpSections } from "../state/dashboard-commands";
import { promptLabels } from "../state/run-actions";
import { type DashboardOptions, useDashboard } from "../state/use-dashboard";
import { Header, Menu, RoomFooter, RoomMain } from "./control-room";
import { DashboardDrawer } from "./dashboard-drawer";
import { BrowseSearch } from "./dashboard-search";
import { LaunchView } from "./launch";

type DashboardProps = DashboardOptions & {
  readonly toolbar?: ReactNode;
  readonly viewportHeight?: number;
  readonly viewportWidth?: number;
};

function availableHeight(
  height: number,
  toolbar: ReactNode,
  snapshot: DashboardOptions["snapshot"]
): number {
  return (
    height -
    2 -
    (toolbar === undefined ? 0 : 1) -
    (snapshot.notices?.length ?? 0)
  );
}

export function DashboardView({
  toolbar,
  viewportHeight,
  viewportWidth,
  ...options
}: DashboardProps) {
  const { onClose, onLaunch, hosted } = options;
  const terminal = useTerminalDimensions();
  const dimensions = {
    height: Math.min(viewportHeight ?? terminal.height, terminal.height),
    width: terminal.width,
  };
  const width = Math.min(viewportWidth ?? dimensions.width, dimensions.width);
  const [localRail, setLocalRail] = useState(false);
  const rail = options.workspaceRail ?? localRail;
  const onRail = options.onWorkspaceRail ?? setLocalRail;
  const bodyHeight = availableHeight(
    dimensions.height,
    toolbar,
    options.snapshot
  );
  const contentWidth = Math.max(1, width - 2);
  const ui = useDashboard({
    ...options,
    bodyHeight,
    bodyWidth: contentWidth,
    onWorkspaceRail: onRail,
    workspaceRail: rail,
  });
  const { drawer, room, snapshot, state } = ui;
  if (ui.form && onLaunch) {
    return (
      <LaunchView
        definition={ui.form}
        onCancel={ui.leaveForm}
        onClose={onClose}
        onLaunch={onLaunch}
        onStarted={ui.showRun}
      />
    );
  }
  const frame = {
    height: dimensions.height,
    room,
    ui,
    width: contentWidth,
  };
  const main = dashboardMain({
    drawer: drawer !== undefined,
    drawerDock: drawer?.dock,
    rail: ui.rail !== undefined,
    width,
  });
  const panels = (): DashboardPanels => ({
    drawer: drawer && {
      content: (
        <PanelShortcuts.Provider value={ui.footer.hints}>
          <DashboardDrawer drawer={drawer.content()} />
        </PanelShortcuts.Provider>
      ),
      dock: drawer.dock,
    },
    main: main.shown ? (
      <PanelShortcuts.Provider value={drawer ? undefined : ui.footer.hints}>
        <RoomMain
          {...frame}
          height={ui.bodyHeight}
          wide={main.wide}
          width={Math.max(1, main.width)}
        />
      </PanelShortcuts.Provider>
    ) : undefined,
    rail: ui.rail && <WorkspacesPanel compact {...ui.rail} />,
  });

  return (
    <PanelStyle.Provider value="flat">
      <DashboardLayout
        above={
          <>
            {ui.search && <BrowseSearch search={ui.search} />}
            {state.help && (
              <KeyboardHelp
                active={!ui.quit.quitting}
                sections={helpSections({
                  wizard: options.onOpenWizard !== undefined,
                })}
              />
            )}
            {(snapshot.notices ?? []).map((notice) => (
              <Text key={notice}>{notice}</Text>
            ))}
          </>
        }
        background={theme.colors.background}
        below={
          <>
            {state.prompt && (
              <PromptBar
                draft={state.draft}
                focused={!ui.quit.quitting}
                labels={promptLabels(state.prompt)}
                onInput={ui.setDraft}
                onSubmit={ui.submitPrompt}
                stacked
              />
            )}
            <WorkStatus
              busy={ui.control.busy}
              error={ui.control.error}
              label="Working…"
            />
            <WorkStatus
              busy={ui.schedule.busy}
              error={ui.schedule.error}
              label="Waiting for schedule run…"
            />
            <RoomFooter {...frame} />
            <Menu {...frame} />
            <WorkStatus
              busy={ui.starting.busy}
              error={ui.starting.error}
              label="Launching..."
            />
            {!state.help && toolbar}
            {ui.quit.quitting && (
              <QuitDialog
                hosted={hosted !== undefined}
                onCancel={ui.quit.cancel}
                onConfirm={onClose}
              />
            )}
          </>
        }
        header={<Header {...frame} />}
        panels={state.help ? undefined : panels()}
        width={width}
      />
    </PanelStyle.Provider>
  );
}
