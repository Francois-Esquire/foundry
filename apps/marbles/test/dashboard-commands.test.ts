import { describe, expect, it } from "vitest";
import type { LiveWork } from "~/lib/runs/step-work";
import {
  type CommandContext,
  capturesKeys,
  type Dashboard,
  type KeyPress,
} from "~/tui/state/commands/types";
import type { InventoryState } from "~/tui/state/control-room/inventory";
import { roomModel } from "~/tui/state/control-room/model";
import {
  footer as commandFooter,
  commandFor,
  helpSections,
} from "~/tui/state/dashboard-commands";
import {
  type DashboardSnapshot,
  resolveSelection,
} from "~/tui/state/dashboard-model";
import {
  type DashboardEvent,
  type DashboardState,
  initialState,
  reduce,
} from "~/tui/state/dashboard-state";
import type { RunActions } from "~/tui/state/run-actions";
import { dashboardSnapshot } from "../stories/fixtures/snapshot";

const emptyInventory: InventoryState = {
  items: [],
  message: "",
  pageLimited: false,
  refresh: () => undefined,
  search: [],
  searchLimited: false,
  unavailable: "",
};

function footer(commandContext: CommandContext) {
  const { hints, lasting } = commandFooter(commandContext);
  return {
    hints: [hints.focus, ...hints.actions.map(({ label }) => label)].join(
      " · "
    ),
    lasting,
  };
}

function key(name: string, extra: Partial<KeyPress> = {}): KeyPress {
  return { name, sequence: name, shift: false, ...extra };
}

const noop = () => Promise.resolve();
const actions: RunActions = {
  cancel: noop,
  deleteTrigger: noop,
  pause: noop,
  resume: noop,
  send: noop,
  setTriggerEnabled: noop,
  stopActivity: noop,
};

const SEND_KEY = /\bs (steer|input|interact)\b/;

const WRITE_AGENT: LiveWork = {
  id: "work-write",
  input: "steer",
  kind: "agent",
  model: "claude-sonnet-5-5",
  provider: "claude-code",
  sessionId: "session-write",
  stepId: "write",
};

function withWork(
  work: readonly LiveWork[],
  awaiting?: readonly string[]
): DashboardSnapshot {
  return {
    ...dashboardSnapshot,
    feed: awaiting
      ? dashboardSnapshot.feed.map((entry) =>
          awaiting.includes(entry.id) ? { ...entry, step: "write" } : entry
        )
      : dashboardSnapshot.feed,
    runs: dashboardSnapshot.runs.map((run) =>
      run.id === "run-104"
        ? {
            ...run,
            steps: run.steps.map((step) =>
              step.id === "update"
                ? {
                    ...step,
                    children: step.children.map((child) =>
                      child.id === "write"
                        ? {
                            ...child,
                            ...(awaiting ? { awaiting } : {}),
                            work,
                          }
                        : child
                    ),
                  }
                : step
            ),
          }
        : run
    ),
  };
}

const onWrite: DashboardEvent = {
  selection: { id: "run-104", kind: "run", stepId: "write" },
  type: "inspect",
};

const onRun: DashboardEvent = { type: "inspect" };

interface Setup {
  readonly actions?: RunActions | null;
  readonly canLaunch?: boolean;
  readonly canSwitchWorkspace?: boolean;
  readonly choices?: readonly string[];
  readonly events?: readonly DashboardEvent[];
  readonly snapshot?: DashboardSnapshot;
  readonly typing?: boolean;
  readonly wizard?: boolean;
  readonly workspaces?: Omit<CommandContext["workspaces"], "ids">;
}

