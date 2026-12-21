import type {
  ProviderSettingEntry,
  SettingsChange,
  SettingsScope,
  SettingsSnapshot,
} from "~/model/settings";
import { providerSettingEntries } from "~/model/settings";
import type { ProviderUsageState } from "~/tui/hooks/use-provider-usage";
import type { RoomModel } from "../control-room/model";
import type { RoomRow } from "../control-room/rows";
import type { ResolvedSelection } from "../dashboard-model";
import {
  type BrowserPane,
  type DashboardEvent,
  type DashboardState,
  isBrowserView,
} from "../dashboard-state";
import type { OperatingLogEntry } from "../operating-model";
import type { RunActions } from "../run-actions";
import type { AnswerState, FeedState } from "../use-feed";
import type { WizardOpener } from "../wizard";

export interface KeyPress {
  readonly ctrl?: boolean;
  readonly meta?: boolean;
  readonly name: string;
  readonly sequence: string;
  readonly shift: boolean;
  readonly super?: boolean;
}

export interface CommandContext {
  readonly actions?: RunActions;
  readonly canLaunch: boolean;
  readonly canRollSchedule?: boolean;
  readonly canSwitchWorkspace: boolean;
  readonly canToggleRail?: boolean;
  readonly feed: Pick<
    FeedState,
    | "browse"
    | "cycleScope"
    | "focus"
    | "move"
    | "open"
    | "read"
    | "resetScope"
    | "scopeCount"
  > & {
    readonly answer: Pick<
      AnswerState,
      | "cancel"
      | "choices"
      | "choose"
      | "choosing"
      | "question"
      | "start"
      | "typing"
    >;
  };
  readonly log?: OperatingLogEntry;
  readonly providerUsage?: Pick<
    ProviderUsageState,
    "move" | "refresh" | "subTab" | "toggleSubTab"
  >;
  readonly resolved: ResolvedSelection;
  readonly room: RoomModel;
  readonly runCount: number;
  readonly settings?: {
    readonly change?: (changes: SettingsChange) => Promise<void>;
    readonly current: SettingsSnapshot;
  };
  readonly snapshotWorkspaceId?: string;
  readonly state: DashboardState;
  readonly wizard?: WizardOpener;
  readonly workspaces: {
    readonly everywhere: boolean;
    readonly ids: readonly string[];
    readonly others: boolean;
  };
}

export interface CommandEffects {
  readonly act: (work: () => Promise<void>) => void;
  readonly chooseWorkspace: (id: string) => void;
  readonly launch: (definitionId: string) => void;
  readonly openItem: (item: RoomRow) => void;
  readonly openWorkspaces: () => void;
  readonly quit: () => void;
  readonly refreshInventory: () => void;
  readonly rollSchedule?: (key: string) => void;
  readonly send: (event: DashboardEvent) => void;
  readonly toggleRail?: () => void;
  readonly toggleWorkspaces: () => void;
}

export type Dashboard = CommandContext & CommandEffects;

export const SECTIONS = [
  "Control Room",
  "Anywhere",
  "Dashboard",
  "Run controls",
  "Wizard",
  "Logs",
  "Feed",
  "Settings",
  "Workspaces",
  "Typing",
  "Forms",
] as const;
export type Section = (typeof SECTIONS)[number];

export interface HintItem {
  readonly label: string;
  readonly priority?: boolean;
}

export type Capability = "wizard";

interface Described {
  readonly allowModified?: boolean;
  readonly help?: string;
  readonly key: string;
  readonly label?: string | ((context: CommandContext) => string | undefined);
  readonly lasting?: boolean;
  readonly preventDefault?: boolean;
  readonly priority?: boolean | ((context: CommandContext) => boolean);
  readonly requires?: Capability;
  readonly section: Section;
}

export interface Binding extends Described {
  readonly keys: readonly string[] | ((key: KeyPress) => boolean);
  readonly run: (dashboard: Dashboard, key: KeyPress) => void;
  readonly when: (context: CommandContext) => boolean;
}

