import type { SettingsScope } from "~/model/settings";
import type { Navigation } from "./control-room/navigation";
import {
  type DashboardSelection,
  type DashboardSnapshot,
  type DefinitionSnapshot,
  flattenSteps,
  resolveSelection,
  runSelection,
  selectionKey,
  triggerSelection,
} from "./dashboard-model";
import {
  type CatalogSelection,
  expandedRun,
  matches,
  matchingRuns,
  type RunRow,
  runRows,
  scopedRuns,
} from "./dashboard-tree";
import {
  filterLogs,
  LOG_LEVELS,
  LOG_SOURCES,
  type LogFilter,
  type OperatingLogEntry,
  operatingLogs,
} from "./operating-model";
import type { RunPrompt } from "./run-actions";

const INSPECTOR_TABS = [
  "overview",
  "input",
  "output",
  "logs",
  "stream",
] as const;
export type InspectorTab = (typeof INSPECTOR_TABS)[number];
const BROWSER_PANES = ["trigger", "definition", "run"] as const;
export type BrowserPane = (typeof BROWSER_PANES)[number];
export type Pane = BrowserPane | "details";
type CatalogPane = Exclude<BrowserPane, "run">;
export type DashboardViewKey =
  | "overview"
  | "catalog"
  | "logs"
  | "feed"
  | "providers"
  | "settings";
type UtilityView = Extract<DashboardViewKey, "logs" | "settings">;
type PrimaryView = Exclude<DashboardViewKey, UtilityView>;
export type BrowserView = Extract<DashboardViewKey, "overview" | "catalog">;

interface LogsState extends LogFilter {
  readonly follow: boolean;
  readonly selected?: string;
}

function viewOfPane(pane: BrowserPane): BrowserView {
  return pane === "run" ? "overview" : "catalog";
}

export function isBrowserView(view: DashboardViewKey): view is BrowserView {
  return view === "overview" || view === "catalog";
}

export interface DashboardState {
  readonly breakdown: boolean;
  readonly catalogPane: CatalogPane;
  readonly configuration: boolean;
  readonly draft: string;
  readonly drawer?: UtilityView;
  readonly expanded: ReadonlySet<string>;
  readonly filter?: CatalogSelection;
  readonly focus: BrowserPane;
  readonly help: boolean;
  readonly inspecting: boolean;
  readonly launching?: string;
  readonly logs: LogsState;
  readonly picker?: string;
  readonly prompt?: RunPrompt;
  readonly queries: Readonly<Record<BrowserPane, string>>;
  readonly remembered: Readonly<
    Partial<Record<BrowserPane, DashboardSelection>>
  >;
  readonly room?: Navigation;
  readonly searching: boolean;
  readonly selected?: DashboardSelection;
  readonly settingsProvider: number;
  readonly settingsScope: SettingsScope;
  readonly tab: InspectorTab;
  readonly view: PrimaryView;
}

export type DashboardEvent =
  | { readonly type: "room"; readonly navigation: Navigation }
  | { readonly type: "view"; readonly view: DashboardViewKey }
  | { readonly type: "focus"; readonly pane: BrowserPane }
  | { readonly type: "cycle"; readonly backwards: boolean }
  | { readonly type: "select"; readonly selection: DashboardSelection }
  | { readonly type: "inspect"; readonly selection?: DashboardSelection }
  | { readonly type: "back" }
  | { readonly type: "close-utility" }
  | { readonly type: "picker"; readonly id?: string }
  | {
      readonly type: "picker-move";
      readonly by: number;
      readonly ids: readonly string[];
    }
  | { readonly type: "configuration" }
  | { readonly type: "move"; readonly by: number }
  | { readonly type: "fold"; readonly open?: boolean }
  | { readonly type: "toggle"; readonly selection: DashboardSelection }
  | { readonly type: "tab"; readonly tab: InspectorTab }
  | { readonly type: "cycle-tab"; readonly by: number }
  | { readonly type: "jump"; readonly status: "running" | "failed" }
  | { readonly type: "filter"; readonly filter: CatalogSelection }
  | { readonly type: "clear-filters" }
  | { readonly type: "search"; readonly open: boolean }
  | { readonly type: "query"; readonly value: string }
  | { readonly type: "cancel-search" }
  | { readonly type: "help"; readonly open: boolean }
  | { readonly type: "home" }
  | { readonly type: "prompt"; readonly prompt?: RunPrompt }
  | { readonly type: "prompt-target"; readonly by: number }
  | {
      readonly type: "prompt-sent";
      readonly draft: string;
      readonly prompt: RunPrompt;
    }
  | { readonly type: "draft"; readonly value: string }
  | { readonly type: "show-run"; readonly id: string }
  | { readonly type: "launch-form"; readonly id?: string }
  | { readonly type: "log-move"; readonly by: number }
  | { readonly type: "log-run"; readonly id: string }
  | { readonly type: "log-level" }
  | { readonly type: "log-source" }
  | { readonly type: "log-follow" }
  | { readonly type: "log-clear" }
  | { readonly type: "breakdown"; readonly open: boolean }
  | { readonly type: "settings-scope"; readonly scope?: SettingsScope }
  | {
      readonly type: "settings-provider";
      readonly by: number;
      readonly count: number;
    };