function context({
  actions: controls,
  canLaunch = true,
  canSwitchWorkspace = false,
  choices,
  events = [],
  snapshot = dashboardSnapshot,
  typing = false,
  wizard = false,
  workspaces = { everywhere: false, others: false },
}: Setup = {}) {
  const state: DashboardState = events.reduce(
    (current, event) => reduce(current, event, snapshot),
    initialState(snapshot)
  );
  const calls: unknown[][] = [];
  const record =
    (name: string) =>
    (...args: unknown[]) => {
      calls.push([name, ...args]);
    };
  const resolved = resolveSelection(snapshot, state.selected);
  const room = roomModel({
    bodyHeight: 40,
    bodyWidth: 120,
    global: workspaces.everywhere,
    inventory: emptyInventory,
    newPosts: new Set(),
    resolved,
    snapshot,
    state,
    workspaces: [],
  });
  const built: CommandContext = {
    actions: controls === null ? undefined : (controls ?? actions),
    canLaunch,
    canSwitchWorkspace,
    feed: {
      answer: {
        cancel: record("cancel-answer"),
        choices: choices ?? [],
        choose: record("choose"),
        choosing: undefined,
        question: choices ? dashboardSnapshot.feed[0] : undefined,
        start: record("start-answer"),
        typing,
      },
      browse: record("browse"),
      cycleScope: record("cycle-scope"),
      focus: "list",
      move: record("move"),
      open: record("open"),
      read: record("read"),
      resetScope: record("reset-scope"),
      scopeCount: 2,
    },
    resolved,
    room,
    runCount: snapshot.runs.length,
    snapshotWorkspaceId: snapshot.workspaceId,
    state,
    ...(wizard ? { wizard: record("wizard") } : {}),
    workspaces: { ...workspaces, ids: [] },
  };
  const dashboard: Dashboard = {
    ...built,
    act: record("act"),
    chooseWorkspace: record("choose-workspace"),
    launch: record("launch"),
    openItem: record("open-item"),
    openWorkspaces: record("switch-workspace"),
    quit: record("quit"),
    refreshInventory: record("refresh-inventory"),
    send: (event: DashboardEvent) => calls.push(["send", event]),
    toggleWorkspaces: record("toggle-workspaces"),
  };
  function press(pressed: KeyPress) {
    const command = commandFor(pressed, built);
    command?.run(dashboard, pressed);
    return command ? calls.splice(0) : undefined;
  }
  return { context: built, press };
}

const paused: DashboardSnapshot = {
  ...dashboardSnapshot,
  runs: dashboardSnapshot.runs.map((run) =>
    run.id === "run-104" ? { ...run, status: "suspended" } : run
  ),
};

describe("another workspace's runs and triggers", () => {
  const elsewhere = { id: "ws-docs", name: "docs" };
  const shown: DashboardSnapshot = {
    ...dashboardSnapshot,
    runs: dashboardSnapshot.runs.map((run) =>
      run.status === "running" ? { ...run, workspace: elsewhere } : run
    ),
    triggers: dashboardSnapshot.triggers.map((trigger) => ({
      ...trigger,
      managed: true,
      workspace: elsewhere,
    })),
  };

  it("are shown with no control", () => {
    const running = shown.runs.find((run) => run.status === "running");
    const { context: built, press } = context({
      events: [
        {
          selection: {
            id: running?.id ?? "",
            kind: "run",
            workspace: elsewhere.id,
          },
          type: "inspect",
        },
      ],
      snapshot: shown,
    });
    expect(footer(built).hints).not.toContain("k cancel");
    expect(footer(built).hints).not.toContain("p pause");
    for (const name of ["s", "p", "k"]) {
      expect(press(key(name))).toBeUndefined();
    }
    const [trigger] = shown.triggers;
    const onTrigger = context({
      events: [
        {
          selection: { id: trigger?.id ?? "", kind: "trigger" },
          type: "select",
        },
      ],
      snapshot: shown,
    });
    expect(footer(onTrigger.context).hints).not.toContain("delete trigger");
    expect(onTrigger.press(key("k"))).toBeUndefined();
  });

  it("are toggled into the lists with g, once there are any", () => {
    const catalog = [{ pane: "definition", type: "focus" }] as const;
    expect(footer(context({ events: catalog }).context).hints).not.toContain(
      "g all workspaces"
    );
    const some = context({
      events: catalog,
      workspaces: { everywhere: false, others: true },
    });
    expect(footer(some.context).hints).toContain("g all workspaces");
    expect(some.press(key("g"))).toEqual([["toggle-workspaces"]]);
    const all = context({
      events: catalog,
      workspaces: { everywhere: true, others: true },
    });
    expect(footer(all.context).hints).toContain("g this workspace");
    expect(
      context({ workspaces: { everywhere: false, others: true } }).press(
        key("g")
      )
    ).toEqual([["toggle-workspaces"]]);
  });
});

