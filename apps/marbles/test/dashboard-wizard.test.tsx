import { act } from "react";
import { afterEach, expect, test, vi } from "vitest";
import type { RunActions } from "~/tui/state/run-actions";
import type { HostedWorkspace } from "~/tui/state/use-dashboard";
import { GuidedDashboard, type WizardHost } from "~/tui/views/guided-dashboard";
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

afterEach(unmount);

const close = () => undefined;
const FAILURE_TITLE = "Why `check-api` did not finish";

function actions(): RunActions {
  return { cancel: vi.fn(), pause: vi.fn(), resume: vi.fn(), send: vi.fn() };
}

function host(): WizardHost {
  return {
    effects: {},
    knowledge: { load: () => Promise.resolve(FALLBACK_KNOWLEDGE) },
  };
}

function hosted(state: HostedWorkspace["state"], error?: string) {
  return {
    ...(error === undefined ? {} : { error }),
    state,
    workspaces: [
      { config: null, id: "ws-foundry", root: "/repos/foundry", state },
    ],
  } satisfies HostedWorkspace;
}

async function commandK(ui: Rendered, query: string) {
  await act(async () => ui.mockInput.pressKey("k", { ctrl: true }));
  await flush(ui);
  await act(async () => ui.mockInput.typeText(query));
  await flush(ui);
  await press(ui, "RETURN");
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
  const before = ui.captureCharFrame();
  expect(before, "failed run details").toContain("W wizard");

  await press(ui, "W");
  const opened = await frameWith(ui, FAILURE_TITLE);
  expect(opened, "run failure").toContain(FAILURE_TITLE);
  expect(opened, "observed error").toContain("Connection refused");

  for (const key of ["j", "k", "y", "c", "p", "3", "?", "/", "q"]) {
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

test("explains a workspace the daemon failed to load from Command K", async () => {
  const ui = await mount(
    <GuidedDashboard
      hosted={hosted("failed", "SyntaxError: Unexpected token in index.ts")}
      onClose={close}
      snapshot={{ ...dashboardSnapshot, runs: [] }}
      wizard={host()}
    />,
    { height: 40, width: 120 }
  );
  await commandK(ui, "wizard");
  const frame = await frameWith(ui, "Why Marbles could not load");
  expect(frame, "config error").toContain("Why Marbles could not load");
  expect(frame, "daemon error").toContain("Unexpected token");
  expect(frame, "workspace root").toContain("/repos/foundry");

  await press(ui, "ESCAPE");
  expect(ui.captureCharFrame(), "closed").not.toContain(
    "Why Marbles could not load"
  );
});

test("hands a first run straight to its details", async () => {
  const focused = vi.fn();
  const ui = await mount(
    <GuidedDashboard
      focusRun="run-103"
      hosted={hosted("ready")}
      onClose={close}
      onFocusRun={focused}
      snapshot={dashboardSnapshot}
      wizard={host()}
    />,
    { height: 40, width: 120 }
  );
  expect(ui.captureCharFrame(), "the started run").toContain("W wizard");
  expect(focused, "handoff consumed once").toHaveBeenCalledTimes(1);
});
