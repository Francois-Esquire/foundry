import { act } from "react";
import { afterEach, expect, test, vi } from "vitest";
import type { DashboardSnapshot } from "~/model/dashboard";
import type { RunActions } from "~/tui/state/run-actions";
import { DashboardView } from "~/tui/views/dashboard";
import { dashboardSnapshot } from "../stories/fixtures/snapshot";
import {
  click,
  flush,
  listedRows,
  mount,
  press,
  type Rendered,
  unmount,
} from "./helpers/render";

afterEach(unmount);

const DESTINATION_TABS = /Dashboard\s+Runs\s+Library\s+Usage\s+Diagnostics/;
const WIZARD_OR_WORKSPACES = /Ask the Wizard|Workspaces/;

const close = () => undefined;

function actions(): RunActions {
  return { cancel: vi.fn(), pause: vi.fn(), resume: vi.fn(), send: vi.fn() };
}

async function search(ui: Rendered, query: string) {
  await act(async () => ui.mockInput.pressKey("k", { ctrl: true }));
  await flush(ui);
  await act(async () => ui.mockInput.typeText(query));
  await flush(ui);
}

function triageSnapshot(): DashboardSnapshot {
  const [running, failed, complete] = dashboardSnapshot.runs;
  if (!(running && failed && complete)) {
    throw new Error("Missing run fixtures");
  }
  const queued = Array.from({ length: 15 }, (_, index) => ({
    ...complete,
    id: `run-${300 + index}`,
    name: `queued-${index}`,
    status: "queued" as const,
  }));
  const settled = Array.from({ length: 15 }, (_, index) => ({
    ...complete,
    id: `run-${400 + index}`,
    name: `nightly-${index}`,
  }));
  const superseded = {
    ...failed,
    definitionId: complete.definitionId,
    id: "run-090",
    name: "flaky-review",
    timing: { createdAt: 0, endedAt: 1, startedAt: 0 },
  };
  return {
    ...dashboardSnapshot,
    runs: [
      ...queued,
      superseded,
      running,
      ...settled,
      {
        ...complete,
        attention: "approval",
        id: "run-201",
        name: "approve-release",
        status: "running",
      },
      { ...complete, id: "run-202", name: "migrate-db", status: "paused" },
      failed,
    ],
  };
}

const hostedPair = {
  state: "ready",
  workspaces: [
    { config: null, id: "ws-foundry", root: "/foundry", state: "ready" },
    { config: null, id: "ws-handbook", root: "/handbook", state: "ready" },
  ],
} as const;

test("puts runs that need the operator ahead of healthy work and opens the Wizard from search, help and the run", async () => {
  const wizard = vi.fn();
  const ui = await mount(
    <DashboardView
      actions={actions()}
      hosted={hostedPair}
      onClose={close}
      onOpenWizard={wizard}
      snapshot={triageSnapshot()}
    />,
    { height: 40, width: 120 }
  );

  expect(ui.captureCharFrame().split("\n")[0], "header destinations").toMatch(
    DESTINATION_TABS
  );

  await press(ui, "3");
  expect(ui.captureCharFrame(), "Runs summary").toContain(
    "2 need you   1 failed   1 running   15 queued"
  );
  expect(listedRows(ui, "item").slice(0, 4), "Runs order").toEqual([
    expect.stringContaining("◆ approve-release"),
    expect.stringContaining("◆ migrate-db"),
    expect.stringContaining("× check-api"),
    expect.stringContaining("◉ update-documentation"),
  ]);

  await act(async () => ui.mockInput.pressKey("k", { ctrl: true }));
  await flush(ui);
  expect(listedRows(ui, "menu"), "empty Command K").toEqual([
    expect.stringContaining("◆ approve-release"),
    expect.stringContaining("◆ migrate-db"),
    expect.stringContaining("× check-api"),
    expect.stringContaining("◉ update-documentation"),
    expect.stringContaining("queued-0"),
    expect.stringContaining("queued-1"),
    expect.stringContaining("Dashboard"),
    expect.stringContaining("Runs"),
    expect.stringContaining("Library"),
    expect.stringContaining("Usage"),
    expect.stringContaining("Diagnostics"),
    expect.stringContaining("Workspaces"),
    expect.stringContaining("Settings"),
    expect.stringContaining("Ask the Wizard"),
  ]);

  await act(async () => ui.mockInput.typeText("cost"));
  await flush(ui);
  expect(listedRows(ui, "menu")[0], "specialized page by search").toContain(
    "Cost drivers"
  );
  await press(ui, "ESCAPE");

  await search(ui, "wizard");
  await press(ui, "RETURN");
  expect(wizard, "from Command K").toHaveBeenLastCalledWith({
    trigger: "command-k",
  });
  expect(ui.captureCharFrame(), "menu closed").not.toContain("Ask the Wizard");

  await search(ui, "check-api");
  await press(ui, "RETURN");
  expect(ui.captureCharFrame(), "failed run footer").toContain("W wizard");
  await press(ui, "W");
  const failure = {
    error: "Connection refused",
    runId: "run-103",
    stepId: "request",
    trigger: "run-failure",
    workspaceId: "ws-foundry",
  };
  expect(wizard, "from a failed run").toHaveBeenLastCalledWith(failure);

  await press(ui, "?");
  expect(ui.captureCharFrame(), "help offers the Wizard").toContain("W wizard");
  await press(ui, "W");
  expect(wizard, "from help over the failed run").toHaveBeenLastCalledWith({
    run: failure,
    trigger: "help",
  });
  expect(ui.captureCharFrame(), "help closed").not.toContain("Keyboard help");

  await click(ui, "nav:work");
  await press(ui, "RETURN");
  await press(ui, "W");
  expect(wizard, "from a run waiting for approval").toHaveBeenLastCalledWith({
    runId: "run-201",
    trigger: "run-blocked",
    workspaceId: "ws-foundry",
  });

  await search(ui, "workspaces");
  await press(ui, "RETURN");
  expect(listedRows(ui, "menu"), "Workspaces opens the scope picker").toEqual(
    expect.arrayContaining([expect.stringContaining("Global")])
  );
  await press(ui, "ESCAPE");

  await click(ui, "nav:library");
  expect(ui.captureCharFrame(), "Library from the header").toContain(
    "workflow"
  );
});

