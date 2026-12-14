import { act } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { mainContent } from "~/tui/state/dashboard-views";
import type { HostedWorkspace } from "~/tui/state/use-dashboard";
import { DashboardView } from "~/tui/views/dashboard";
import { dashboardSnapshot } from "../stories/fixtures/snapshot";
import { flush, mount, unmount } from "./helpers/render";

vi.mock("~/tui/state/dashboard-views", async (original) => {
  const actual = await original<typeof import("~/tui/state/dashboard-views")>();
  return {
    ...actual,
    mainContent: vi.fn(actual.mainContent),
  };
});

const hosted: HostedWorkspace = {
  state: "ready",
  workspaces: [
    {
      config: "/w/foundry/.foundry/marbles",
      id: "ws-foundry",
      root: "/w/foundry",
      state: "ready",
    },
    {
      config: "/w/handbook/.foundry/marbles",
      id: "ws-handbook",
      root: "/w/handbook",
      state: "ready",
    },
  ],
};

const close = () => undefined;
const saveSettings = () => Promise.resolve();

afterEach(unmount);

async function builtAfter(key: string, width: number, enterCatalog = true) {
  const ui = await mount(
    <DashboardView
      hosted={hosted}
      onClose={close}
      onSettings={saveSettings}
      snapshot={dashboardSnapshot}
    />,
    { height: 34, width }
  );
  if (enterCatalog) {
    await act(async () => ui.mockInput.pressKey("C", { shift: true }));
    await flush(ui);
    expect(vi.mocked(mainContent)).toHaveBeenCalled();
  }
  vi.mocked(mainContent).mockClear();
  await act(async () =>
    ui.mockInput.pressKey(key, { shift: key !== key.toLowerCase() })
  );
  await flush(ui);
  return {
    built: vi.mocked(mainContent).mock.calls.length > 0,
    frame: ui.captureCharFrame(),
  };
}

test.each([
  { drawer: "diagnostics", key: "L", title: "Logs", width: 120 },
  { drawer: "diagnostics", key: "L", title: "Logs", width: 70 },
  { drawer: "settings", key: "S", title: "Settings", width: 70 },
])(
  "the $drawer drawer covering main at $width columns builds no main model",
  async ({ key, title, width }) => {
    const result = await builtAfter(key, width);
    expect(result.frame).toContain(title);
    expect(result.frame).not.toContain("1 Triggers");
    expect(result.built).toBe(false);
  }
);

test("the settings drawer docked beside main builds the main model", async () => {
  const result = await builtAfter("S", 120);
  expect(result.frame).toContain("Settings");
  expect(result.frame).toContain("1 Triggers");
  expect(result.built).toBe(true);
});

test("main with no drawer is built", async () => {
  const result = await builtAfter("u", 120, false);
  expect(result.frame).toContain("Usage");
  expect(result.built).toBe(true);
});
