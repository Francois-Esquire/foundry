import { expect, test } from "vitest";
import type { RunSnapshot } from "~/model/dashboard";
import { triageRuns } from "~/tui/state/control-room/attention";
import { signal } from "~/tui/state/control-room/workflow";
import { dashboardSnapshot } from "../stories/fixtures/snapshot";

const [, template] = dashboardSnapshot.runs;

function run(overrides: Partial<RunSnapshot>): RunSnapshot {
  if (!template) {
    throw new Error("Missing run fixture");
  }
  return { ...template, steps: [], ...overrides };
}

function at(createdAt: number) {
  return { createdAt, endedAt: createdAt + 1, startedAt: createdAt };
}

test("a failure is judged within its own workspace even when run ids repeat", () => {
  const alpha = { id: "ws-alpha", name: "alpha" };
  const beta = { id: "ws-beta", name: "beta" };
  const supersededInAlpha = run({
    definitionId: "deploy",
    id: "run-1",
    status: "failed",
    timing: at(1),
    workspace: alpha,
  });
  const recoveredInAlpha = run({
    definitionId: "deploy",
    id: "run-2",
    status: "complete",
    timing: at(2),
    workspace: alpha,
  });
  const failingInBeta = run({
    definitionId: "deploy",
    id: "run-1",
    status: "failed",
    timing: at(1),
    workspace: beta,
  });
  const triage = triageRuns([
    supersededInAlpha,
    recoveredInAlpha,
    failingInBeta,
  ]);
  expect(triage.needsOperator(failingInBeta), "beta's failure").toBe(true);
  expect(triage.needsOperator(supersededInAlpha), "alpha's old failure").toBe(
    false
  );
  expect(
    triage.counts([supersededInAlpha, recoveredInAlpha, failingInBeta])
  ).toEqual({ failed: 1, needYou: 0, queued: 0, running: 0 });
});

test("skipped runs settle instead of counting as queued", () => {
  const skipped = run({ id: "run-skipped", status: "skipped" });
  const queued = run({ id: "run-queued", status: "queued" });
  const triage = triageRuns([skipped, queued]);
  expect(triage.isActive(skipped), "skipped is not live").toBe(false);
  expect(triage.needsOperator(skipped), "skipped needs nobody").toBe(false);
  expect([skipped, queued].toSorted(triage.byUrgency), "order").toEqual([
    queued,
    skipped,
  ]);
  expect(triage.counts([skipped, queued])).toEqual({
    failed: 0,
    needYou: 0,
    queued: 1,
    running: 0,
  });
});

test("a failure is kept when no later run of its workflow can be shown to supersede it", () => {
  for (const timing of [at(5), undefined]) {
    const failed = run({ definitionId: "api", id: "run-f", status: "failed" });
    const passed = run({
      definitionId: "api",
      id: "run-p",
      status: "complete",
    });
    const tied = [
      { ...passed, timing },
      { ...failed, timing },
    ];
    for (const runs of [tied, tied.toReversed()]) {
      const triage = triageRuns(runs);
      const failure = runs.find((item) => item.status === "failed");
      expect(
        failure && triage.needsOperator(failure),
        `tie at ${String(timing?.createdAt)}`
      ).toBe(true);
    }
  }
});

test("runs in one tier are ordered newest first", () => {
  const older = run({ id: "run-old", status: "running", timing: at(1) });
  const newer = run({ id: "run-new", status: "running", timing: at(2) });
  const untimed = run({
    id: "run-untimed",
    status: "running",
    timing: undefined,
  });
  const { byUrgency } = triageRuns([older, untimed, newer]);
  expect([older, untimed, newer].toSorted(byUrgency)).toEqual([
    newer,
    older,
    untimed,
  ]);
});

test("paused and suspended work shows the warning mark wherever it is drawn", () => {
  for (const status of ["paused", "suspended"]) {
    expect(signal({ status }), status).toEqual({
      color: "warning",
      label: status,
      mark: "◆",
    });
  }
  expect(signal({ status: "queued" }).mark, "queued stays hollow").toBe("○");
});
