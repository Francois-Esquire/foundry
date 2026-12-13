import type { ChannelMessage } from "@foundry/workflows/channels";
import { RGBA } from "@opentui/core";
import { act, useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import type { DashboardSnapshot, StepSnapshot } from "~/model/dashboard";
import { clientInventory } from "~/tui/client-inventory";
import { pageRows } from "~/tui/state/control-room/rows";
import type { RunActions } from "~/tui/state/run-actions";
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
      controlRoom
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
      controlRoom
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
    return (
      <DashboardView
        actions={host}
        controlRoom
        onClose={close}
        snapshot={snapshot}
      />
    );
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
      controlRoom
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
  const ui = await mount(
    <DashboardView controlRoom onClose={close} snapshot={snapshot} />
  );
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
      controlRoom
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

const artifact = {
  description: "Release notes",
  id: "a1",
  kind: "Artifact" as const,
  status: "ready",
  title: "report.md",
  workspace: "ws-foundry",
};

test("loads inventory on demand, peeks at an artifact, and drops the request when leaving", async () => {
  const signals: AbortSignal[] = [];
  const inventory = vi.fn((kind: string, signal: AbortSignal) => {
    signals.push(signal);
    return Promise.resolve(kind === "artifacts" ? [artifact] : []);
  });
  const ui = await mount(
    <DashboardView
      controlRoom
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
      controlRoom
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
    const inventory = async (kind: string) => {
      if (kind === "infrastructure") {
        throw new Error("offline");
      }
      return kind === "artifacts" ? [artifact] : [];
    };
    const ui = await mount(
      <DashboardView
        controlRoom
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
  const inventory = async (
    kind: string,
    _signal: AbortSignal,
    searchOnly = false
  ) => {
    if (kind !== "artifacts") {
      return [];
    }
    if (searchOnly) {
      return { items: [artifact], limited: true as const };
    }
    throw new Error("Full load offline");
  };
  const ui = await mount(
    <DashboardView
      controlRoom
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

test("stops session pagination when the sandbox refresh fails", async () => {
  const pending = Promise.withResolvers<void>();
  const cursors: number[] = [];
  const command = vi.fn();
  command.mockImplementation(async (method: string) =>
    method === "workspaces.describe" ? { agents: [] } : { items: [] }
  );
  const ui = await mount(
    <DashboardView
      controlRoom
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
  const inventory = async (
    kind: string,
    _signal: AbortSignal,
    searchOnly = false
  ) => {
    if (kind !== "artifacts") {
      return [];
    }
    modes.push(searchOnly);
    if (searchOnly || modes.length > 2) {
      throw new Error("offline");
    }
    return [artifact];
  };
  const ui = await mount(
    <DashboardView
      controlRoom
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
  const loadArtifacts = vi.fn(async () => [artifact]);
  const inventory = async (kind: string) =>
    kind === "artifacts" ? await loadArtifacts() : [];
  const ui = await mount(
    <DashboardView
      controlRoom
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

test.each([
  ["work", "Work"],
  ["horizon", "Horizon"],
  ["library", "Library"],
  ["artifacts", "Inventory unavailable"],
  ["infra", "Infrastructure"],
  ["agents", "Agent coverage"],
  ["usage", "Usage   /"],
  ["cost", "Cost drivers"],
  ["task", "Task spend"],
  ["mix", "Project mix"],
  ["insights", "Insights"],
  ["compare", "Compare runs"],
  ["settings", "Settings"],
])("routes %s through the command menu at 60 columns", async (query, label) => {
  const ui = await mount(
    <DashboardView controlRoom onClose={close} snapshot={dashboardSnapshot} />,
    { height: 16, width: 60 }
  );
  await search(ui, query);
  await press(ui, "RETURN");
  expect(ui.captureCharFrame()).toContain(label);
  expect(ui.captureCharFrame()).not.toContain("Space peek");
});

test("respects the selected palette even when it shares the old dark background", async () => {
  applyTheme("gruvbox");
  try {
    const ui = await mount(
      <DashboardView controlRoom onClose={close} snapshot={dashboardSnapshot} />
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
test("expands and folds a result in Activity without entering the reader", async () => {
  const ui = await mount(
    <DashboardView controlRoom onClose={close} snapshot={dashboardSnapshot} />
  );
  await press(ui, "ARROW_DOWN");
  expect(ui.captureCharFrame()).not.toContain("walkthrough.mp4");
  await press(ui, " ");
  expect(ui.captureCharFrame()).toContain("walkthrough.mp4");
  await press(ui, "ESCAPE");
  expect(ui.captureCharFrame()).not.toContain("walkthrough.mp4");
  await press(ui, "RETURN");
  expect(ui.captureCharFrame()).toContain("Entry ·");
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
    return <DashboardView controlRoom onClose={close} snapshot={snapshot} />;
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
    <DashboardView controlRoom onClose={close} snapshot={dashboardSnapshot} />,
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
test("keeps account limits readable at 48 columns", async () => {
  const report = () => Promise.resolve(sampleReport);
  const ui = await mount(
    <DashboardView
      controlRoom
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
      controlRoom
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
    <DashboardView controlRoom onClose={close} snapshot={dashboardSnapshot} />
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
  const ui = await mount(
    <DashboardView controlRoom onClose={close} snapshot={snapshot} />
  );
  await press(ui, "TAB");
  await press(ui, "RETURN");
  expect(ui.captureCharFrame()).toContain("Review sidecar");
  await press(ui, "ARROW_DOWN");
  await press(ui, "RETURN");
  expect(ui.captureCharFrame()).toContain("Read cli.md");
  expect(ui.captureCharFrame()).not.toContain("Review sidecar");
  await press(ui, "ARROW_RIGHT");
  expect(ui.captureCharFrame()).toContain("Update the CLI reference.");
  await press(ui, "ARROW_LEFT");
  expect(ui.captureCharFrame()).toContain("Read cli.md");
});

test("keeps Catalog focus in its two lists and routes 3 to Work", async () => {
  const ui = await mount(
    <DashboardView controlRoom onClose={close} snapshot={dashboardSnapshot} />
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
});
test("limits Work counters to the selected Catalog trigger", async () => {
  const ui = await mount(
    <DashboardView controlRoom onClose={close} snapshot={dashboardSnapshot} />
  );
  await press(ui, "C");
  await press(ui, "1");
  await press(ui, "f");
  expect(ui.captureCharFrame()).toContain("Work   /");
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
  const ui = await mount(
    <DashboardView controlRoom onClose={close} snapshot={snapshot} />
  );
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
        controlRoom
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
      <DashboardView controlRoom onClose={close} snapshot={snapshot} />,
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

test("scrolls a compact Activity preview with arrows before folding it", async () => {
  const snapshot = {
    ...dashboardSnapshot,
    feed: dashboardSnapshot.feed.map((post) => ({
      ...post,
      body: "Start here\nTwo\nThree\nFour\nFive\nSix\nSeven\nLast line",
    })),
  };
  const ui = await mount(
    <DashboardView controlRoom onClose={close} snapshot={snapshot} />,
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
        controlRoom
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

test("links equal run IDs by post owner without an attached workspace ID", () => {
  const [run] = dashboardSnapshot.runs;
  const [post] = dashboardSnapshot.feed;
  if (!(run && post)) {
    throw new Error("Missing run or post");
  }
  const owners = [post.workspace, { id: "second", name: "Second" }];
  const snapshot: DashboardSnapshot = {
    ...dashboardSnapshot,
    feed: owners.map((workspace) => ({ ...post, workspace })),
    runs: owners.map((workspace) => ({
      ...run,
      status: "complete",
      workspace,
    })),
    workspaceId: undefined,
  };
  const rows = pageRows("activity", snapshot, true, []);
  expect(
    rows.map((row) =>
      row.linkedRun?.kind === "run" ? row.linkedRun.workspace : undefined
    )
  ).toEqual(owners.map((owner) => owner.id));
  const legacy = { ...snapshot, runs: [run] };
  expect(
    pageRows("activity", legacy, true, []).some((row) => row.linkedRun)
  ).toBe(false);
  expect(
    pageRows("activity", { ...legacy, feed: [post] }, true, [])[0]?.linkedRun
  ).toEqual({ id: run.id, kind: "run" });
});