describe("run controls follow the target's status", () => {
  it("offers steer, pause, and cancel on a running run", () => {
    const { context: built, press } = context({ events: [onRun] });
    expect(footer(built).hints).toContain("s steer · p pause · k cancel");
    expect(press(key("p"))).toEqual([["act", expect.any(Function)]]);
    expect(press(key("s"))).toEqual([
      [
        "send",
        {
          prompt: {
            chosen: 0,
            kind: "send",
            runId: "run-104",
            targets: [WRITE_AGENT],
          },
          type: "prompt",
        },
      ],
    ]);
  });

  it("offers resume and cancel, not steer, on a paused run", () => {
    const { context: built, press } = context({
      events: [onRun],
      snapshot: paused,
    });
    expect(footer(built).hints).toContain("p resume · k cancel");
    expect(footer(built).hints).not.toContain("steer");
    expect(press(key("s"))).toBeUndefined();
    expect(press(key("p"))).toEqual([
      [
        "send",
        {
          prompt: { kind: "resume", runId: "run-104", stepId: "docs" },
          type: "prompt",
        },
      ],
    ]);
  });

  it("offers nothing on a settled run", () => {
    const { context: built, press } = context({
      events: [{ selection: { id: "run-103", kind: "run" }, type: "inspect" }],
    });
    for (const label of ["steer", "pause", "resume", "cancel"]) {
      expect(footer(built).hints).not.toContain(label);
    }
    for (const name of ["s", "p", "k"]) {
      expect(press(key(name))).toBeUndefined();
    }
  });

  it("targets the selected step by its own status", () => {
    const { context: built, press } = context({
      events: [{ status: "running", type: "jump" }, { type: "inspect" }],
    });
    expect(footer(built).hints).toContain("s steer · p pause");
    expect(press(key("k"))).toEqual([["act", expect.any(Function)]]);
    const finished = context({
      events: [
        {
          selection: { id: "run-104", kind: "run", stepId: "find" },
          type: "inspect",
        },
      ],
    });
    expect(footer(finished.context).hints).toContain("k cancel");
    expect(footer(finished.context).hints).not.toContain("p pause");
  });

  it("offers no controls without host actions", () => {
    const { context: built, press } = context({
      actions: null,
      events: [onRun],
    });
    expect(footer(built).hints).not.toContain("k cancel");
    expect(press(key("k"))).toBeUndefined();
  });

  it("names managed trigger controls by the trigger's state", () => {
    const managed: DashboardSnapshot = {
      ...dashboardSnapshot,
      triggers: [
        {
          description: "Agent work",
          id: "agent",
          kind: "schedule",
          managed: true,
          name: "agent",
          status: "paused",
          targetId: "docs",
        },
      ],
    };
    const { context: built } = context({
      events: [{ pane: "trigger", type: "focus" }],
      snapshot: managed,
    });
    expect(footer(built).hints).toContain("p resume · k delete trigger");
    const plain = context({ events: [{ pane: "trigger", type: "focus" }] });
    expect(footer(plain.context).hints).not.toContain("delete trigger");
  });
});