export function launchesDirectly(definition: DefinitionSnapshot): boolean {
  return definition.input !== undefined && definition.input.fields.length === 0;
}

export function paneOf(state: DashboardState): Pane {
  return state.inspecting ? "details" : state.focus;
}

export function visibleLists(
  state: DashboardState,
  snapshot: DashboardSnapshot
) {
  return {
    definitions: snapshot.definitions.filter((item) =>
      matches(`${item.name} ${item.kind}`, state.queries.definition)
    ),
    rows: runRows(
      matchingRuns(scopedRuns(snapshot, state.filter), state.queries.run),
      state.expanded
    ),
    triggers: snapshot.triggers.filter((item) =>
      matches(`${item.name} ${item.kind} ${item.status}`, state.queries.trigger)
    ),
  };
}

function entries(
  state: DashboardState,
  snapshot: DashboardSnapshot,
  pane: BrowserPane
): DashboardSelection[] {
  const lists = visibleLists(state, snapshot);
  if (pane === "trigger") {
    return lists.triggers.map(triggerSelection);
  }
  if (pane === "definition") {
    return lists.definitions.map(({ id }) => ({ id, kind: "definition" }));
  }
  return lists.rows.map((row) => row.selection);
}

function same(
  a: DashboardSelection | undefined,
  b: DashboardSelection | undefined
): boolean {
  return (
    a !== undefined && b !== undefined && selectionKey(a) === selectionKey(b)
  );
}

export function initialState(snapshot: DashboardSnapshot): DashboardState {
  const run =
    snapshot.runs.find((item) => item.status === "running") ?? snapshot.runs[0];
  const [trigger] = snapshot.triggers;
  const [definition] = snapshot.definitions;
  let selected: DashboardSelection | undefined;
  if (run) {
    selected = runSelection(run);
  } else if (trigger) {
    selected = triggerSelection(trigger);
  } else if (definition) {
    selected = { id: definition.id, kind: "definition" };
  }
  const focused = selected?.kind ?? "trigger";
  return {
    breakdown: false,
    catalogPane: focused === "run" ? "trigger" : focused,
    configuration: false,
    draft: "",
    expanded: new Set(run ? expandedRun(run) : []),
    focus: focused,
    help: false,
    inspecting: false,
    logs: NO_LOG_FILTERS,
    queries: { definition: "", run: "", trigger: "" },
    remembered: selected ? { [selected.kind]: selected } : {},
    searching: false,
    selected,
    settingsProvider: 0,
    settingsScope: "global",
    tab: "overview",
    view: viewOfPane(focused),
  };
}

const NO_LOG_FILTERS: LogsState = {
  follow: true,
  level: "debug",
  query: "",
  source: "all",
};

export function visibleLogs(
  state: DashboardState,
  snapshot: DashboardSnapshot
): readonly OperatingLogEntry[] {
  return filterLogs(operatingLogs(snapshot), state.logs);
}

export function selectedLog(
  state: DashboardState,
  lines: readonly OperatingLogEntry[]
): OperatingLogEntry | undefined {
  const chosen = state.logs.follow
    ? undefined
    : lines.find((line) => line.id === state.logs.selected);
  return chosen ?? lines.at(-1);
}

function moveLog(
  state: DashboardState,
  snapshot: DashboardSnapshot,
  by: number
): DashboardState {
  const lines = visibleLogs(state, snapshot);
  const current = selectedLog(state, lines);
  const index = current ? lines.indexOf(current) : lines.length - 1;
  const next = lines[Math.max(0, Math.min(lines.length - 1, index + by))];
  return next
    ? { ...state, logs: { ...state.logs, follow: false, selected: next.id } }
    : state;
}