test("offers no Wizard without a host callback and keeps destinations in Command K at a narrow width", async () => {
  const ui = await mount(
    <DashboardView onClose={close} snapshot={triageSnapshot()} />,
    { height: 40, width: 80 }
  );
  expect(ui.captureCharFrame().split("\n")[0], "no header tabs").not.toContain(
    "Library"
  );
  await act(async () => ui.mockInput.pressKey("k", { ctrl: true }));
  await flush(ui);
  const rows = listedRows(ui, "menu");
  expect(rows.at(-1), "Settings closes the launchpad").toContain("Settings");
  expect(rows.join("\n"), "no Wizard or Workspaces rows").not.toMatch(
    WIZARD_OR_WORKSPACES
  );
  await press(ui, "ESCAPE");
  await search(ui, "check-api");
  await press(ui, "RETURN");
  expect(ui.captureCharFrame(), "no Wizard hint").not.toContain("W wizard");
  await press(ui, "?");
  expect(ui.captureCharFrame(), "no Wizard in help").not.toContain("W wizard");
});

test.each([
  [5, ["Dashboard"]],
  [8, ["Dashboard", "Runs"]],
  [
    12,
    ["approve-release", "Dashboard", "Runs", "Library", "Usage", "Diagnostics"],
  ],
])(
  "gives Command K's visible rows to the destinations before runs at height %i",
  async (height, visible) => {
    const ui = await mount(
      <DashboardView onClose={close} snapshot={triageSnapshot()} />,
      { height, width: 100 }
    );
    await act(async () => ui.mockInput.pressKey("k", { ctrl: true }));
    await flush(ui);
    expect(listedRows(ui, "menu").slice(0, visible.length)).toEqual(
      visible.map((title) => expect.stringContaining(title))
    );
  }
);

test("Tab walks from Diagnostics through Infrastructure and Agent coverage back to Diagnostics", async () => {
  const ui = await mount(
    <DashboardView onClose={close} snapshot={triageSnapshot()} />,
    { height: 30, width: 100 }
  );
  await press(ui, "L");
  expect(ui.captureCharFrame(), "Diagnostics hint").toContain(
    "Tab Infrastructure"
  );
  await press(ui, "TAB");
  expect(ui.captureCharFrame(), "Infrastructure").toContain(
    "Infrastructure   /"
  );
  await press(ui, "TAB");
  expect(ui.captureCharFrame(), "Agent coverage").toContain(
    "Agent coverage   /"
  );
  await press(ui, "TAB");
  expect(ui.captureCharFrame(), "back to Diagnostics").toContain(
    "Tab Infrastructure"
  );
});
