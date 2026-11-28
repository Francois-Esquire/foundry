import {
  Deferred,
  Duration,
  Effect,
  Exit,
  TestClock,
  TestContext,
} from "effect";
import { describe, expect, test } from "vitest";
import { toSchedule } from "../retry-schedule";
import { StepSnapshotSchema } from "../schema";
import { Step } from "../step";
import { Workflow } from "../workflow";
import { scheduleDelaysMs } from "./helpers/run-context";

describe("Retry, Schema, Determinism & Parallel concurrency", () => {
  test("BackoffStrategy.max caps exponential, linear, and jittered delays", async () => {
    const exp = await scheduleDelaysMs(
      toSchedule({
        backoff: { factor: 2, initial: 100, kind: "exponential", max: 250 },
        maxAttempts: 6,
      }),
      5
    );
    expect(exp).toEqual([100, 200, 250, 250, 250]);

    const lin = await scheduleDelaysMs(
      toSchedule({
        backoff: { initial: 100, kind: "linear", max: 180, step: 50 },
        maxAttempts: 5,
      }),
      4
    );
    expect(lin).toEqual([150, 180, 180, 180]);

    const jit = await scheduleDelaysMs(
      toSchedule({
        backoff: { initial: 100, kind: "jittered", max: 150 },
        maxAttempts: 8,
      }),
      7
    );
    expect(jit).toHaveLength(7);
    for (const delay of jit) {
      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThanOrEqual(150);
    }
  });

  test("RetryPolicy.maxElapsed halts retries before exceeding the elapsed budget", async () => {
    const runAttempts = async (policy: Parameters<typeof toSchedule>[0]) => {
      let attempts = 0;
      const schedule = toSchedule(policy);
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.fork(
            Effect.suspend(() => {
              attempts += 1;
              return Effect.fail(new Error(`attempt-${attempts}`));
            }).pipe(Effect.retry(schedule), Effect.either)
          );
          for (let i = 0; i < 20; i += 1) {
            yield* TestClock.adjust(Duration.millis(50));
          }
          return yield* fiber.await;
        }).pipe(Effect.provide(TestContext.TestContext))
      );
      expect(Exit.isSuccess(result)).toBe(true);
      return attempts;
    };

    expect(
      await runAttempts({
        backoff: { delay: 40, kind: "fixed" },
        maxAttempts: 10,
        maxElapsed: 100,
      })
    ).toBe(3);

    expect(
      await runAttempts({
        backoff: { delay: 150, kind: "fixed" },
        maxAttempts: 5,
        maxElapsed: 100,
      })
    ).toBe(1);

    expect(
      await runAttempts({
        maxAttempts: 5,
        maxElapsed: 0,
      })
    ).toBe(1);
  });

  test("RetryPolicy.maxElapsed includes attempt 1 duration so a 100ms attempt 1 never runs attempt 2 with maxElapsed 50", async () => {
    let attempts = 0;
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const attempt1Entered = yield* Deferred.make<void>();
        const releaseAttempt1 = yield* Deferred.make<void>();
        const step = Step.create<void, string>({
          config: {
            retry: {
              maxAttempts: 5,
              maxElapsed: 50,
            },
          },
          execute: async () => {
            attempts += 1;
            if (attempts === 1) {
              Effect.runSync(Deferred.succeed(attempt1Entered, undefined));
              await Effect.runPromise(Deferred.await(releaseAttempt1));
            }
            throw new Error(`boom-${attempts}`);
          },
          input: undefined,
          name: "slow-first-attempt",
        });

        const fiber = yield* Effect.fork(
          step.executable
            .drive(
              { channels: step.channels, composer: step.composer },
              step as Step<unknown, string>,
              { stepMode: true }
            )
            .pipe(Effect.either)
        );
        yield* Deferred.await(attempt1Entered);
        yield* TestClock.adjust(Duration.millis(100));
        yield* Deferred.succeed(releaseAttempt1, undefined);
        const result = yield* fiber.await;
        yield* Effect.promise(() => step.dispose());
        return result;
      }).pipe(Effect.provide(TestContext.TestContext))
    );

    expect(Exit.isSuccess(outcome)).toBe(true);
    expect(attempts).toBe(1);
  });

  test("Workflow.attach applies injected now clock to initial createdAt timestamp", async () => {
    const fixedNow = Date.UTC(2030, 4, 15, 12, 30, 0);
    const step = Step.create<null, string>({
      execute: async () => "ok",
      input: null,
      name: "clocked",
    });
    const wf = Workflow.attach(step, null, { now: () => fixedNow });
    try {
      expect(wf.state.createdAt).toBe("2030-05-15T12:30:00.000Z");
    } finally {
      await wf.dispose();
    }
  });

  test("StepSnapshotSchema preserves all SuspensionState fields", () => {
    const parsed = StepSnapshotSchema.parse({
      attempt: 1,
      name: "approve",
      namespace: "root",
      status: "suspended",
      suspendedAt: "2026-01-01T00:00:00.000Z",
      suspension: {
        correlationId: "corr-1",
        kind: "approval",
        meta: { reviewer: "alice" },
        name: "approve",
        occurrence: 2,
        reason: "sign-off",
        request: { amount: 50 },
        stepPath: ["root", "approve"],
        suspendedAt: "2026-01-01T00:00:00.000Z",
      },
    });

    expect(parsed.suspension).toEqual({
      correlationId: "corr-1",
      kind: "approval",
      meta: { reviewer: "alice" },
      name: "approve",
      occurrence: 2,
      reason: "sign-off",
      request: { amount: 50 },
      stepPath: ["root", "approve"],
      suspendedAt: "2026-01-01T00:00:00.000Z",
    });
  });

  test("Step.#assertSerializable behaves identically when NODE_ENV=production", async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const step = Step.create<void, unknown>({
        execute: async () => {
          const cycle: Record<string, unknown> = {};
          cycle.self = cycle;
          return cycle;
        },
        input: undefined,
        name: "cyclic-prod",
      });
      await expect(step.run()).rejects.toBeInstanceOf(TypeError);
    } finally {
      process.env.NODE_ENV = previous;
    }
  });

  test("Composer.#parallel enforces the concurrency cap option", async () => {
    let active = 0;
    let peak = 0;

    const makeArm = (id: number) => ({
      input: id,
      step: Step.create<unknown, unknown>({
        execute: async (value) => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((resolve) => setTimeout(resolve, 15));
          active -= 1;
          return (value as number) * 10;
        },
        input: 0,
        name: `arm-${id}`,
      }),
    });

    const root = Step.create<void, Record<string, unknown>>({
      execute: async (_input, ctx) =>
        ctx.parallel(
          {
            a: makeArm(1),
            b: makeArm(2),
            c: makeArm(3),
            d: makeArm(4),
            e: makeArm(5),
          },
          { concurrency: 2, name: "bounded-par" }
        ),
      input: undefined,
      name: "par-root",
    });

    const out = await root.run();
    expect(out).toEqual({ a: 10, b: 20, c: 30, d: 40, e: 50 });
    expect(peak).toBeLessThanOrEqual(2);
    await root.dispose();
  });
});