describe("live work in the selected step", () => {
  const COMMAND: LiveWork = {
    command: "npm test",
    id: "work-test",
    input: "stdin",
    kind: "command",
    stepId: "write",
  };

  it("offers no steer on a running step with nothing live in it", () => {
    const { context: built, press } = context({
      events: [onWrite],
      snapshot: withWork([]),
    });
    expect(footer(built).hints).toContain("p pause");
    expect(footer(built).hints).not.toMatch(SEND_KEY);
    expect(press(key("s"))).toBeUndefined();
  });

  it("names terminal input for a command, apart from agent steering", () => {
    const { context: built, press } = context({
      events: [onWrite],
      snapshot: withWork([COMMAND]),
    });
    expect(footer(built).hints).toContain("s input · p pause");
    expect(press(key("s"))).toEqual([
      [
        "send",
        {
          prompt: {
            chosen: 0,
            kind: "send",
            runId: "run-104",
            targets: [COMMAND],
          },
          type: "prompt",
        },
      ],
    ]);
  });

  it("leaves out work that takes no input", () => {
    const { context: built } = context({
      events: [onWrite],
      snapshot: withWork([{ ...COMMAND, input: "none" }]),
    });
    expect(footer(built).hints).not.toMatch(SEND_KEY);
  });

  it("asks which target when a step holds several, and Tab moves between them", () => {
    const snapshot = withWork([WRITE_AGENT, COMMAND]);
    const { context: built, press } = context({ events: [onWrite], snapshot });
    expect(footer(built).hints).toContain("s interact");
    const opened = press(key("s"));
    const prompt = {
      chosen: undefined,
      kind: "send",
      runId: "run-104",
      targets: [WRITE_AGENT, COMMAND],
    } as const;
    expect(opened).toEqual([["send", { prompt, type: "prompt" }]]);
    const typing = context({
      events: [onWrite, { prompt, type: "prompt" }],
      snapshot,
    });
    expect(footer(typing.context).hints).toBe(
      "select target · Tab next · Enter send · Esc cancel"
    );
    expect(typing.press(key("tab"))).toEqual([
      ["send", { by: 1, type: "prompt-target" }],
    ]);
    const first = context({
      events: [
        onWrite,
        { prompt, type: "prompt" },
        { by: 1, type: "prompt-target" },
      ],
      snapshot,
    });
    expect(first.context.state.prompt).toMatchObject({ chosen: 0 });
    expect(footer(first.context).hints).toBe(
      "steer 1/2 · Tab next · Enter send · Esc cancel"
    );
    const second = context({
      events: [
        onWrite,
        { prompt, type: "prompt" },
        { by: 1, type: "prompt-target" },
        { by: 1, type: "prompt-target" },
      ],
      snapshot,
    });
    expect(second.context.state.prompt).toMatchObject({ chosen: 1 });
    expect(footer(second.context).hints).toBe(
      "input 2/2 · Tab next · Enter send · Esc cancel"
    );
  });

  it("collects the live work of the steps under the selection", () => {
    const { context: built } = context({
      events: [onRun],
      snapshot: withWork([COMMAND]),
    });
    expect(footer(built).hints).toContain("s input");
  });

  it("opens the Feed on the step's waiting question", () => {
    const { context: built, press } = context({
      events: [onWrite],
      snapshot: withWork([WRITE_AGENT], ["feed-merge"]),
    });
    expect(footer(built).hints).toContain("i answer");
    expect(press(key("i"))).toEqual([
      ["send", { type: "room-open-feed-origin" }],
      ["open", "feed-merge"],
    ]);
    const quiet = context({ events: [onWrite], snapshot: withWork([]) });
    expect(footer(quiet.context).hints).not.toContain("i answer");
  });
});

describe("footer", () => {
  it("lists Control Room browsing hints on the dashboard", () => {
    const { context: built } = context({ canSwitchWorkspace: true });
    expect(footer(built)).toEqual({
      hints:
        "run · w Workspaces · ↑↓ select · ↵ open · Tab In progress · ←→ filter · Space expand · r run",
      lasting: "? help · q / Ctrl+C quit",
    });
  });

  it("names the pane, then its keys, with the lasting keys on their own line", () => {
    const { context: built } = context({
      events: [{ pane: "definition", type: "focus" }],
    });
    expect(footer(built)).toEqual({
      hints:
        "definition · Tab focus · l launch · f filter runs · a active · e failed · Esc back · Enter details · ↑↓ select · / search",
      lasting: "? help · q / Ctrl+C quit",
    });
  });

  it("describes details by tab and drops what the selection cannot do", () => {
    const logs = context({
      events: [
        { status: "running", type: "jump" },
        { tab: "logs", type: "tab" },
      ],
    });
    expect(footer(logs.context).hints).toBe(
      "details · [ ] details · s steer · p pause · k cancel · b run · a active · e failed · Esc back · ←→ tabs · ↑↓ scroll · f follow"
    );
    expect(footer(logs.context).lasting).toBe("? help · q / Ctrl+C quit");
    const input = context({ events: [{ tab: "input", type: "tab" }] });
    expect(footer(input.context).hints).toContain(
      "↑↓ browse · Space fold JSON"
    );
    expect(footer(input.context).hints).not.toContain("b run");
  });

  it("shows only the text field's keys while one is open", () => {
    const search = context({ events: [{ open: true, type: "search" }] });
    expect(footer(search.context)).toEqual({
      hints: "Type to search · Enter apply · Esc clear",
      lasting: "Ctrl+C quit",
    });
    const prompt = context({
      events: [
        {
          prompt: {
            chosen: 0,
            kind: "send",
            runId: "run-104",
            targets: [WRITE_AGENT],
          },
          type: "prompt",
        },
      ],
    });
    expect(footer(prompt.context).hints).toBe(
      "steer · Enter send · Esc cancel"
    );
  });

  it("lists the feed's keys on the Feed tab", () => {
    const { context: built } = context({
      choices: ["merge", "hold"],
      events: [{ type: "view", view: "feed" }],
    });
    expect(footer(built)).toEqual({
      hints:
        "entries · ↑↓ select · Enter read · 1-2 answer · w feed scope · x all",
      lasting: "? help · q / Ctrl+C quit",
    });
  });
});