function cycled<T>(values: readonly T[], value: T): T {
  return values[(values.indexOf(value) + 1) % values.length] ?? value;
}

function select(
  state: DashboardState,
  selection: DashboardSelection
): DashboardState {
  return {
    ...state,
    breakdown: false,
    catalogPane: selection.kind === "run" ? state.catalogPane : selection.kind,
    configuration: false,
    drawer: undefined,
    focus: selection.kind,
    inspecting: false,
    picker: undefined,
    remembered: { ...state.remembered, [selection.kind]: selection },
    selected: selection,
    view: viewOfPane(selection.kind),
  };
}

function keepVisible(
  state: DashboardState,
  snapshot: DashboardSnapshot
): DashboardState {
  const available = entries(state, snapshot, state.focus);
  if (available.some((item) => same(item, state.selected))) {
    return state;
  }
  const [first] = available;
  return first
    ? {
        ...state,
        remembered: { ...state.remembered, [first.kind]: first },
        selected: first,
      }
    : { ...state, selected: undefined };
}

export function settle(
  state: DashboardState,
  snapshot: DashboardSnapshot
): DashboardState {
  if (state.inspecting || state.selected === undefined) {
    return state;
  }
  const { kind } = resolveSelection(snapshot, state.selected);
  return kind === "gone" || kind === "none"
    ? state
    : keepVisible(state, snapshot);
}

function toggled(expanded: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(expanded);
  if (next.has(key)) {
    next.delete(key);
  } else {
    next.add(key);
  }
  return next;
}

function focus(
  state: DashboardState,
  snapshot: DashboardSnapshot,
  pane: BrowserPane
): DashboardState {
  const available = entries(state, snapshot, pane);
  const saved = state.remembered[pane];
  const value = available.find((item) => same(item, saved)) ?? available[0];
  const focused = {
    ...state,
    breakdown: false,
    catalogPane: pane === "run" ? state.catalogPane : pane,
    configuration: false,
    drawer: undefined,
    focus: pane,
    inspecting: false,
    picker: undefined,
    searching: false,
    view: viewOfPane(pane),
  };
  return value ? select(focused, value) : { ...focused, selected: undefined };
}

function move(
  state: DashboardState,
  snapshot: DashboardSnapshot,
  by: number
): DashboardState {
  if (state.inspecting) {
    return state;
  }
  const available = entries(state, snapshot, state.focus);
  const index = available.findIndex((item) => same(item, state.selected));
  const next =
    available[Math.max(0, Math.min(available.length - 1, index + by))];
  return next ? select(state, next) : state;
}

function fold(
  state: DashboardState,
  snapshot: DashboardSnapshot,
  open: boolean | undefined
): DashboardState {
  const row: RunRow | undefined = visibleLists(state, snapshot).rows.find(
    (item) => same(item.selection, state.selected)
  );
  if (!row?.branch || (open !== undefined && row.expanded === open)) {
    return state;
  }
  return {
    ...state,
    expanded: toggled(state.expanded, selectionKey(row.selection)),
  };
}

function jump(
  state: DashboardState,
  snapshot: DashboardSnapshot,
  status: "running" | "failed"
): DashboardState {
  const run = scopedRuns(snapshot, state.filter).find(
    (item) =>
      item.status === status ||
      flattenSteps(item.steps).some((entry) => entry.step.status === status) ||
      item.activities?.some((candidate) => candidate.status === status)
  );
  if (!run) {
    return state;
  }
  const step = flattenSteps(run.steps).findLast(
    (entry) => entry.step.status === status
  )?.step;
  const activity = run.activities?.findLast((item) => item.status === status);
  const selection: DashboardSelection = activity
    ? runSelection(run, {
        activityId: activity.id,
        sessionId: activity.sessionId,
      })
    : runSelection(run, step === undefined ? {} : { stepId: step.id });
  return select(
    {
      ...state,
      expanded: new Set([...state.expanded, ...expandedRun(run)]),
      queries: { ...state.queries, run: "" },
      tab: "overview",
    },
    selection
  );
}

function filter(
  state: DashboardState,
  snapshot: DashboardSnapshot,
  value: CatalogSelection
): DashboardState {
  const filtered = {
    ...state,
    filter: value,
    queries: { ...state.queries, run: "" },
  };
  const [run] = scopedRuns(snapshot, value);
  return run
    ? select(filtered, runSelection(run))
    : {
        ...filtered,
        focus: "run",
        inspecting: false,
        selected: undefined,
        view: "overview",
      };
}

