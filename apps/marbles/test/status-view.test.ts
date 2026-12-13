import { createTestRenderer } from "@opentui/core/testing";
import { describe, expect, it, test } from "vitest";
import { statusText } from "~/cli/format/status";
import {
  isActive,
  isPaused,
  isTerminal,
  statusDisplay,
} from "~/model/run-status";
import type { StatusReport } from "~/process/status";
import { createStatusView } from "~/tui/views/status";

function report(orphaned = false): StatusReport {
  return {
    generations: [],
    process: null,
    root: "/state",
    workspaces: [
      {
        alive: true,
        artifacts: 3,
        config: "/repo/one/marbles.config.ts",
        failedDeliveries: [
          {
            attempts: 2,
            eventId: "ev-42",
            eventType: "run.completed",
            failedAt: Date.parse("2026-11-15T12:00:02.000Z"),
            lastError: "the webhook is down",
            observer: "deploy",
            scope: "ws1",
            source: "runs",
          },
        ],
        host: "generation",
        hosted: true,
        id: "ws1",
        lastSeen: null,
        observers: [
          {
            failed: 0,
            name: "notify",
            pending: 0,
            source: "tasks",
            types: null,
          },
          {
            failed: 1,
            name: "deploy",
            pending: 2,
            source: "runs",
            types: ["run.completed"],
          },
        ],
        pid: 123,
        recovery: {
          at: "2026-11-15T12:00:00.000Z",
          steps: [
            {
              detail: "1 process(es) stopped",
              outcome: "done",
              step: "processes",
            },
            {
              detail: "Error: disk is gone",
              outcome: "failed",
              step: "artifacts",
            },
          ],
        },
        root: "/repo/one",
        runs: {
          recent: [
            {
              createdAt: 1,
              id: "rn-1",
              orphaned,
              status: orphaned ? "running" : "complete",
              step: "guides",
              steps: [
                { name: "gather", status: "complete" },
                { name: "write", status: orphaned ? "running" : "complete" },
              ],
            },
            {
              createdAt: 0,
              id: "rn-0",
              orphaned: false,
              status: "complete",
              step: "review",
              steps: [],
            },
          ],
          total: 2,
        },
        schedules: [
          {
            key: "guides",
            kind: null,
            lastFinish: null,
            lastStatus: "complete",
            name: "guides",
            nextDue: null,
            running: 123,
          },
        ],
        sessions: 2,
      },
    ],
  };
}

async function frame(
  data: StatusReport,
  here?: string,
  width = 100
): Promise<string> {
  const setup = await createTestRenderer({ height: 40, width });
  try {
    setup.renderer.root.add(
      createStatusView(setup.renderer, { here, report: data })
    );
    await setup.renderOnce();
    return setup.captureCharFrame();
  } finally {
    setup.renderer.destroy();
  }
}

describe("OpenTUI status", () => {
  test("renders workspaces, schedules, runs and the current workspace", async () => {
    const output = await frame(report(), "ws1");
    for (const value of [
      "MARBLES",
      "/repo/one (here)",
      "guides",
      "complete",
      "runs (2)",
      "rn-1",
    ]) {
      expect(output).toContain(value);
    }
    expect(output).not.toContain("orphaned");
  });

  test("marks orphaned runs and live locks", async () => {
    const output = await frame(report(true));
    expect(output).toContain("orphaned (pid gone)");
    expect(output).toContain("pid 123");
    expect(output).not.toContain("(here)");
  });

  test("renders an empty state at narrow terminal widths", async () => {
    expect(
      await frame(
        { generations: [], process: null, root: "/nowhere", workspaces: [] },
        undefined,
        40
      )
    ).toContain("no workspaces under /nowhere");
  });

  test("provides the same status facts without a renderer for piped output", () => {
    const output = statusText(report(true), "ws1");
    expect(output).toContain("/repo/one (here)");
    expect(output).toContain("orphaned (pid gone)");
    expect(output).toContain("pid 123");
    expect(output).not.toContain("\u001b");
  });

  test("lists each run's steps as its detail", () => {
    const output = statusText(report(), "ws1");
    expect(output).toContain("artifacts: 3");
    expect(output).toContain("  steps: gather [complete] · write [complete]");
  });
});