describe("key dispatch", () => {
  it("switches workspaces only where the Marbles process hosts more than one", () => {
    expect(context().press(key("w"))).toBeUndefined();
    const hosted = context({ canSwitchWorkspace: true });
    expect(hosted.press(key("w"))).toEqual([
      [
        "send",
        {
          cursor: dashboardSnapshot.workspaceId,
          scopes: true,
          type: "room-menu-open",
        },
      ],
    ]);
    const feed = context({
      canSwitchWorkspace: true,
      events: [{ type: "view", view: "feed" }],
    });
    expect(feed.press(key("w"))).toEqual([
      [
        "send",
        {
          cursor: dashboardSnapshot.workspaceId,
          scopes: true,
          type: "room-menu-open",
        },
      ],
    ]);
    expect(feed.press(key("W"))).toEqual([["cycle-scope"]]);
    expect(feed.press(key("w", { shift: true }))).toEqual([["cycle-scope"]]);
  });

  it("lets text fields and overlays keep their keys", () => {
    const search = context({ events: [{ open: true, type: "search" }] });
    expect(capturesKeys(search.context)).toBe(true);
    expect(search.press(key("q"))).toBeUndefined();
    expect(search.press(key("h"))).toBeUndefined();
    expect(search.press(key("escape"))).toEqual([
      ["send", { type: "cancel-search" }],
    ]);
    const typing = context({
      choices: [],
      events: [{ type: "view", view: "feed" }],
      typing: true,
    });
    expect(typing.press(key("q"))).toBeUndefined();
    expect(typing.press(key("escape"))).toEqual([["cancel-answer"]]);
  });

  it("keeps quit and home working over help, and closes help with Esc or ?", () => {
    const help = context({ events: [{ open: true, type: "help" }] });
    expect(help.press(key("q"))).toEqual([["quit"]]);
    expect(help.press(key("h"))).toEqual([["send", { type: "home" }]]);
    expect(help.press(key("?"))).toEqual([
      ["send", { open: false, type: "help" }],
    ]);
    expect(help.press(key("a"))).toBeUndefined();
  });

  it("reads Shift+F as Activity before f filters runs", () => {
    const catalog = context({
      events: [{ pane: "definition", type: "focus" }],
    });
    expect(catalog.press(key("f", { sequence: "F", shift: true }))).toEqual([
      ["send", { page: "activity", type: "room-go" }],
    ]);
    expect(catalog.press(key("f"))).toEqual([
      ["send", { filter: { id: "docs", kind: "definition" }, type: "filter" }],
    ]);
  });

  it("answers by number on the Feed tab and leaves numbers to panes on the dashboard", () => {
    const feed = context({
      choices: ["merge", "hold"],
      events: [{ type: "view", view: "feed" }],
    });
    expect(feed.press(key("2"))).toEqual([["choose", "hold"]]);
    expect(feed.press(key("9"))).toEqual([]);
    const dashboard = context({ choices: ["merge", "hold"] });
    expect(dashboard.press(key("2"))).toEqual([
      ["send", { pane: "definition", type: "focus" }],
    ]);
  });

  it("opens Control Room menu on Ctrl+K and leaves plain-letter bindings alone while Ctrl or Meta is held", () => {
    const run = context({ events: [onRun] });
    expect(run.press(key("k", { ctrl: true }))).toEqual([
      ["send", { type: "room-menu-open" }],
    ]);
    expect(run.press(key("k", { meta: true }))).toEqual([
      ["send", { type: "room-menu-open" }],
    ]);
    expect(run.press(key("k"))).toEqual([["act", expect.any(Function)]]);
    const catalog = context({
      events: [{ pane: "definition", type: "focus" }],
    });
    expect(
      catalog.press(key("f", { ctrl: true, sequence: "F", shift: true }))
    ).toBeUndefined();
    expect(catalog.press(key("f", { meta: true }))).toBeUndefined();
    expect(catalog.press(key("f", { sequence: "F", shift: true }))).toEqual([
      ["send", { page: "activity", type: "room-go" }],
    ]);
  });

  it("launches a definition only when the host can", () => {
    const events = [{ pane: "definition", type: "focus" }] as const;
    expect(context({ events }).press(key("l"))).toEqual([["launch", "docs"]]);
    expect(
      context({ canLaunch: false, events }).press(key("l"))
    ).toBeUndefined();
  });
});