interface Hint extends Described {
  readonly keys?: never;
  readonly run?: never;
  readonly when?: (context: CommandContext) => boolean;
}

export type Command = Binding | Hint;

export function isBinding(command: Command): command is Binding {
  return command.run !== undefined;
}

export function inMenu(context: CommandContext): boolean {
  return context.state.room.menu !== undefined;
}

export function answering(context: CommandContext): boolean {
  return (
    context.state.view === "feed" &&
    context.state.drawer === undefined &&
    context.state.picker === undefined &&
    context.feed.answer.typing
  );
}

export function writing(context: CommandContext): boolean {
  return answering(context) || context.state.prompt !== undefined;
}

export function onPicker(context: CommandContext): boolean {
  return context.state.picker !== undefined && !context.state.help;
}

export function capturesKeys(context: CommandContext): boolean {
  return (
    inMenu(context) ||
    writing(context) ||
    context.state.help ||
    context.state.searching ||
    context.state.picker !== undefined
  );
}

export function goesHome(context: CommandContext): boolean {
  return !(
    inMenu(context) ||
    writing(context) ||
    context.state.searching ||
    onPicker(context)
  );
}

export function isBrowsingList(context: CommandContext): boolean {
  return (
    context.room.browsing &&
    !context.room.detail &&
    context.state.drawer === undefined &&
    !capturesKeys(context)
  );
}

export function onDashboard(context: CommandContext): boolean {
  return (
    context.state.drawer === undefined &&
    !context.room.browsing &&
    isBrowserView(context.state.view) &&
    !context.state.breakdown &&
    !capturesKeys(context)
  );
}

export function inBreakdown(context: CommandContext): boolean {
  return (
    context.state.drawer === undefined &&
    context.state.view === "overview" &&
    context.state.breakdown &&
    !capturesKeys(context)
  );
}

export function onLogs(context: CommandContext): boolean {
  return context.state.drawer === "logs" && !capturesKeys(context);
}

export function onSettings(context: CommandContext): boolean {
  return context.state.drawer === "settings" && !capturesKeys(context);
}

export function onFeed(context: CommandContext): boolean {
  return (
    context.state.view === "feed" &&
    context.state.drawer === undefined &&
    !capturesKeys(context)
  );
}

export function inDetails(context: CommandContext): boolean {
  return onDashboard(context) && context.state.inspecting;
}

export function inList(context: CommandContext, pane?: BrowserPane): boolean {
  return (
    onDashboard(context) &&
    !context.state.inspecting &&
    (pane === undefined || context.state.focus === pane)
  );
}

export function inspectingRun(
  context: CommandContext,
  tabs?: readonly string[]
): boolean {
  return (
    inDetails(context) &&
    context.resolved.kind === "run" &&
    (tabs === undefined || tabs.includes(context.state.tab))
  );
}

export function inFacts(context: CommandContext): boolean {
  return (
    Boolean(context.state.room.facts) &&
    context.state.view === "overview" &&
    context.state.inspecting &&
    context.resolved.kind === "run" &&
    context.state.tab === "overview" &&
    context.state.drawer === undefined &&
    !capturesKeys(context)
  );
}

export function activeSettingsScope(context: CommandContext): SettingsScope {
  return context.state.settingsScope === "workspace" &&
    context.settings?.current.workspaceConfig !== undefined
    ? "workspace"
    : "global";
}

export function settingsProviderEntries(
  context: CommandContext
): readonly ProviderSettingEntry[] {
  return providerSettingEntries(context.settings?.current.providers ?? []);
}

export function openDiagnostics(
  dashboard: CommandContext & Pick<CommandEffects, "send">
): void {
  if (onLogs(dashboard)) {
    return;
  }
  const { resolved } = dashboard;
  dashboard.send(
    inDetails(dashboard) && resolved.kind === "run"
      ? { id: resolved.run.id, type: "log-run" }
      : { page: "logs", type: "room-go" }
  );
}

export function workspaceShortcut(key: KeyPress, shifted: boolean): boolean {
  const letter = key.name === "w" || key.sequence === "W";
  return letter && (key.shift || key.sequence === "W") === shifted;
}