describe("the last recovery", () => {
  test("is shown step by step, a failed step counted first", () => {
    const text = statusText(report());
    expect(text).toContain(
      "last recovery: 2026-11-15T12:00:00.000Z · 1 step(s) failed"
    );
    expect(text).toContain("  processes  [done] 1 process(es) stopped");
    expect(text).toContain("  artifacts  [failed] Error: disk is gone");
    const none = report();
    const [only] = none.workspaces;
    expect(
      statusText({
        ...none,
        workspaces: [{ ...(only as NonNullable<typeof only>), recovery: null }],
      })
    ).toContain("last recovery: none recorded");
  });
});

describe("the observers and failed deliveries", () => {
  test("show each observer's state and every failed delivery with scope, observer, and last error", () => {
    const text = statusText(report());
    expect(text).toContain("observers");
    expect(text).toContain("notify (tasks)  [idle]");
    expect(text).toContain("deploy (runs)  [2 pending · 1 failed]");
    expect(text).toContain("failed deliveries (1)");
    expect(text).toContain(
      "ws1 · deploy (runs)  run.completed (ev-42) · 2026-11-15T12:00:02.000Z"
    );
    expect(text).toContain("  the webhook is down");
  });
});

function withProcess(alive: boolean): StatusReport {
  return {
    ...report(),
    generations: [
      {
        alive: true,
        number: 3,
        pid: 4242,
        state: alive ? "current" : "retiring",
      },
      { alive: false, number: 2, pid: 4141, state: "retiring" },
      { alive: false, number: 1, pid: 4040, state: "cannot tell" },
    ],
    process: {
      alive,
      artifacts: null,
      config: null,
      host: null,
      pid: 4100,
      socket: "/s.sock",
      startedAt: null,
      version: "0.0.4",
    },
  };
}

describe("the Marbles process and its generations", () => {
  test("are shown in the interactive view as in the text", async () => {
    const output = await frame(withProcess(true));
    expect(output).toContain("marbles process: pid 4100 · v0.0.4 · /s.sock");
    expect(output).toContain("engine generation 3: pid 4242 · current");
    expect(output).toContain("engine generation 1: pid 4040 · cannot tell");
    expect(output).not.toContain("engine generation 2");
    const empty = await frame(
      { ...withProcess(false), workspaces: [] },
      undefined,
      60
    );
    expect(empty).toContain("marbles process: not running");
    expect(empty).toContain("engine generation 3: pid 4242 · retiring");
    expect(empty).toContain("no workspaces under /state");
  });

  test("lists the generations still alive or unproved when the process is not running", () => {
    const text = statusText(withProcess(false));
    expect(text.split("\n").slice(0, 3)).toEqual([
      "marbles process: not running",
      "  engine generation 3: pid 4242 · retiring",
      "  engine generation 1: pid 4040 · cannot tell",
    ]);
    expect(text).not.toContain("engine generation 2");
  });
});

describe("run status", () => {
  describe("statusDisplay", () => {
    it("shows waiting on a person in the warning tone, over the runtime status", () => {
      expect(
        statusDisplay({ attention: "approval", status: "running" })
      ).toEqual({ label: "Waiting for approval", tone: "warning" });
      expect(
        statusDisplay({ attention: "question", status: "running" })
      ).toEqual({ label: "Waiting for answer", tone: "warning" });
    });

    it("colours running, complete, and failed, and leaves the rest neutral", () => {
      expect(
        ["running", "complete", "failed", "paused", "watching"].map(
          (status) => statusDisplay({ status }).tone
        )
      ).toEqual(["info", "success", "error", "neutral", "neutral"]);
      expect(statusDisplay({ status: "queued" }).label).toBe("queued");
    });
  });

  describe("status groups", () => {
    it("separates settled, trigger-holding, and resumable runs", () => {
      const statuses = [
        "queued",
        "running",
        "suspended",
        "paused",
        "complete",
        "failed",
        "cancelled",
      ];
      expect(statuses.filter(isTerminal)).toEqual([
        "complete",
        "failed",
        "cancelled",
      ]);
      expect(statuses.filter(isActive)).toEqual([
        "queued",
        "running",
        "suspended",
      ]);
      expect(statuses.filter(isPaused)).toEqual(["suspended", "paused"]);
    });
  });
});