describe("keyboard help", () => {
  it("documents every section from the table", () => {
    const sections = helpSections();
    expect(sections.map((section) => section.title)).toEqual([
      "Control Room",
      "Anywhere",
      "Dashboard",
      "Run controls",
      "Logs",
      "Feed",
      "Settings",
      "Workspaces",
      "Typing",
      "Forms",
    ]);
    for (const section of sections) {
      expect(section.items.length).toBeGreaterThan(0);
      const keys = section.items.map((item) => item.key);
      expect(new Set(keys).size).toBe(keys.length);
    }
    expect(
      sections.find(({ title }) => title === "Dashboard")?.items
    ).toContainEqual({
      key: "v on a trigger",
      value: "Show or hide the selected trigger's configuration",
    });
    expect(
      helpSections(["wizard"]).find(({ title }) => title === "Wizard")?.items
    ).toEqual([
      {
        key: "Shift+W",
        value:
          "Ask the Wizard; from a failed or blocked run it starts with that run",
      },
    ]);
  });
});

describe("the Wizard on a failed run", () => {
  const failing: DashboardSnapshot = {
    ...dashboardSnapshot,
    runs: dashboardSnapshot.runs.map((run) =>
      run.id === "run-103"
        ? {
            ...run,
            steps: [
              ...run.steps,
              {
                children: [],
                id: "notify",
                name: "Notify",
                status: "complete",
              },
              {
                children: [],
                error: "Disk full",
                id: "publish",
                name: "Publish report",
                status: "failed",
              },
            ],
          }
        : run
    ),
  };
  const nonKittyShiftW = key("w", { sequence: "W" });

  it("takes Shift+W from a terminal that reports only the capital letter", () => {
    const { press } = context({
      canSwitchWorkspace: true,
      events: [{ selection: { id: "run-103", kind: "run" }, type: "inspect" }],
      snapshot: failing,
      wizard: true,
    });
    expect(press(nonKittyShiftW)).toEqual([
      [
        "wizard",
        {
          runId: "run-103",
          stepId: "request",
          trigger: "run-failure",
          workspaceId: "ws-foundry",
        },
      ],
    ]);
  });

  it.each([
    ["notify", "request"],
    ["publish", "publish"],
  ])("asks about the failed step when %s is selected", (selected, asked) => {
    const { press } = context({
      events: [
        {
          selection: { id: "run-103", kind: "run", stepId: selected },
          type: "inspect",
        },
      ],
      snapshot: failing,
      wizard: true,
    });
    expect(press(key("w", { shift: true }))).toEqual([
      ["wizard", expect.objectContaining({ stepId: asked })],
    ]);
  });

  it("leaves plain w to the workspace switcher", () => {
    const { press } = context({
      canSwitchWorkspace: true,
      events: [{ selection: { id: "run-103", kind: "run" }, type: "inspect" }],
      snapshot: failing,
      wizard: true,
    });
    expect(press(key("w"))).toEqual([
      [
        "send",
        expect.objectContaining({ scopes: true, type: "room-menu-open" }),
      ],
    ]);
  });
});
