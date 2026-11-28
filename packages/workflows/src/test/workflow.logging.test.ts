import { describe, expect, test } from "vitest";
import type { StepContext } from "../step-context";
import type { AuditOutcome, LogSink, TelemetryLogEntry } from "../telemetry";
import { Workflow } from "../workflow";

describe("Workflow logging", () => {
  test("ctx.log lands path-scoped in state telemetry synchronously", async () => {
    let logsSeenImmediately = 0;
    const workflow = Workflow.create<void, "ok">({
      execute: (_input, context: StepContext<void, "ok">) => {
        context.log("info", "starting work", { phase: "begin" });
        logsSeenImmediately = workflow.state.telemetry.logs.length;
        context.log("warn", "heads up");
        return Promise.resolve("ok" as const);
      },
      input: undefined,
      name: "logger",
    });

    await workflow.run();

    expect(logsSeenImmediately).toBe(1);
    const { logs } = workflow.state.telemetry;
    const info = logs.find((entry) => entry.message === "starting work");
    expect(logs).toHaveLength(2);
    expect(info).toMatchObject({
      level: "info",
      metadata: { phase: "begin" },
      path: ["logger"],
    });
    expect(info?.stepId).toBeTypeOf("string");
  });

  test("the swappable sink records lines and settles exactly once", async () => {
    const recorded: TelemetryLogEntry[] = [];
    const settled: AuditOutcome[] = [];
    const sink: LogSink = {
      record: (entry) => recorded.push(entry),
      settle: (outcome) => settled.push(outcome),
    };
    const workflow = Workflow.create<void, "ok">({
      execute: (_input, context: StepContext<void, "ok">) => {
        context.log("info", "one");
        context.log("error", "two");
        return Promise.resolve("ok" as const);
      },
      input: undefined,
      name: "audited",
    });
    workflow.setAuditSink(sink);
    workflow.setRunId("rn_durable_123");

    await workflow.run();

    expect(recorded.map((entry) => entry.message)).toEqual(["one", "two"]);
    expect(settled).toEqual([
      expect.objectContaining({
        runId: "rn_durable_123",
        status: "complete",
      }),
    ]);
  });

  test("injectable now controls timestamps across Workflow, Snapshot, Channels, and Telemetry", async () => {
    let tick = Date.UTC(2026, 0, 1, 0, 0, 0);
    const now = () => {
      const current = tick;
      tick += 1000;
      return current;
    };

    const workflow = Workflow.create<void, "ok">({
      execute: (_input, context: StepContext<void, "ok">) => {
        context.log("info", "deterministic");
        return Promise.resolve("ok" as const);
      },
      input: undefined,
      name: "clocked",
      now,
    });

    await workflow.run();

    expect(workflow.state.createdAt.startsWith("2026-01-01T00:00:")).toBe(true);
    expect(workflow.state.completedAt?.startsWith("2026-01-01T00:00:")).toBe(
      true
    );
    expect(
      workflow.state.telemetry.logs[0]?.at.startsWith("2026-01-01T00:00:")
    ).toBe(true);
    expect(
      workflow.root.state.steps.clocked?.startedAt?.startsWith(
        "2026-01-01T00:00:"
      )
    ).toBe(true);
    await workflow.dispose();
  });
});
