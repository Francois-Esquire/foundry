import type { DefinitionRow, TriggerRow } from "~/components/blocks/catalog";
import type { LogLine } from "~/components/blocks/logs-panel";
import type { UsageBreakdownView } from "~/components/blocks/operating-overview";
import type { SettingsView } from "~/components/blocks/settings-panel";
import type {
  WorkspaceDetails,
  WorkspaceRow,
} from "~/components/blocks/workspaces-panel";
import type { DrawerDock } from "~/components/layouts/dashboard";
import type {
  ProviderSettingAction,
  SettingsScope,
  ThemeName,
} from "~/model/settings";
import type { ProviderUsageState } from "~/tui/hooks/use-provider-usage";
import type {
  DashboardSelection,
  DashboardSnapshot,
  DefinitionSnapshot,
  TriggerSnapshot,
} from "./dashboard-model";
import {
  definitionRows,
  describeFilter,
  logLines,
  triggerRows,
} from "./dashboard-rows";
import { type DashboardState, type Pane, paneOf } from "./dashboard-state";
import type { FeedModel } from "./feed-model";
import type { InspectorModel } from "./inspector";
import type { OperatingLogEntry } from "./operating-model";

export interface SearchModel {
  readonly editing: boolean;
  readonly focused: boolean;
  readonly onInput: (value: string) => void;
  readonly onSubmit: () => void;
  readonly query: string;
  readonly scope: string;
}

export interface BrowseSearchModel {
  readonly bar: SearchModel;
  readonly filterLabel?: string;
}

interface SelectionHandlers {
  readonly onInspect: (selection: DashboardSelection) => void;
  readonly onReset: () => void;
}

interface CatalogList<R> {
  readonly active: boolean;
  readonly items: readonly R[];
  readonly searching: boolean;
}

export interface CatalogModel extends SelectionHandlers {
  readonly definitions: CatalogList<DefinitionRow<DashboardSelection>>;
  readonly selectedId?: string;
  readonly triggers: CatalogList<TriggerRow<DashboardSelection>>;
  readonly workspace: string;
}

export type MainModel =
  | { readonly feed: FeedModel; readonly kind: "feed" }
  | {
      readonly active: boolean;
      readonly kind: "providers";
      readonly providers: ProviderUsageState;
    }
  | { readonly inspector: InspectorModel; readonly kind: "details" }
  | {
      readonly active: boolean;
      readonly kind: "usage";
      readonly usage?: UsageBreakdownView;
    }
  | {
      readonly catalog: CatalogModel;
      readonly details?: InspectorModel;
      readonly kind: "catalog";
    };

interface WorkspacesModel {
  readonly current?: string;
  readonly details?: WorkspaceDetails;
  readonly onSelect: (id: string) => void;
  readonly selected: string;
  readonly workspaces: readonly WorkspaceRow[];
}

interface LogsModel {
  readonly active: boolean;
  readonly filters: DashboardState["logs"];
  readonly lines: readonly LogLine<OperatingLogEntry>[];
  readonly onSelect: (entry: OperatingLogEntry) => void;
  readonly selectedId?: string;
  readonly total: number;
}

export type DrawerContent =
  | { readonly kind: "workspaces"; readonly workspaces: WorkspacesModel }
  | {
      readonly kind: "settings";
      readonly settings: {
        readonly onProviderAction?: (action: ProviderSettingAction) => void;
        readonly onRail?: (show: boolean) => void;
        readonly onScope?: (scope: SettingsScope) => void;
        readonly onTheme?: (name: ThemeName) => void;
        readonly rail: boolean;
        readonly scope: SettingsScope;
        readonly selectedProvider: number;
        readonly settings?: SettingsView;
      };
    }
  | {
      readonly kind: "logs";
      readonly logs: LogsModel;
      readonly runId?: string;
      readonly search: SearchModel;
    };

export interface DrawerModel {
  readonly content: () => DrawerContent;
  readonly dock?: DrawerDock;
}

export type MainContent = MainModel["kind"];

export function drawerDock(
  state: Pick<DashboardState, "drawer" | "picker">
): DrawerDock | undefined {
  if (state.picker !== undefined) {
    return "left";
  }
  return state.drawer === "settings" ? "right" : undefined;
}

export function browsing(state: DashboardState): boolean {
  return (
    (state.view === "overview" || state.view === "catalog") &&
    state.drawer === undefined &&
    state.picker === undefined
  );
}

export function mainContent(
  state: DashboardState,
  wide: boolean
): MainContent | undefined {
  if (state.view === "feed") {
    return "feed";
  }
  if (state.view === "providers") {
    return "providers";
  }
  if (paneOf(state) === "details" && !(wide && state.view === "catalog")) {
    return "details";
  }
  if (state.breakdown) {
    return "usage";
  }
  return state.view === "catalog" ? "catalog" : undefined;
}

export function browseSearch(
  snapshot: DashboardSnapshot,
  state: DashboardState,
  bar: Omit<SearchModel, "query" | "scope">
): BrowseSearchModel {
  const pane = paneOf(state);
  return {
    bar: {
      ...bar,
      query: pane === "details" ? "" : state.queries[pane],
      scope: pane,
    },
    filterLabel: describeFilter(snapshot, state.filter),
  };
}

export function catalogModel(
  snapshot: DashboardSnapshot,
  state: DashboardState,
  lists: {
    readonly definitions: readonly DefinitionSnapshot[];
    readonly triggers: readonly TriggerSnapshot[];
  },
  activePane: Pane | undefined,
  handlers: SelectionHandlers
): CatalogModel {
  const definitions = definitionRows(lists.definitions, state.selected);
  const triggers = triggerRows(lists.triggers, state.selected);
  return {
    ...handlers,
    definitions: {
      active: activePane === "definition",
      items: definitions,
      searching: state.queries.definition.length > 0,
    },
    selectedId: [...triggers, ...definitions].find((row) => row.selected)?.id,
    triggers: {
      active: activePane === "trigger",
      items: triggers,
      searching: state.queries.trigger.length > 0,
    },
    workspace: snapshot.workspace,
  };
}

export function logsDrawer(
  state: DashboardState,
  logs: {
    readonly entries: readonly OperatingLogEntry[];
    readonly selected?: OperatingLogEntry;
    readonly total: number;
  },
  handlers: {
    readonly active: boolean;
    readonly onSelect: (entry: OperatingLogEntry) => void;
    readonly search: Omit<SearchModel, "query" | "scope">;
  }
): DrawerContent {
  return {
    kind: "logs",
    logs: {
      active: handlers.active,
      filters: state.logs,
      lines: logLines(logs.entries),
      onSelect: handlers.onSelect,
      selectedId: logs.selected?.id,
      total: logs.total,
    },
    runId: state.logs.runId,
    search: { ...handlers.search, query: state.logs.query, scope: "logs" },
  };
}
