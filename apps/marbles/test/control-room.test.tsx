import type { ChannelMessage } from "@foundry/workflows/channels";
import { act, useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import type { DashboardSnapshot, StepSnapshot } from "~/model/dashboard";
import { clientInventory } from "~/tui/client-inventory";
import type {
  InventoryItem,
  InventoryKind,
  InventoryLoader,
  InventoryLoadOptions,
} from "~/tui/state/control-room/inventory";
import type { RunActions } from "~/tui/state/run-actions";
import { DashboardView } from "~/tui/views/dashboard";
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

function snapshotWith(step: Partial<StepSnapshot>): DashboardSnapshot {
  return {
    ...dashboardSnapshot,
    runs: dashboardSnapshot.runs.map((run) => ({
      ...run,
      steps: run.steps.map((parent) => ({
        ...parent,
        children: parent.children.map((child) =>
          child.id === "write" ? { ...child, ...step } : child
        ),
      })),
    })),
  };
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

test("sweeps Control Room pages, Activity expand/fold, Run → Step → Facts, Settings, Workspaces, Global, resize, and Help", async () => {
  const [firstRun] = dashboardSnapshot.runs;
  const snapshot: DashboardSnapshot = {
    ...dashboardSnapshot,
    runs: firstRun
      ? [
          ...dashboardSnapshot.runs,
          {
            ...firstRun,
            id: "run-other",
            name: "handbook-sync",
            status: "complete",
            workspace: { id: "ws-handbook", name: "Handbook" },
          },
        ]
      : dashboardSnapshot.runs,
  };
  const ui = await mount(
    <DashboardView
      hosted={{
        state: "ready",
        workspaces: [
          { config: null, id: "ws-foundry", root: "/foundry", state: "ready" },
          {
            config: null,
            id: "ws-handbook",
            root: "/handbook",
            state: "ready",
          },
        ],
      }}
      onClose={close}
      snapshot={snapshot}
    />,
    { height: 40, width: 120 }
  );

  expect(ui.captureCharFrame(), "initial dashboard").toContain("Activity");
  expect(ui.captureCharFrame(), "initial dashboard split").toContain(
    "In progress"
  );

  const routes = [
    ["work", "need you"],
    ["horizon", "Horizon"],
    ["library", "Library"],
    ["artifacts", "Inventory unavailable"],
    ["infra", "Infrastructure"],
    ["agents", "Agent coverage"],
    ["usage", "Usage   /"],
    ["cost", "Cost drivers"],
    ["run spend", "Run spend"],
    ["mix", "Project mix"],
    ["insights", "Insights"],
    ["compare", "Compare runs"],
  ] as const;

  for (const [query, label] of routes) {
    await search(ui, query);
    await press(ui, "RETURN");
    const frame = ui.captureCharFrame();
    expect(frame, `after routing to ${query}`).toContain(label);
    expect(frame, `after routing to ${query}, no peek hint`).not.toContain(
      "Space peek"
    );
  }

  await search(ui, "settings");
  await press(ui, "RETURN");
  expect(ui.captureCharFrame(), "after routing to settings").toContain(
    "Settings"
  );
  await press(ui, "ESCAPE");
  await press(ui, "ESCAPE");

  await press(ui, "h");
  expect(ui.captureCharFrame(), "after returning home").toContain("Activity");

  await press(ui, "ARROW_DOWN");
  expect(ui.captureCharFrame(), "before expanding post").not.toContain(
    "walkthrough.mp4"
  );
  await press(ui, " ");
  expect(ui.captureCharFrame(), "after expanding post").toContain(
    "walkthrough.mp4"
  );
  await press(ui, "ESCAPE");
  expect(ui.captureCharFrame(), "after folding post").not.toContain(
    "walkthrough.mp4"
  );

  await press(ui, "TAB");
  await press(ui, "RETURN");
  expect(ui.captureCharFrame(), "after opening run map").toContain(
    "Write changes"
  );
  await press(ui, "ARROW_DOWN");
  await press(ui, "ARROW_DOWN");
  await press(ui, "RETURN");
  expect(ui.captureCharFrame(), "after opening step thread").toContain(
    "Update documentation / Write changes"
  );
  await press(ui, "o");
  expect(ui.captureCharFrame(), "after toggling step facts").toContain(
    "Cost here"
  );
  await press(ui, "ESCAPE");
  await press(ui, "ESCAPE");
  await press(ui, "ESCAPE");
  expect(
    ui.captureCharFrame(),
    "after returning from run to dashboard"
  ).toContain("In progress");

  await press(ui, "S");
  expect(ui.captureCharFrame(), "after opening settings drawer").toContain(
    "Theme: Dark"
  );
  await press(ui, "ESCAPE");
  expect(ui.captureCharFrame(), "after closing settings drawer").not.toContain(
    "Theme: Dark"
  );

  await press(ui, "w");
  expect(
    ui.captureCharFrame(),
    "after opening workspaces scope menu"
  ).toContain("handbook");
  await press(ui, "ESCAPE");

  await press(ui, "g");
  expect(ui.captureCharFrame(), "after toggling Global scope").toContain(
    "Global"
  );
  await press(ui, "g");
  expect(ui.captureCharFrame(), "after toggling back to workspace").toContain(
    "foundry"
  );

  await act(async () => ui.renderer.resize(60, 16));
  await flush(ui);
  expect(ui.captureCharFrame(), "after narrow resize").toContain("Activity");
  await act(async () => ui.renderer.resize(120, 40));
  await flush(ui);

  await press(ui, "?");
  expect(ui.captureCharFrame(), "after opening keyboard help").toContain(
    "Keyboard help"
  );
  await press(ui, "ESCAPE");
  expect(ui.captureCharFrame(), "after closing keyboard help").not.toContain(
    "Keyboard help"
  );
});

test("opens a live step from the run map and releases its scoped stream on Back", async () => {
  const host = actions();
  const signals: AbortSignal[] = [];
  const stream = (id: string, signal?: AbortSignal) => {
    expect(id).toBe("run-104");
    if (signal) {
      signals.push(signal);
    }
    return new ReadableStream<ChannelMessage>({
      start(controller) {
        for (const step of ["read", "write"]) {
          controller.enqueue({
            _tag: "chunk",
            chunk: {
              at: "2026-09-22T14:32:09.000Z",
              path: [step],
              payload: { kind: "text", text: `message from ${step}` },
              stepId: step,
            },
          });
        }
      },
    });
  };
  const ui = await mount(
    <DashboardView
      actions={{ ...host, stream }}
      onClose={close}
      snapshot={dashboardSnapshot}
    />
  );
  expect(ui.captureCharFrame()).toContain("In progress");
  await press(ui, "TAB");
  await press(ui, "RETURN");
  const lines = ui.captureCharFrame().split("\n");
  const at = (name: string) =>
    lines.find((line) => line.includes(name))?.indexOf(name);
  expect(at("Write changes")).toBe(at("Read existing docs"));
  expect(at("Write changes")).toBeGreaterThan(at("Find changed files") ?? 0);
  expect(signals).toHaveLength(0);
  await press(ui, "ARROW_DOWN");
  await press(ui, "ARROW_DOWN");
  await press(ui, "RETURN");
  const thread = await frameWith(ui, "message from write");
  expect(thread).toContain("message from write");
  expect(thread).not.toContain("message from read");
  await press(ui, "s");
  await act(async () => ui.mockInput.typeText("check links"));
  await press(ui, "RETURN");
  expect(host.send).toHaveBeenCalledWith("run-104", "write", {
    target: "work-write",
    text: "check links",
  });
  await press(ui, "ESCAPE");
  expect(signals[0]?.aborted).toBe(true);
  expect(ui.captureCharFrame()).toContain("Write changes · running");
});

test("previews a search match without starting a stream, then restores the query in a narrow terminal", async () => {
  const stream = vi.fn();
  const ui = await mount(
    <DashboardView
      actions={{ ...actions(), stream }}
      onClose={close}
      snapshot={dashboardSnapshot}
    />,
    { height: 14, width: 46 }
  );
  await search(ui, "write");
  await press(ui, "TAB");
  expect(ui.captureCharFrame()).toContain("Space back");
  expect(stream).not.toHaveBeenCalled();
  await press(ui, "RETURN");
  expect(stream).toHaveBeenCalledTimes(1);
  await press(ui, "ESCAPE");
  await press(ui, "ESCAPE");
  expect(ui.captureCharFrame()).toContain("Write changes");
  expect(ui.captureCharFrame()).toContain("write");
});

test("requires a target selection and preserves the draft when that exact work disappears", async () => {
  const host = actions();
  const work = [
    {
      command: "task",
      id: "first",
      input: "stdin",
      kind: "command",
      stepId: "write",
    },
    {
      command: "other",
      id: "second",
      input: "stdin",
      kind: "command",
      stepId: "write",
    },
  ] as const;
  let end: () => void = () => {
    throw new Error("not mounted");
  };
  function Terminal() {
    const [snapshot, update] = useState(() => snapshotWith({ work }));
    end = () => {
      update(snapshotWith({ work: work.slice(1) }));
    };
    return <DashboardView actions={host} onClose={close} snapshot={snapshot} />;
  }
  const ui = await mount(<Terminal />);
  await search(ui, "write");
  await press(ui, "RETURN");
  await press(ui, "s");
  await act(async () => ui.mockInput.typeText("keep this draft"));
  await press(ui, "RETURN");
  expect(host.send).not.toHaveBeenCalled();
  await press(ui, "TAB");
  await act(async () => end());
  await flush(ui);
  await press(ui, "RETURN");
  expect(ui.captureCharFrame()).toContain("no longer live");
  expect(ui.captureCharFrame()).toContain("keep this draft");
  expect(host.send).not.toHaveBeenCalled();
});

test("uses the actual waiting Feed entry and returns to the step after answering", async () => {
  const source = snapshotWith({
    attention: "question",
    awaiting: ["feed-merge"],
  });
  const snapshot = {
    ...source,
    feed: source.feed.map((post) =>
      post.id === "feed-merge" ? { ...post, step: "write" } : post
    ),
  };
  const answer = vi.fn();
  const ui = await mount(
    <DashboardView
      actions={actions()}
      onAnswer={answer}
      onClose={close}
      snapshot={snapshot}
    />
  );
  await search(ui, "write");
  await press(ui, "RETURN");
  expect(ui.captureCharFrame()).toContain("Merge the docs update?");
  await press(ui, "i");
  await press(ui, "1");
  expect(answer).toHaveBeenCalledWith("feed-merge", "merge");
  await press(ui, "ESCAPE");
  expect(ui.captureCharFrame()).toContain(
    "Update documentation / Write changes"
  );
});

test("uses measured intervals for sibling tracks and leaves untimed work blank", async () => {
  const snapshot = {
    ...dashboardSnapshot,
    runs: dashboardSnapshot.runs.map((run) => ({
      ...run,
      steps: run.steps.map((parent) => ({
        ...parent,
        children: parent.children.map((child) => ({
          ...child,
          timing:
            child.id === "read"
              ? { endedAt: 5000, startedAt: 1000 }
              : { startedAt: 3000 },
        })),
      })),
      timing: { createdAt: 0, sampledAt: 10_000, startedAt: 0 },
    })),
  };
  const ui = await mount(<DashboardView onClose={close} snapshot={snapshot} />);
  await press(ui, "TAB");
  await press(ui, "RETURN");
  const lines = ui.captureCharFrame().split("\n");
  const line = (name: string) =>
    lines.find((item) => item.includes(name)) ?? "";
  expect(line("Find changed files")).not.toContain("━");
  expect(line("Read existing docs").indexOf("━")).toBeGreaterThan(0);
  expect(line("Write changes").indexOf("━")).toBeGreaterThan(
    line("Read existing docs").indexOf("━")
  );
  expect(line("Write changes").indexOf("━")).toBeLessThan(
    line("Read existing docs").lastIndexOf("━")
  );
});

test("global runs are visible but cannot open a local stream or target local actions", async () => {
  const host = actions();
  const stream = vi.fn();
  const snapshot = {
    ...dashboardSnapshot,
    runs: dashboardSnapshot.runs.map((run) => ({
      ...run,
      workspace: { id: "remote", name: "Elsewhere" },
    })),
  };
  const ui = await mount(
    <DashboardView
      actions={{ ...host, stream }}
      hosted={{
        state: "ready",
        workspaces: [
          { config: null, id: "ws-foundry", root: "/foundry", state: "ready" },
        ],
      }}
      onClose={close}
      snapshot={snapshot}
    />
  );
  await press(ui, "w");
  await press(ui, "ARROW_DOWN");
  await press(ui, "RETURN");
  await search(ui, "write");
  await press(ui, "RETURN");
  expect(ui.captureCharFrame()).toContain("Switch to Elsewhere");
  await press(ui, "p");
  await press(ui, "k");
  await press(ui, "s");
  expect(host.pause).not.toHaveBeenCalled();
  expect(host.cancel).not.toHaveBeenCalled();
  expect(stream).not.toHaveBeenCalled();
  expect(ui.captureCharFrame()).not.toContain("Enter send");
});

test("loads inventory on demand, peeks at an artifact, and drops the request when leaving", async () => {
  const signals: AbortSignal[] = [];
  const inventory = vi.fn<InventoryLoader>((kind, signal) => {
    signals.push(signal);
    return Promise.resolve({
      items: kind === "artifacts" ? [artifact] : [],
      limited: false,
    });
  });
  const ui = await mount(
    <DashboardView
      inventory={inventory}
      onClose={close}
      snapshot={dashboardSnapshot}
    />
  );
  expect(inventory).not.toHaveBeenCalled();
  await search(ui, "report.md");
  expect(await frameWith(ui, "report.md")).toContain("Artifact · ready");
  await press(ui, "TAB");
  expect(ui.captureCharFrame()).toContain("Release notes");
  await press(ui, "RETURN");
  expect(ui.captureCharFrame()).toContain("Release notes");
  await press(ui, "h");
  expect(signals.every((signal) => signal.aborted)).toBe(true);
  await search(ui, "report.md");
  expect(ui.captureCharFrame()).toContain("Artifact · ready");
  expect(inventory).toHaveBeenCalledTimes(3);
});

test("limits inventory search and reads the remaining pages in Artifacts", async () => {
  const command = vi.fn();
  const cursors: number[] = [];
  command.mockImplementation(
    async (method: string, input: { workspace?: string; cursor?: number }) => {
      if (method === "workspaces.describe") {
        return { agents: [] };
      }
      if (method !== "artifacts.list") {
        return { items: [] };
      }
      const cursor = input.cursor ?? 0;
      cursors.push(cursor);
      return {
        items: [
          {
            artifact: {
              id: String(cursor),
              name: `release-${cursor}`,
              status: "ready",
              type: "report",
              updatedAt: 0,
            },
            workspaceId: input.workspace,
          },
        ],
        nextCursor: cursor < 3 ? cursor + 1 : undefined,
      };
    }
  );
  const inventory = clientInventory({ command }, "ws-foundry");
  const ui = await mount(
    <DashboardView
      inventory={inventory}
      onClose={close}
      snapshot={dashboardSnapshot}
    />
  );
  await search(ui, "release-");
  expect(await frameWith(ui, "release-2")).toContain("partial inventory");
  expect(cursors).toEqual([0, 1, 2]);
  await press(ui, "ESCAPE");
  await search(ui, "artifacts");
  await press(ui, "RETURN");
  expect(await frameWith(ui, "release-3")).toContain("4 ready");
  expect(cursors).toEqual([0, 1, 2, 0, 1, 2, 3]);
  await press(ui, "r");
  await flush(ui);
  expect(cursors.slice(7)).toEqual([0, 1, 2, 3]);
});

test.each([5, 6, 7, 12])(
  "keeps search matches visible alongside failed sources at %i rows",
  async (height) => {
    const inventory: InventoryLoader = async (kind: InventoryKind) => {
      if (kind === "infrastructure") {
        throw new Error("offline");
      }
      return { items: kind === "artifacts" ? [artifact] : [], limited: false };
    };
    const ui = await mount(
      <DashboardView
        inventory={inventory}
        onClose={close}
        snapshot={dashboardSnapshot}
      />,
      { height, width: 54 }
    );
    await search(ui, "report");
    const matches = ui.captureCharFrame();
    expect(matches).toContain("report.md");
    expect(matches).toContain("Unavailable · Infrastructure");
    expect(matches).not.toContain("partial inventory");
    await press(ui, "z");
    const empty = ui.captureCharFrame();
    expect(empty).toContain("Unavailable · Infrastructure");
    expect(empty).toContain("Search incomplete");
    expect(empty).not.toContain("No matches");
    await press(ui, "BACKSPACE");
    await press(ui, "RETURN");
    expect(ui.captureCharFrame()).toContain("▤ report.md");
  }
);

test("shows a full inventory failure on both the cached detail and list", async () => {
  const inventory: InventoryLoader = async (
    kind: InventoryKind,
    _signal: AbortSignal,
    options?: InventoryLoadOptions
  ) => {
    if (kind !== "artifacts") {
      return { items: [], limited: false };
    }
    if (options?.searchOnly) {
      return { items: [artifact], limited: true };
    }
    throw new Error("Full load offline");
  };
  const ui = await mount(
    <DashboardView
      inventory={inventory}
      onClose={close}
      snapshot={dashboardSnapshot}
    />
  );
  await search(ui, "report");
  expect(ui.captureCharFrame()).toContain("partial inventory");
  await press(ui, "RETURN");
  const detail = ui.captureCharFrame();
  expect(detail).toContain("Release notes");
  expect(detail).toContain("Refresh failed · Full load offline");
  await press(ui, "ESCAPE");
  expect(ui.captureCharFrame()).toContain("Refresh failed · Full load offline");
});

test("marks posts received while away until the next visit to Activity", async () => {
  let update: () => void = () => {
    throw new Error("unmounted");
  };
  function Terminal() {
    const [snapshot, setSnapshot] = useState<DashboardSnapshot>({
      ...dashboardSnapshot,
      feed: dashboardSnapshot.feed.slice(1),
    });
    update = () => setSnapshot(dashboardSnapshot);
    return <DashboardView onClose={close} snapshot={snapshot} />;
  }
  const ui = await mount(<Terminal />);
  expect(ui.captureCharFrame()).not.toContain("New ·");
  await press(ui, "TAB");
  await act(async () => update());
  await press(ui, "TAB");
  expect(ui.captureCharFrame()).toContain("New · Merge the docs update?");
  await press(ui, "TAB");
  await press(ui, "TAB");
  expect(ui.captureCharFrame()).not.toContain("New ·");
});

test("keeps the run behind Settings and restores the search on close", async () => {
  const ui = await mount(
    <DashboardView onClose={close} snapshot={dashboardSnapshot} />,
    { height: 38, width: 150 }
  );
  await press(ui, "TAB");
  await press(ui, "RETURN");
  await search(ui, "settings");
  await press(ui, "RETURN");
  const frame = ui.captureCharFrame();
  expect(frame).toContain("Theme: Dark");
  expect(frame).toContain("Write changes");
  await press(ui, "ESCAPE");
  expect(ui.captureCharFrame()).toContain("settings");
  await press(ui, "ESCAPE");
  await press(ui, "o");
  expect(ui.captureCharFrame()).toContain("Observed steps");
  await press(ui, "ESCAPE");
  expect(ui.captureCharFrame()).toContain("Read existing docs");
});

test("keeps a remote step and its parent distinct from a local run with the same ID", async () => {
  const [local] = dashboardSnapshot.runs;
  if (!local) {
    throw new Error("missing local run");
  }
  const other = {
    ...local,
    name: "handbook-docs",
    workspace: { id: "other", name: "Handbook" },
  };
  const host = actions();
  const stream = vi.fn();
  const ui = await mount(
    <DashboardView
      actions={{ ...host, stream }}
      onClose={close}
      snapshot={{ ...dashboardSnapshot, runs: [local, other] }}
    />
  );
  await press(ui, "g");
  await search(ui, "handbook-docs");
  await press(ui, "ARROW_DOWN");
  await press(ui, "RETURN");
  expect(ui.captureCharFrame()).toContain("Switch to Handbook");
  await press(ui, "ESCAPE");
  expect(ui.captureCharFrame()).toContain("handbook-docs");
  await press(ui, "p");
  expect(ui.captureCharFrame()).not.toContain("Enter pause");
  expect(stream).not.toHaveBeenCalled();
});

test("finds an attachment by name and shows the whole post in preview", async () => {
  const ui = await mount(
    <DashboardView onClose={close} snapshot={dashboardSnapshot} />
  );
  await search(ui, "walkthrough.mp4");
  await press(ui, "TAB");
  expect(ui.captureCharFrame()).toContain("Feed entries are Artifacts");
  expect(ui.captureCharFrame()).toContain("walkthrough.mp4");
});

test("keeps harness activities on the map and moves between actual step threads", async () => {
  const snapshot: DashboardSnapshot = {
    ...dashboardSnapshot,
    runs: dashboardSnapshot.runs.map((run) => ({
      ...run,
      activities: [
        {
          agentId: "reviewer",
          harness: "native",
          id: "review",
          kind: "subagent",
          lifetime: "session",
          revision: 1,
          sessionId: "worker",
          status: "complete",
          stepId: "read",
          title: "Review sidecar",
        },
      ],
    })),
  };
  const ui = await mount(<DashboardView onClose={close} snapshot={snapshot} />);
  await press(ui, "TAB");
  await press(ui, "RETURN");
  expect(ui.captureCharFrame()).toContain("Review sidecar");
  await press(ui, "ARROW_UP");
  await press(ui, "ARROW_UP");
  await press(ui, "RETURN");
  expect(ui.captureCharFrame()).toContain("Read cli.md");
  expect(ui.captureCharFrame()).not.toContain("Review sidecar");
  await press(ui, "ARROW_RIGHT");
  expect(ui.captureCharFrame()).toContain("Update the CLI reference.");
  await press(ui, "ARROW_LEFT");
  expect(ui.captureCharFrame()).toContain("Read cli.md");
});

test("keeps Catalog focus in its two lists, routes 3 to Runs, and scopes Runs counters to the selected trigger", async () => {
  const ui = await mount(
    <DashboardView onClose={close} snapshot={dashboardSnapshot} />
  );
  await press(ui, "m");
  await press(ui, "C");
  await press(ui, "1");
  await press(ui, "TAB");
  await press(ui, "TAB");
  expect(ui.captureCharFrame()).toContain("Triggers");
  await act(async () => ui.mockInput.pressKey("TAB", { shift: true }));
  await flush(ui);
  expect(ui.captureCharFrame()).toContain("Marbles");
  await press(ui, "3");
  expect(ui.captureCharFrame()).toContain("1 failed");
  await press(ui, "C");
  await press(ui, "1");
  await press(ui, "f");
  expect(ui.captureCharFrame()).toContain("Runs   /");
  expect(ui.captureCharFrame()).toContain("0 failed");
  await press(ui, "x");
  expect(ui.captureCharFrame()).toContain("1 failed");
});

test("allows spaces while typing and Space previews a selected result", async () => {
  const snapshot = {
    ...dashboardSnapshot,
    definitions: dashboardSnapshot.definitions.map((item) =>
      item.id === "api" ? { ...item, name: "docs-index" } : item
    ),
  };
  const ui = await mount(<DashboardView onClose={close} snapshot={snapshot} />);
  await search(ui, "docs");
  expect(ui.captureCharFrame()).toContain("docs-index");
  for (const key of " update") {
    await press(ui, key);
  }
  expect(ui.captureCharFrame()).toContain("docs update");
  expect(ui.captureCharFrame()).toContain("Merge the docs update?");
  expect(ui.captureCharFrame()).not.toContain("docs-index");
  await press(ui, "ARROW_DOWN");
  await press(ui, " ");
  expect(ui.captureCharFrame()).toContain("Space back");
});

test("marks new posts after reattachment and expands them in short terminals", async () => {
  const history = new Map<string, Set<string>>();
  let show: (snapshot: DashboardSnapshot, loading?: boolean) => void = () =>
    undefined;
  function Terminal() {
    const [view, setView] = useState<{
      loading: boolean;
      snapshot: DashboardSnapshot;
    }>({
      loading: false,
      snapshot: {
        ...dashboardSnapshot,
        feed: dashboardSnapshot.feed.slice(1),
      },
    });
    show = (snapshot, loading = false) => setView({ loading, snapshot });
    return (
      <DashboardView
        activityHistory={history}
        hosted={{ loading: view.loading, state: "ready" }}
        key={view.snapshot.workspaceId}
        onClose={close}
        snapshot={view.snapshot}
      />
    );
  }
  const ui = await mount(<Terminal />, { height: 10, width: 58 });
  const change = async (snapshot: DashboardSnapshot, loading = false) => {
    await act(async () => show(snapshot, loading));
    await flush(ui);
  };
  await change({ ...dashboardSnapshot, workspaceId: "ws-handbook" });
  await change({ ...dashboardSnapshot, feed: [] }, true);
  await change(dashboardSnapshot);
  expect(ui.captureCharFrame()).toContain("New · Merge the docs update?");
  expect(ui.captureCharFrame()).not.toContain("New · Codebase summary");
  await press(ui, " ");
  expect(ui.captureCharFrame()).toContain("workflow rewrote");
  await press(ui, "ESCAPE");
  expect(ui.captureCharFrame()).not.toContain("workflow rewrote");
});
