import { RGBA } from "@opentui/core";
import { act, useCallback, useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import type { DashboardSnapshot } from "~/model/dashboard";
import { clientInventory } from "~/tui/client-inventory";
import type {
  InventoryItem,
  InventoryKind,
  InventoryLoader,
  InventoryLoadOptions,
} from "~/tui/state/control-room/inventory";
import type { RunActions } from "~/tui/state/run-actions";
import type { AnswerHandler } from "~/tui/state/use-feed";
import { applyTheme, terminalTheme } from "~/tui/theme";
import { DashboardView } from "~/tui/views/dashboard";
import { sampleReport } from "../stories/fixtures/provider-usage";
import { dashboardSnapshot } from "../stories/fixtures/snapshot";
import {
  flush,
  frameWith,
  mount,
  press,
  type Rendered,
  unmount,
} from "./helpers/render";

afterEach(unmount);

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

const artifact: InventoryItem = {
  artifactType: "report",
  description: "Release notes",
  id: "a1",
  kind: "Artifact",
  status: "ready",
  title: "report.md",
  workspace: "ws-foundry",
};

test.each([
  [36, 15],
  [82, 19],
])(
  "scrolls a wrapped approval at %i×%i until the pane fits it",
  async (width, height) => {
    const snapshot = {
      ...dashboardSnapshot,
      feed: dashboardSnapshot.feed.map((post) =>
        post.id === "feed-merge"
          ? {
              ...post,
              body: `Begin review. ${"Review each change carefully. ".repeat(7)}Reviewed.`,
            }
          : post
      ),
    };
    const ui = await mount(
      <DashboardView onClose={close} snapshot={snapshot} />,
      { height, width }
    );
    await press(ui, " ");
    expect(ui.captureCharFrame()).toContain("Begin review");
    expect(ui.captureCharFrame()).not.toContain("hold");
    for (let i = 0; i < 10; i += 1) {
      await press(ui, "ARROW_DOWN");
    }
    const bottom = ui.captureCharFrame();
    expect(bottom).toContain("Reviewed.");
    expect(bottom).toContain("hold");
    expect(bottom).toContain("↑↓ scroll");
    await act(async () => ui.renderer.resize(76, height));
    await flush(ui);
    const wide = ui.captureCharFrame();
    expect(wide).toContain("Begin review");
    expect(wide).toContain("hold");
    expect(wide).toContain("↑↓ select");
    await press(ui, "ARROW_DOWN");
    expect(ui.captureCharFrame()).toContain("Space expand");
  }
);

test("scrolls a compact Activity preview with arrows and restores scroll after closing search", async () => {
  const snapshot = {
    ...dashboardSnapshot,
    feed: dashboardSnapshot.feed.map((post) => ({
      ...post,
      body: "Start here\nTwo\nThree\nFour\nFive\nSix\nSeven\nLast line",
    })),
  };
  const ui = await mount(
    <DashboardView onClose={close} snapshot={snapshot} />,
    { height: 10, width: 58 }
  );
  await press(ui, " ");
  expect(ui.captureCharFrame()).toContain("↑↓ scroll");
  expect(ui.captureCharFrame()).toContain("Start here");
  expect(ui.captureCharFrame()).not.toContain("Last line");
  await press(ui, "ARROW_DOWN");
  const scrolled = ui.captureCharFrame();
  expect(scrolled).not.toContain("Start here");
  await search(ui, "runs");
  expect(ui.captureCharFrame()).toContain("Esc close");
  await press(ui, "ESCAPE");
  expect(ui.captureCharFrame()).toBe(scrolled);
  for (let i = 0; i < 6; i += 1) {
    await press(ui, "ARROW_DOWN");
  }
  expect(ui.captureCharFrame()).toContain("Last line");
  for (let i = 0; i < 6; i += 1) {
    await press(ui, "ARROW_UP");
  }
  expect(ui.captureCharFrame()).toContain("Start here");
  await press(ui, " ");
  expect(ui.captureCharFrame()).toContain("Merge the docs update?");
  await press(ui, "ARROW_DOWN");
  await press(ui, " ");
  await press(ui, "ESCAPE");
  expect(ui.captureCharFrame()).toContain("Codebase summary");
});

test.each([11, 19])(
  "keeps expanded Activity scrollable after a run error at %i rows",
  async (height) => {
    const pause = vi.fn(async () => {
      throw new Error("Pause rejected");
    });
    const snapshot = {
      ...dashboardSnapshot,
      feed: dashboardSnapshot.feed.map((post) => ({
        ...post,
        body: "First line\nTwo\nThree\nFour\nFive\nSix\nSeven\nEight\nLast line",
      })),
    };
    const ui = await mount(
      <DashboardView
        actions={{ ...actions(), pause }}
        onClose={close}
        snapshot={snapshot}
      />,
      { height, width: 76 }
    );
    await press(ui, "TAB");
    await press(ui, "RETURN");
    await press(ui, "p");
    await press(ui, "h");
    await press(ui, " ");
    const expanded = ui.captureCharFrame();
    expect(expanded).toContain("Pause rejected");
    expect(expanded).toContain("First line");
    expect(expanded).toContain("↑↓ scroll");
    for (let i = 0; i < 9; i += 1) {
      await press(ui, "ARROW_DOWN");
    }
    expect(ui.captureCharFrame()).toContain("Last line");
  }
);

test("stops session pagination when the sandbox refresh fails", async () => {
  const pending = Promise.withResolvers<void>();
  const cursors: number[] = [];
  const command = vi.fn();
  command.mockImplementation(async (method: string) =>
    method === "workspaces.describe" ? { agents: [] } : { items: [] }
  );
  const ui = await mount(
    <DashboardView
      inventory={clientInventory({ command }, "ws-foundry")}
      onClose={close}
      snapshot={dashboardSnapshot}
    />
  );
  await search(ui, "infrastructure");
  await press(ui, "RETURN");
  command.mockImplementation(
    async (method: string, input: { cursor?: number }) => {
      if (method === "sandboxes.list") {
        throw new Error("Sandbox offline");
      }
      if (method === "sessions.list") {
        cursors.push(input.cursor ?? 0);
        if (!input.cursor) {
          await pending.promise;
          return { items: [], nextCursor: 1 };
        }
      }
      return { items: [] };
    }
  );
  await press(ui, "r");
  expect(await frameWith(ui, "Sandbox offline")).toContain("Infrastructure");
  expect(cursors).toEqual([0]);
  await act(async () => pending.resolve());
  await flush(ui);
  expect(cursors).toEqual([0]);
  expect(ui.captureCharFrame()).toContain("Sandbox offline");
});

test("retries a failed search on page entry without retrying a failed page in a loop", async () => {
  const modes: boolean[] = [];
  const inventory: InventoryLoader = async (
    kind: InventoryKind,
    _signal: AbortSignal,
    options?: InventoryLoadOptions
  ) => {
    if (kind !== "artifacts") {
      return { items: [], limited: false };
    }
    const searchOnly = options?.searchOnly ?? false;
    modes.push(searchOnly);
    if (searchOnly || modes.length > 2) {
      throw new Error("offline");
    }
    return { items: [artifact], limited: false };
  };
  const ui = await mount(
    <DashboardView
      inventory={inventory}
      onClose={close}
      snapshot={dashboardSnapshot}
    />
  );
  await search(ui, "artifacts");
  await press(ui, "RETURN");
  expect(modes).toEqual([true, false]);
  expect(ui.captureCharFrame()).toContain("report.md");
  await press(ui, "r");
  await flush(ui);
  expect(modes).toEqual([true, false, false]);
  expect(ui.captureCharFrame()).toContain("Refresh failed");
});

test("short resource pages keep cached rows and surface a failed refresh until recovery", async () => {
  const loadArtifacts = vi.fn(async () => ({
    items: [artifact] as readonly InventoryItem[],
    limited: false,
  }));
  const inventory: InventoryLoader = async (kind: InventoryKind) =>
    kind === "artifacts"
      ? await loadArtifacts()
      : { items: [], limited: false };
  const ui = await mount(
    <DashboardView
      inventory={inventory}
      onClose={close}
      snapshot={dashboardSnapshot}
    />,
    { height: 10, width: 58 }
  );
  await search(ui, "artifacts");
  await press(ui, "RETURN");
  expect(ui.captureCharFrame()).toContain("report.md");
  loadArtifacts.mockRejectedValueOnce(new Error("disconnected"));
  await press(ui, "r");
  expect(ui.captureCharFrame()).toContain("report.md");
  expect(ui.captureCharFrame()).toContain("Refresh failed · disconnected");
  await press(ui, "r");
  expect(ui.captureCharFrame()).not.toContain("Refresh failed");
});

test("respects the selected palette even when it shares the old dark background", async () => {
  applyTheme("gruvbox");
  try {
    const ui = await mount(
      <DashboardView onClose={close} snapshot={dashboardSnapshot} />
    );
    const { colors } = terminalTheme("gruvbox");
    const logo = ui
      .captureSpans()
      .lines[0]?.spans.find((span) => span.text.includes("marbles"));
    expect(logo?.bg.toInts()).toEqual(RGBA.fromHex(colors.background).toInts());
    expect(logo?.fg.toInts()).toEqual(RGBA.fromHex(colors.accent).toInts());
  } finally {
    applyTheme("dark");
  }
});

test("keeps account limits readable at 48 columns", async () => {
  const report = () => Promise.resolve(sampleReport);
  const ui = await mount(
    <DashboardView
      onClose={close}
      onProviderUsage={report}
      snapshot={dashboardSnapshot}
    />,
    { height: 24, width: 48 }
  );
  await search(ui, "accounts");
  await press(ui, "RETURN");
  const frame = await frameWith(ui, "Hourly");
  expect(frame).toContain("Hourly");
  expect(frame).toContain("Weekly");
  expect(frame).not.toContain("Model List Prices");
});

test("links equal run IDs across workspaces by post owner when opening linked runs", async () => {
  const [run] = dashboardSnapshot.runs;
  const [post] = dashboardSnapshot.feed;
  if (!(run && post)) {
    throw new Error("Missing run or post");
  }
  const second = { id: "second", name: "Second" };
  const snapshot: DashboardSnapshot = {
    ...dashboardSnapshot,
    feed: [
      {
        ...post,
        id: "post-foundry",
        postedAt: "2026-09-22T14:35:00.000Z",
        title: "Post in foundry",
        workspace: post.workspace,
      },
      {
        ...post,
        id: "post-second",
        postedAt: "2026-09-22T14:34:00.000Z",
        title: "Post in Second",
        workspace: second,
      },
    ],
    runs: [
      {
        ...run,
        name: "foundry-docs",
        status: "running",
      },
      {
        ...run,
        name: "second-docs",
        status: "running",
        workspace: second,
      },
    ],
  };
  const ui = await mount(
    <DashboardView actions={actions()} onClose={close} snapshot={snapshot} />
  );
  await press(ui, "g");
  expect(ui.captureCharFrame(), "global Activity shows both posts").toContain(
    "Post in Second"
  );

  await press(ui, "r");
  expect(
    ui.captureCharFrame(),
    "first post links to local foundry run"
  ).toContain("foundry-docs");
  expect(
    ui.captureCharFrame(),
    "local run does not show Switch to Second"
  ).not.toContain("Switch to Second");

  await press(ui, "ESCAPE");
  await press(ui, "ARROW_DOWN");
  await press(ui, "r");
  expect(
    ui.captureCharFrame(),
    "second post links to Second workspace run"
  ).toContain("second-docs");
  await press(ui, "RETURN");
  expect(
    ui.captureCharFrame(),
    "remote step preserves Second workspace ownership"
  ).toContain("Switch to Second");
});

test("projects real control-plane inventory without boolean text corruption and with accurate counts", async () => {
  const command = vi.fn();
  command.mockImplementation(async (method: string) => {
    if (method === "workspaces.describe") {
      return {
        agents: [
          {
            id: "writer",
            model: "claude-sonnet-5-5",
            provider: "claude-code",
          },
        ],
      };
    }
    if (method === "sandboxes.list") {
      return {
        items: [
          {
            sandbox: {
              createdAt: Date.UTC(2026, 8, 22, 14, 30),
              id: "sbx-1",
              status: "running",
            },
            workspaceId: "ws-foundry",
          },
        ],
      };
    }
    if (method === "sessions.list") {
      return {
        items: [
          {
            messages: 1,
            session: {
              id: "sess-1",
              status: "active",
              title: "Docs session",
              updatedAt: Date.UTC(2026, 8, 22, 14, 31),
            },
            summarized: true,
            workspaceId: "ws-foundry",
          },
          {
            messages: 5,
            session: {
              id: "sess-2",
              status: "paused",
              title: "Review session",
              updatedAt: Date.UTC(2026, 8, 22, 14, 32),
            },
            summarized: false,
            workspaceId: "ws-foundry",
          },
        ],
      };
    }
    if (method === "artifacts.list") {
      return {
        items: [
          {
            artifact: {
              id: "art-1",
              name: "release-notes.md",
              status: "ready",
              type: "report",
              updatedAt: Date.UTC(2026, 8, 22, 14, 35),
            },
            workspaceId: "ws-foundry",
          },
          {
            artifact: {
              id: "art-2",
              name: "draft.json",
              status: "pending",
              type: "data",
              updatedAt: Date.UTC(2026, 8, 22, 14, 36),
            },
            workspaceId: "ws-foundry",
          },
        ],
      };
    }
    return { items: [] };
  });

  const ui = await mount(
    <DashboardView
      inventory={clientInventory({ command }, "ws-foundry")}
      onClose={close}
      snapshot={dashboardSnapshot}
    />,
    { height: 30, width: 120 }
  );

  await search(ui, "infrastructure");
  await press(ui, "RETURN");
  const infra = await frameWith(ui, "Review session");
  expect(infra, "counts sandboxes and sessions accurately").toContain(
    "1 sandboxes   2 sessions"
  );
  expect(infra, "shows sandbox UTC creation timestamp").toContain(
    "Created 2026-09-22 14:30 UTC"
  );
  expect(infra, "formats summarized session cleanly").toContain(
    "1 message · summarized · updated 2026-09-22 14:31 UTC"
  );
  expect(infra, "preserves session active status").toContain(
    "Session · active"
  );
  expect(infra, "preserves session paused status").toContain(
    "Session · paused"
  );
  expect(infra, "omits summarized flag when false").toContain(
    "5 messages · updated 2026-09-22 14:32 UTC"
  );
  expect(infra, "never renders raw boolean true").not.toContain(
    "true summarized"
  );
  expect(infra, "never renders raw boolean false").not.toContain(
    "false summarized"
  );

  await search(ui, "artifacts");
  await press(ui, "RETURN");
  const artifacts = await frameWith(ui, "release-notes.md");
  expect(artifacts, "counts only ready artifacts").toContain("1 ready");
  expect(artifacts, "shows pending artifact row").toContain("draft.json");
  expect(artifacts, "shows artifact UTC timestamp").toContain(
    "report · updated 2026-09-22 14:35 UTC"
  );

  await search(ui, "agents");
  await press(ui, "RETURN");
  const agents = await frameWith(ui, "claude-code / claude-sonnet-5-5");
  expect(agents, "shows registered agent route").toContain("writer");
});

test("command menu isolates input from an expanded approval, opens a run, and respects workspace changes", async () => {
  const answer = vi.fn();
  const [foundryRun] = dashboardSnapshot.runs;
  if (!foundryRun) {
    throw new Error("Missing foundry run");
  }
  const handbookSnapshot: DashboardSnapshot = {
    ...dashboardSnapshot,
    feed: [],
    runs: [
      {
        ...foundryRun,
        id: "run-handbook",
        name: "handbook-sync",
        workspace: { id: "ws-handbook", name: "handbook" },
      },
    ],
    workspace: "handbook",
    workspaceId: "ws-handbook",
  };
  let switchWorkspace: () => void = () => {
    throw new Error("not mounted");
  };
  function Terminal() {
    const [snapshot, setSnapshot] = useState(dashboardSnapshot);
    switchWorkspace = () => setSnapshot(handbookSnapshot);
    return (
      <DashboardView
        actions={actions()}
        hosted={{
          state: "ready",
          workspaces: [
            {
              config: null,
              id: "ws-foundry",
              root: "/foundry",
              state: "ready",
            },
            {
              config: null,
              id: "ws-handbook",
              root: "/handbook",
              state: "ready",
            },
          ],
        }}
        onAnswer={answer}
        onClose={close}
        snapshot={snapshot}
      />
    );
  }

  const ui = await mount(<Terminal />, { height: 28, width: 100 });
  await press(ui, " ");
  const expanded = ui.captureCharFrame();
  expect(expanded, "expanded approval shows choices").toContain("merge");

  await search(ui, "w1qz");
  expect(ui.captureCharFrame(), "unmatched query shows No matches").toContain(
    "No matches"
  );
  await press(ui, "ESCAPE");
  expect(
    answer,
    "typing inside search did not trigger feed choice"
  ).not.toHaveBeenCalled();
  expect(
    ui.captureCharFrame(),
    "closing search restores the untouched approval"
  ).toBe(expanded);

  await search(ui, "run-104");
  await press(ui, "RETURN");
  expect(
    ui.captureCharFrame(),
    "opening a run from search enters the run map"
  ).toContain("Write changes");

  await act(async () => switchWorkspace());
  await flush(ui);
  await search(ui, "run-104");
  expect(
    ui.captureCharFrame(),
    "previous workspace run is absent after switching workspaces"
  ).toContain("No matches");
});

test("Runs keeps the selected run when a sibling run settles and changes order", async () => {
  const [firstRun] = dashboardSnapshot.runs;
  if (!firstRun) {
    throw new Error("Missing first run");
  }
  const secondRun = {
    ...firstRun,
    id: "run-105",
    name: "cache-isolation",
    started: "14:31:50",
    steps: [
      {
        children: [],
        elapsed: "9s",
        id: "isolate",
        name: "Isolate cache",
        status: "running" as const,
      },
    ],
  };
  const initialSnapshot: DashboardSnapshot = {
    ...dashboardSnapshot,
    runs: [firstRun, secondRun, ...dashboardSnapshot.runs.slice(1)],
  };
  const settledSnapshot: DashboardSnapshot = {
    ...initialSnapshot,
    runs: [
      secondRun,
      { ...firstRun, status: "complete" },
      ...dashboardSnapshot.runs.slice(1),
    ],
  };

  let settleSibling: () => void = () => {
    throw new Error("not mounted");
  };
  function Terminal() {
    const [snapshot, setSnapshot] = useState(initialSnapshot);
    settleSibling = () => setSnapshot(settledSnapshot);
    return <DashboardView onClose={close} snapshot={snapshot} />;
  }

  const ui = await mount(<Terminal />, { height: 28, width: 100 });
  await search(ui, "work");
  await press(ui, "RETURN");
  expect(ui.captureCharFrame(), "Runs lists both running runs").toContain(
    "cache-isolation"
  );
  await press(ui, "ARROW_DOWN");
  await press(ui, "ARROW_DOWN");

  await act(async () => settleSibling());
  await flush(ui);

  await press(ui, "RETURN");
  expect(
    ui.captureCharFrame(),
    "selected run stayed on cache-isolation after sibling settled"
  ).toContain("Isolate cache");
});

test("answered feed request stays closed when revisiting a run", async () => {
  const answer = vi.fn();
  const awaitingSnapshot: DashboardSnapshot = {
    ...dashboardSnapshot,
    feed: dashboardSnapshot.feed.map((post) =>
      post.id === "feed-merge" ? { ...post, step: "write" } : post
    ),
    runs: dashboardSnapshot.runs.map((run) => ({
      ...run,
      steps: run.steps.map((parent) => ({
        ...parent,
        children: parent.children.map((child) =>
          child.id === "write"
            ? {
                ...child,
                attention: "question" as const,
                awaiting: ["feed-merge"],
              }
            : child
        ),
      })),
    })),
  };

  const host = actions();
  function Terminal() {
    const [snapshot, setSnapshot] = useState(awaitingSnapshot);
    const handleAnswer = useCallback<AnswerHandler>(async (id, value) => {
      answer(id, value);
      const label = typeof value === "string" ? value : value.choice;
      setSnapshot((current) => ({
        ...current,
        feed: current.feed.map((post) =>
          post.id === id && post.input
            ? {
                ...post,
                input: {
                  ...post.input,
                  answer: label,
                  status: "answered" as const,
                },
              }
            : post
        ),
      }));
    }, []);
    return (
      <DashboardView
        actions={host}
        onAnswer={handleAnswer}
        onClose={close}
        snapshot={snapshot}
      />
    );
  }

  const ui = await mount(<Terminal />, { height: 28, width: 100 });
  await search(ui, "write");
  await press(ui, "RETURN");
  expect(
    ui.captureCharFrame(),
    "open request is visible before answering"
  ).toContain("Merge the docs update?");

  await press(ui, "i");
  await press(ui, "2");
  expect(answer, "declined choice submitted once").toHaveBeenCalledWith(
    "feed-merge",
    "hold"
  );

  await press(ui, "h");
  await search(ui, "write");
  await press(ui, "RETURN");
  expect(
    ui.captureCharFrame(),
    "answered request is no longer shown as open when revisiting the step"
  ).not.toContain("Merge the docs update?");

  await press(ui, "i");
  await press(ui, "1");
  expect(
    answer,
    "revisiting does not allow re-answering"
  ).toHaveBeenCalledTimes(1);
});

test("intervening in a run opened from Runs returns to the same row", async () => {
  const [running] = dashboardSnapshot.runs;
  if (!running) {
    throw new Error("Missing running run fixture");
  }
  const snapshot: DashboardSnapshot = {
    ...dashboardSnapshot,
    runs: [
      { ...running, id: "run-105", name: "sync-handbook", steps: [] },
      ...dashboardSnapshot.runs,
    ],
  };
  const controls = actions();
  const ui = await mount(
    <DashboardView actions={controls} onClose={close} snapshot={snapshot} />,
    { height: 30, width: 100 }
  );
  await press(ui, "3");
  await press(ui, "ARROW_DOWN");
  await press(ui, "ARROW_DOWN");
  await press(ui, "RETURN");
  expect(ui.captureCharFrame(), "opened the third run").toContain(
    "Write changes"
  );
  await press(ui, "p");
  expect(controls.pause, "paused in place").toHaveBeenCalledWith(
    "run-104",
    expect.any(String)
  );
  await press(ui, "ESCAPE");
  expect(ui.captureCharFrame(), "back on Runs").toContain("need you");
  await press(ui, "RETURN");
  expect(ui.captureCharFrame(), "cursor kept on the same run").toContain(
    "Write changes"
  );
});