function clearFacts(room?: Navigation) {
  return room && { ...room, facts: undefined };
}
function cycleTab(state: DashboardState, by: number): DashboardState {
  const count = INSPECTOR_TABS.length;
  const index = INSPECTOR_TABS.indexOf(state.tab);
  return {
    ...state,
    room: clearFacts(state.room),
    tab: INSPECTOR_TABS[(index + by + count) % count] ?? state.tab,
  };
}

function cyclePane(
  state: DashboardState,
  snapshot: DashboardSnapshot,
  backwards: boolean
): DashboardState {
  if (state.inspecting) {
    return { ...state, inspecting: false };
  }
  const count = BROWSER_PANES.length;
  const index = BROWSER_PANES.indexOf(state.focus);
  const next = BROWSER_PANES[(index + (backwards ? count - 1 : 1)) % count];
  return next ? focus(state, snapshot, next) : state;
}

const NO_QUERIES = { definition: "", run: "", trigger: "" } as const;

function showView(
  state: DashboardState,
  snapshot: DashboardSnapshot,
  view: DashboardViewKey
): DashboardState {
  if (view === "overview" || view === "catalog") {
    return focus(
      state,
      snapshot,
      view === "overview" ? "run" : state.catalogPane
    );
  }
  if (view === "logs" || view === "settings") {
    return {
      ...state,
      drawer: view,
      picker: undefined,
      searching: false,
    };
  }
  return {
    ...state,
    drawer: undefined,
    picker: undefined,
    searching: false,
    view,
  };
}

function movePicker(
  state: DashboardState,
  ids: readonly string[],
  by: number
): DashboardState {
  if (state.picker === undefined || ids.length === 0) {
    return state;
  }
  const index = ids.indexOf(state.picker);
  const next =
    index === -1
      ? ids[by < 0 ? ids.length - 1 : 0]
      : ids[(index + by + ids.length) % ids.length];
  return { ...state, picker: next ?? state.picker };
}

function setSettingsScope(
  state: DashboardState,
  scope: SettingsScope | undefined
): DashboardState {
  const nextScope: SettingsScope =
    scope ?? (state.settingsScope === "global" ? "workspace" : "global");
  return { ...state, settingsScope: nextScope };
}

function moveSettingsProvider(
  state: DashboardState,
  by: number,
  count: number
): DashboardState {
  if (count <= 0) {
    return state;
  }
  const current = Math.max(0, Math.min(count - 1, state.settingsProvider));
  const next = (((current + by) % count) + count) % count;
  return { ...state, settingsProvider: next };
}

