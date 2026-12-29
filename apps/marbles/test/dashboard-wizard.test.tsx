import { act, useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import type { DispatchInfo, RunInfo } from "~/model/connection";
import type { DashboardSnapshot } from "~/model/dashboard";
import type { SetupSnapshot } from "~/setup/types";
import type { RunActions } from "~/tui/state/run-actions";
import type { HostedWorkspace } from "~/tui/state/use-dashboard";
import { wizardOpening } from "~/tui/state/wizard";
import { GuidedDashboard, type WizardHost } from "~/tui/views/guided-dashboard";
import { type WizardSetupAccess, wizardHost } from "~/tui/wizard-host";
import { FALLBACK_KNOWLEDGE } from "~/wizard/knowledge";
import { dashboardSnapshot } from "../stories/fixtures/snapshot";
import {
  ctrlC,
  flush,
  frameWith,
  mount,
  press,
  type Rendered,
  unmount,
} from "./helpers/render";
import { codexEnabled, freshSetup } from "./helpers/setup";

afterEach(unmount);

const close = () => undefined;
const FAILURE_TITLE = "Why `check-api` did not finish";
const RUN_AGAIN = "Run `check-api` again";
const SECOND_OPINION = "Ask an agent for a second opinion";
const ENABLE_CODEX = "Enable Codex";
const KNOWLEDGE = { load: () => Promise.resolve(FALLBACK_KNOWLEDGE) };
const SWEEP = [
  "j",
  "k",
  "UP",
  "DOWN",
  "y",
  "c",
  "p",
  "f",
  "SPACE",
  "TAB",
  "RETURN",
  "[",
  "]",
  "3",
  "?",
  "/",
  "q",
];

function actions(): RunActions {
  return { cancel: vi.fn(), pause: vi.fn(), resume: vi.fn(), send: vi.fn() };
}

function host(): WizardHost {
  return { effects: {}, knowledge: KNOWLEDGE };
}

function connection() {
  const dispatched: DispatchInfo = {
    kind: "workflow",
    name: "check-api",
    runId: "run-900",
    status: "queued",
  };
  const settled: RunInfo = { ...dispatched, status: "completed" };
  return {
    cancelRun: vi.fn(() => Promise.resolve(settled)),
    dispatchAgent: vi.fn(() => Promise.resolve(dispatched)),
    dispatchWorkflow: vi.fn(() => Promise.resolve(dispatched)),
    getRun: vi.fn(() => Promise.resolve(settled)),
  };
}

function hosted(state: HostedWorkspace["state"], error?: string) {
  return {
    ...(error === undefined ? {} : { error }),
    state,
    workspaces: [
      { config: null, id: "ws-foundry", root: "/repos/foundry", state },
      { config: null, id: "ws-handbook", root: "/repos/handbook", state },
    ],
  } satisfies HostedWorkspace;
}

function setupAccess(initial: SetupSnapshot = freshSetup()) {
  let stored = initial;
  let cached = initial;
  return {
    hub: {
      applyDetectedProviders: vi.fn(() => {
        stored = codexEnabled(stored);
        return Promise.resolve("Enabled Codex");
      }),
    },
    openSetup: vi.fn(),
    refresh: vi.fn(() => {
      cached = stored;
      return Promise.resolve();
    }),
    setExternal: (next: SetupSnapshot) => {
      stored = next;
    },
    setup: () => cached,
  } satisfies WizardSetupAccess & {
    setExternal: (next: SetupSnapshot) => void;
  };
}

function twoFailures(snapshot: DashboardSnapshot): DashboardSnapshot {
  return {
    ...snapshot,
    runs: snapshot.runs.map((run) =>
      run.id === "run-103"
        ? {
            ...run,
            steps: [
              ...run.steps,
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
}

function elsewhere(snapshot: DashboardSnapshot): DashboardSnapshot {
  return {
    ...snapshot,
    runs: snapshot.runs.map((run) =>
      run.id === "run-103"
        ? { ...run, workspace: { id: "ws-handbook", name: "handbook" } }
        : run
    ),
  };
}

async function commandK(ui: Rendered, query: string) {
  await act(async () => ui.mockInput.pressKey("k", { ctrl: true }));
  await flush(ui);
  await act(async () => ui.mockInput.typeText(query));
  await flush(ui);
  await press(ui, "RETURN");
}

async function choose(ui: Rendered, explanation: string) {
  for (let step = 0; step < 8; step += 1) {
    if (ui.captureCharFrame().includes(explanation)) {
      return;
    }
    await press(ui, "DOWN");
  }
  throw new Error(`No proposal explaining "${explanation}"`);
}

test("opens the Wizard over a failed run, holds the dashboard's keys, and returns to the same run", async () => {
  const runs = actions();
  const ui = await mount(
    <GuidedDashboard
      actions={runs}
      hosted={hosted("ready")}
      onClose={close}
      snapshot={dashboardSnapshot}
      wizard={host()}
    />,
    { height: 40, width: 120 }
  );
  await commandK(ui, "check-api");
  await press(ui, "]");
  await press(ui, "]");
  const before = ui.captureCharFrame();
  expect(before, "failed run details").toContain("W wizard");

  await press(ui, "W");
  const opened = await frameWith(ui, FAILURE_TITLE);
  expect(opened, "run failure").toContain(FAILURE_TITLE);
  expect(opened, "observed error").toContain("Connection refused");

  for (const key of SWEEP) {
    await press(ui, key);
  }
  await act(async () => ui.mockInput.pressKey("k", { ctrl: true }));
  await flush(ui);
  expect(ui.captureCharFrame(), "still the Wizard").toContain(FAILURE_TITLE);
  expect(
    [runs.cancel, runs.pause, runs.resume, runs.send].map(
      (action) => vi.mocked(action).mock.calls.length
    ),
    "no run action reached the dashboard"
  ).toEqual([0, 0, 0, 0]);

  await press(ui, "ESCAPE");
  expect(ui.captureCharFrame(), "back on the same run").toBe(before);
  await press(ui, "?");
  expect(ui.captureCharFrame(), "dashboard keys are live").toContain(
    "Keyboard help"
  );

  await press(ui, "W");
  expect(
    await frameWith(ui, FAILURE_TITLE),
    "help over the run asks about it"
  ).toContain(FAILURE_TITLE);
  await ctrlC(ui);
  const closed = ui.captureCharFrame();
  expect(closed, "Ctrl+C closes the Wizard").not.toContain(FAILURE_TITLE);
  expect(closed, "without asking to quit").not.toContain("Quit Marbles?");
  await ctrlC(ui);
  expect(ui.captureCharFrame(), "then quits as usual").toContain(
    "Quit Marbles?"
  );
});

test("runs an approved proposal through the workspace connection, and only for its own runs", async () => {
  const runs = actions();
  const workspace = connection();
  const access = setupAccess();
  const wizard = wizardHost(workspace, KNOWLEDGE, access);
  const ui = await mount(
    <GuidedDashboard
      actions={runs}
      hosted={hosted("ready")}
      onClose={close}
      snapshot={dashboardSnapshot}
      wizard={wizard}
    />,
    { height: 40, width: 120 }
  );
  await commandK(ui, "check-api");
  await press(ui, "W");
  const offered = await frameWith(ui, RUN_AGAIN);
  expect(offered, "rerun offered").toContain(RUN_AGAIN);
  expect(offered, "second opinion offered").toContain(SECOND_OPINION);
  await choose(ui, "Starts one new run of");
  const chosen = ui.captureCharFrame();
  await act(async () => ui.mockInput.pressKey("y", { ctrl: true }));
  await flush(ui);
  await act(async () => ui.mockInput.pressKey("k", { ctrl: true }));
  await flush(ui);
  await act(async () => ui.mockInput.pressKey("j", { ctrl: true }));
  await flush(ui);
  expect(ui.captureCharFrame(), "modified keys neither move nor approve").toBe(
    chosen
  );
  expect(
    workspace.dispatchWorkflow,
    "Ctrl+Y approves nothing"
  ).not.toHaveBeenCalled();
  await press(ui, "y");
  expect(
    await frameWith(ui, "Started check-api · run run-900"),
    "outcome"
  ).toContain("Started check-api · run run-900");
  expect(workspace.dispatchWorkflow, "dispatched once").toHaveBeenCalledWith(
    "check-api",
    {}
  );
  expect(workspace.dispatchWorkflow).toHaveBeenCalledTimes(1);
  expect(
    vi.mocked(runs.resume),
    "not a dashboard resume"
  ).not.toHaveBeenCalled();

  await unmount();
  const foreign = await mount(
    <GuidedDashboard
      hosted={hosted("ready")}
      onClose={close}
      snapshot={elsewhere(dashboardSnapshot)}
      wizard={wizard}
    />,
    { height: 40, width: 120 }
  );
  await press(foreign, "g");
  await commandK(foreign, "check-api");
  await press(foreign, "W");
  const shown = await frameWith(foreign, FAILURE_TITLE);
  expect(shown, "another workspace's run is explained").toContain(
    FAILURE_TITLE
  );
  expect(shown, "but not started from here").not.toContain(RUN_AGAIN);
  expect(shown, "nor handed to an agent").not.toContain(SECOND_OPINION);
});

test("forwards the original run input when rerunning a failed run without putting it in WizardContext", async () => {
  const input = { url: "https://api.example" };
  const snapshot: DashboardSnapshot = {
    ...dashboardSnapshot,
    runs: dashboardSnapshot.runs.map((run) =>
      run.id === "run-103" ? { ...run, input } : run
    ),
  };
  const opening = wizardOpening(
    { runId: "run-103", trigger: "run-failure" },
    { snapshot }
  );
  expect(opening.input, "kept on opening").toEqual(input);
  expect(opening.context, "kept outside WizardContext").not.toHaveProperty(
    "run.input"
  );

  const workspace = connection();
  const ui = await mount(
    <GuidedDashboard
      hosted={hosted("ready")}
      onClose={close}
      snapshot={snapshot}
      wizard={wizardHost(workspace, KNOWLEDGE, setupAccess())}
    />,
    { height: 40, width: 120 }
  );
  await commandK(ui, "check-api");
  await press(ui, "W");
  await frameWith(ui, RUN_AGAIN);
  await choose(ui, "Starts one new run of");
  await press(ui, "y");
  expect(
    await frameWith(ui, "Started check-api · run run-900"),
    "outcome"
  ).toContain("Started check-api · run run-900");
  expect(
    workspace.dispatchWorkflow,
    "dispatched with original input"
  ).toHaveBeenCalledWith("check-api", input);
});

test("detects pending approval and question prompts from the feed for suspended runs within their workspace", async () => {
  const suspendedWith = (
    mode: "approval" | "question",
    workspace = { id: "ws-foundry", name: "foundry" }
  ): DashboardSnapshot => ({
    ...dashboardSnapshot,
    feed: [
      {
        body: "Approve the deploy?",
        definition: "docs",
        id: "feed-suspend",
        input: { choices: ["approve", "reject"], mode, status: "open" },
        kind: "input",
        media: [],
        posted: "14:34",
        postedAt: "2026-09-22T14:34:00.000Z",
        run: "run-104",
        step: "write",
        title: "Approve the deploy?",
        workspace,
      },
    ],
    runs: dashboardSnapshot.runs.map((run) =>
      run.id === "run-104" ? { ...run, status: "suspended" } : run
    ),
  });

  const approvalSnapshot = suspendedWith("approval");
  const ui = await mount(
    <GuidedDashboard
      hosted={hosted("ready")}
      onClose={close}
      snapshot={approvalSnapshot}
      wizard={host()}
    />,
    { height: 40, width: 120 }
  );
  await commandK(ui, "update-documentation");
  await press(ui, "W");
  const frame = await frameWith(ui, "Answer it in Activity");
  expect(frame, "recognizes suspended approval").toContain(
    "waiting for your approval"
  );
  expect(frame, "offers answering in Activity").toContain(
    "Answer it in Activity"
  );

  const questionOpening = wizardOpening(
    { runId: "run-104", trigger: "run-blocked" },
    { snapshot: suspendedWith("question") }
  );
  expect(
    questionOpening.context,
    "recognizes suspended question"
  ).toMatchObject({
    kind: "run-blocked",
    run: { attention: "question" },
  });

  const otherWorkspaceOpening = wizardOpening(
    { runId: "run-104", trigger: "run-blocked" },
    {
      snapshot: suspendedWith("approval", {
        id: "ws-handbook",
        name: "handbook",
      }),
    }
  );
  expect(
    otherWorkspaceOpening.context,
    "ignores open prompts from another workspace"
  ).not.toHaveProperty("run.attention");
});

test("asks about the run and step the operator chose, and leaves another workspace's setup out", () => {
  const scene = {
    setup: freshSetup(),
    snapshot: twoFailures(dashboardSnapshot),
  };
  const failed = (stepId?: string) =>
    wizardOpening(
      {
        runId: "run-103",
        ...(stepId === undefined ? {} : { stepId }),
        trigger: "run-failure",
      },
      scene
    );
  expect(failed("publish")).toMatchObject({
    context: {
      run: { failedStep: { error: "Disk full", name: "Publish report" } },
    },
    controlled: true,
  });
  expect(failed()).toMatchObject({
    context: {
      run: { failedStep: { name: "Request endpoint" } },
      setup: scene.setup,
    },
  });

  const foreign = wizardOpening(
    { runId: "run-103", trigger: "run-failure" },
    { ...scene, snapshot: elsewhere(scene.snapshot) }
  );
  expect(foreign.controlled, "another workspace's run").toBe(false);
  expect(foreign.context, "without this machine's setup").not.toHaveProperty(
    "setup"
  );
});

test("refreshes an open report after a provider is enabled and approves nothing it did not show", async () => {
  const access = setupAccess();
  const ui = await mount(
    <GuidedDashboard
      hosted={hosted("failed", 'Provider "codex" is unavailable')}
      onClose={close}
      snapshot={{ ...dashboardSnapshot, runs: [] }}
      wizard={wizardHost(connection(), KNOWLEDGE, access)}
    />,
    { height: 40, width: 120 }
  );
  await commandK(ui, "wizard");
  const firstOpen = await frameWith(ui, ENABLE_CODEX);
  expect(firstOpen, "enable offered").toContain(ENABLE_CODEX);
  expect(firstOpen, "no second opinion while workspace failed").not.toContain(
    SECOND_OPINION
  );
  await press(ui, "ESCAPE");
  access.setExternal(codexEnabled(freshSetup()));
  await commandK(ui, "wizard");
  const reopened = await frameWith(ui, "Why Marbles could not load");
  expect(
    reopened,
    "setup changed elsewhere is refreshed automatically on reopening"
  ).not.toContain(ENABLE_CODEX);
  await press(ui, "ESCAPE");
  access.setExternal(freshSetup());
  await commandK(ui, "wizard");
  expect(await frameWith(ui, ENABLE_CODEX), "offered again").toContain(
    ENABLE_CODEX
  );
  await choose(ui, "Adds exactly Codex");
  await press(ui, "y");
  await frameWith(ui, "Enabled Codex");
  expect(access.hub.applyDetectedProviders).toHaveBeenCalledWith("global", [
    "codex",
  ]);
  expect(
    access.refresh,
    "setup read on opens and after enable"
  ).toHaveBeenCalledTimes(4);
  const refreshed = ui.captureCharFrame();
  expect(refreshed, "report rebuilt from the new setup").not.toContain(
    ENABLE_CODEX
  );
  expect(refreshed, "still the same question").toContain(
    "Why Marbles could not load"
  );

  await press(ui, "y");
  await press(ui, "RETURN");
  expect(access.openSetup, "nothing else approved").not.toHaveBeenCalled();
  expect(access.hub.applyDetectedProviders).toHaveBeenCalledTimes(1);
  await press(ui, "j");
  await press(ui, "k");
  await press(ui, "RETURN");
  expect(access.openSetup, "a fresh choice opens").toHaveBeenCalledWith(
    "providers"
  );
});

test("explains a workspace the daemon failed to load from Command K and help", async () => {
  const ui = await mount(
    <GuidedDashboard
      hosted={hosted("failed", "SyntaxError: Unexpected token in index.ts")}
      onClose={close}
      snapshot={{ ...dashboardSnapshot, runs: [] }}
      wizard={wizardHost(connection(), KNOWLEDGE, setupAccess())}
    />,
    { height: 40, width: 120 }
  );
  await commandK(ui, "wizard");
  const frame = await frameWith(ui, "Why Marbles could not load");
  expect(frame, "config error").toContain("Why Marbles could not load");
  expect(frame, "daemon error").toContain("Unexpected token");
  expect(frame, "workspace root").toContain("/repos/foundry");
  expect(
    frame,
    "agent second opinion omitted while workspace is failed"
  ).not.toContain(SECOND_OPINION);

  await press(ui, "ESCAPE");
  expect(ui.captureCharFrame(), "closed").not.toContain(
    "Why Marbles could not load"
  );
  await press(ui, "?");
  await press(ui, "W");
  expect(
    await frameWith(ui, "Why Marbles could not load"),
    "Shift+W from help"
  ).toContain("Unexpected token");
});

test("hands a first run to its details once the run is listed", async () => {
  const focused = vi.fn();
  let reveal = () => undefined;
  function Listing() {
    const [snapshot, setSnapshot] = useState<DashboardSnapshot>({
      ...dashboardSnapshot,
      runs: dashboardSnapshot.runs.filter((run) => run.id !== "run-103"),
    });
    reveal = () => {
      setSnapshot(dashboardSnapshot);
    };
    return (
      <GuidedDashboard
        focusRun="run-103"
        hosted={hosted("ready")}
        onClose={close}
        onFocusRun={focused}
        snapshot={snapshot}
        wizard={host()}
      />
    );
  }
  const ui = await mount(<Listing />, { height: 40, width: 120 });
  expect(focused, "waits for the run").not.toHaveBeenCalled();
  expect(ui.captureCharFrame(), "not yet").not.toContain("W wizard");

  await act(async () => reveal());
  await flush(ui);
  expect(ui.captureCharFrame(), "the started run").toContain("W wizard");
  expect(focused, "handoff consumed once").toHaveBeenCalledTimes(1);
});