export function reduce(
  state: DashboardState,
  event: DashboardEvent,
  snapshot: DashboardSnapshot
): DashboardState {
  switch (event.type) {
    case "room":
      return { ...state, room: event.navigation };
    case "view": {
      const next = showView(state, snapshot, event.view);
      return event.view === "logs"
        ? { ...next, logs: { ...next.logs, runId: undefined } }
        : next;
    }
    case "focus":
      return focus(state, snapshot, event.pane);
    case "cycle":
      return cyclePane(state, snapshot, event.backwards);
    case "select":
      return select(state, event.selection);
    case "inspect":
      return roomInspect(state, event);
    case "close-utility":
      return { ...state, drawer: undefined };
    case "picker":
      return { ...state, picker: event.id };
    case "picker-move":
      return movePicker(state, event.ids, event.by);
    case "configuration":
      return { ...state, configuration: !state.configuration };
    case "back":
      return { ...state, configuration: false, inspecting: false };
    case "move":
      return move(state, snapshot, event.by);
    case "fold":
      return fold(state, snapshot, event.open);
    case "toggle":
      return {
        ...state,
        expanded: toggled(state.expanded, selectionKey(event.selection)),
      };
    case "tab":
      return {
        ...state,
        inspecting: true,
        room: clearFacts(state.room),
        tab: event.tab,
      };
    case "cycle-tab":
      return cycleTab(state, event.by);
    case "jump":
      return jump(state, snapshot, event.status);
    case "filter": {
      const filtered = filter(state, snapshot, event.filter);
      return state.room ? { ...filtered, room: { page: "work" } } : filtered;
    }
    case "clear-filters":
      return { ...state, filter: undefined, queries: NO_QUERIES };
    case "search":
      return { ...state, searching: event.open };
    case "query":
      if (state.drawer === "logs") {
        return { ...state, logs: { ...state.logs, query: event.value } };
      }
      return state.inspecting
        ? state
        : keepVisible(
            {
              ...state,
              queries: { ...state.queries, [state.focus]: event.value },
            },
            snapshot
          );
    case "cancel-search":
      if (state.drawer === "logs") {
        return {
          ...state,
          logs: { ...state.logs, query: "" },
          searching: false,
        };
      }
      if (state.inspecting) {
        return { ...state, searching: false };
      }
      return keepVisible(
        {
          ...state,
          queries: { ...state.queries, [state.focus]: "" },
          searching: false,
        },
        snapshot
      );
    case "help":
      return { ...state, help: event.open };
    case "home":
      return roomHome(state, snapshot);
    case "prompt":
      return { ...state, draft: "", prompt: event.prompt };
    case "prompt-target":
      return state.prompt?.kind === "send"
        ? {
            ...state,
            prompt: {
              ...state.prompt,
              chosen:
                (state.prompt.chosen + event.by + state.prompt.targets.length) %
                state.prompt.targets.length,
            },
          }
        : state;
    case "prompt-sent":
      return state.prompt === event.prompt && state.draft === event.draft
        ? { ...state, draft: "", prompt: undefined }
        : state;
    case "draft":
      return { ...state, draft: event.value };
    case "show-run":
      return roomShowRun(state, event);
    case "launch-form":
      return { ...state, launching: event.id };
    case "log-run":
      return {
        ...showView(state, snapshot, "logs"),
        logs: {
          ...NO_LOG_FILTERS,
          level: state.logs.level,
          runId: event.id,
          source: state.logs.source,
        },
      };
    case "log-move":
      return moveLog(state, snapshot, event.by);
    case "log-level":
      return {
        ...state,
        logs: { ...state.logs, level: cycled(LOG_LEVELS, state.logs.level) },
      };
    case "log-source":
      return {
        ...state,
        logs: {
          ...state.logs,
          source: cycled(LOG_SOURCES, state.logs.source),
        },
      };
    case "log-follow":
      return {
        ...state,
        logs: { ...state.logs, follow: !state.logs.follow },
      };
    case "log-clear":
      return { ...state, logs: NO_LOG_FILTERS };
    case "breakdown":
      return event.open
        ? {
            ...state,
            breakdown: true,
            inspecting: false,
            searching: false,
            view: "overview",
          }
        : { ...state, breakdown: false };
    case "settings-scope":
      return setSettingsScope(state, event.scope);
    case "settings-provider":
      return moveSettingsProvider(state, event.by, event.count);
    default:
      return state;
  }
}

function roomInspect(
  state: DashboardState,
  event: Extract<DashboardEvent, { type: "inspect" }>
): DashboardState {
  const next = event.selection ? select(state, event.selection) : state;
  if (state.room) {
    const selection = next.selected;
    const track =
      selection?.kind === "run" && (selection.stepId || selection.activityId)
        ? selectionKey(selection)
        : state.room.track;
    return {
      ...next,
      inspecting: true,
      room: { ...state.room, facts: undefined, track },
      tab: "overview",
    };
  }
  return { ...next, inspecting: true };
}

function roomHome(
  state: DashboardState,
  snapshot: DashboardSnapshot
): DashboardState {
  if (state.room) {
    return {
      ...focus(state, snapshot, "run"),
      help: false,
      room: { page: "dashboard" },
    };
  }
  return {
    ...state,
    breakdown: false,
    configuration: false,
    drawer: undefined,
    help: false,
    inspecting: false,
    picker: undefined,
    searching: false,
    view: viewOfPane(state.focus),
  };
}

function roomShowRun(
  state: DashboardState,
  event: Extract<DashboardEvent, { type: "show-run" }>
): DashboardState {
  const launched = select(
    {
      ...state,
      expanded: new Set([
        ...state.expanded,
        selectionKey({ id: event.id, kind: "run" }),
      ]),
      filter: undefined,
      help: false,
      launching: undefined,
      queries: NO_QUERIES,
      searching: false,
      tab: "overview",
    },
    { id: event.id, kind: "run" }
  );
  return state.room
    ? { ...launched, inspecting: true, room: { page: "work" } }
    : launched;
}
