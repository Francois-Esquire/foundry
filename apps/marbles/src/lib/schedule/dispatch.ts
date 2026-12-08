import {
  DispatchError,
  type DispatchRequest,
  type DispatchStatus,
  ScheduleDispatch,
} from "@foundry/scheduling";
import { Effect, Layer, Logger } from "effect";
import type { Launched } from "~/lib/runs";
import type { Launch } from "~/lib/runs/launch";
import type { ScheduledEngine } from "~/lib/schedule";
import {
  outcomeOf,
  pendingMonitorLaunch,
  pendingOf,
  startPending,
  startScheduled,
} from "~/lib/schedule";
import type { Schedule } from "~/lib/schedule/triggers";

const REFUSED = /^refused-(\d+)-/;
const SUSPENDED_POLL_MS = 250;
const MAX_CANCELLATION_ATTEMPTS = 3;

const refusedJob = (key: string) => `refused-${String(Date.now())}-${key}`;

export function refusedAt(jobId: string): number | undefined {
  const at = REFUSED.exec(jobId)?.[1];
  return at === undefined ? undefined : Number(at);
}

export interface DispatcherOptions {
  readonly cancel: AbortSignal;
  readonly print: (line: string) => void;
}

interface Followed {
  ended: boolean;
  failed: boolean;
}

const dispatchEffect = <A>(call: () => Promise<A>) =>
  Effect.tryPromise({
    catch: (cause) => new DispatchError({ cause }),
    try: call,
  });

const logLine = (message: unknown): string =>
  (Array.isArray(message) ? message : [message]).map(String).join(" ");

export class ScheduleDispatcher {
  readonly #engine: ScheduledEngine;
  readonly #options: DispatcherOptions;
  readonly #followed = new Map<string, Followed>();
  readonly #open = new Map<string, Promise<unknown>>();
  readonly #handoffs = new Set<Promise<void>>();
  readonly #cancellations = new Map<string, Promise<void>>();
  readonly #cancelled = new Set<string>();
  readonly #jobs = new Map<string, string>();
  readonly #stopping = new AbortController();

  constructor(engine: ScheduledEngine, options: DispatcherOptions) {
    this.#engine = engine;
    this.#options = options;
    options.cancel.addEventListener(
      "abort",
      () => {
        this.#startOpenCancellations();
      },
      { once: true }
    );
  }

  get layer(): Layer.Layer<ScheduleDispatch> {
    const { print } = this.#options;
    return Layer.merge(
      Layer.succeed(
        ScheduleDispatch,
        ScheduleDispatch.of({
          cancel: (jobId) => dispatchEffect(() => this.#cancel(jobId)),
          status: (jobId) => dispatchEffect(() => this.#status(jobId)),
          submit: (request) => this.#submit(request),
        })
      ),
      Logger.layer([
        Logger.make(({ message }) => print(`[schedule] ${logLine(message)}`)),
      ])
    );
  }

  stop(): void {
    this.#stopping.abort();
  }

  async drain(): Promise<void> {
    this.stop();
    const attempts = new Map<string, number>();
    const exhausted = new Map<string, unknown>();
    for (;;) {
      if (this.#options.cancel.aborted) {
        this.#startOpenCancellations(exhausted);
      }
      if (await this.#drainCancellations(attempts, exhausted)) {
        continue;
      }
      if (this.#handoffs.size > 0) {
        await Promise.allSettled([...this.#handoffs]);
        continue;
      }
      const running = this.#runningOpen(exhausted);
      if (running.length === 0) {
        if (exhausted.size > 0) {
          throw new AggregateError(
            [...exhausted.values()],
            "Unable to cancel scheduled runs during shutdown"
          );
        }
        return;
      }
      await Promise.race([
        Promise.allSettled(running),
        new Promise((resolve) => setTimeout(resolve, SUSPENDED_POLL_MS)),
      ]);
    }
  }

  async #drainCancellations(
    attempts: Map<string, number>,
    exhausted: Map<string, unknown>
  ): Promise<boolean> {
    const cancelling = [...this.#cancellations.entries()];
    if (cancelling.length === 0) {
      return false;
    }
    const outcomes = await Promise.allSettled(
      cancelling.map(([, pending]) => pending)
    );
    let retryable = false;
    for (const [index, outcome] of outcomes.entries()) {
      const entry = cancelling[index];
      if (entry === undefined) {
        continue;
      }
      const [id] = entry;
      if (outcome.status === "fulfilled") {
        attempts.delete(id);
        continue;
      }
      if (!this.#options.cancel.aborted) {
        continue;
      }
      const count = (attempts.get(id) ?? 0) + 1;
      attempts.set(id, count);
      if (count >= MAX_CANCELLATION_ATTEMPTS) {
        exhausted.set(id, outcome.reason);
      } else {
        retryable = true;
      }
    }
    if (retryable) {
      await new Promise((resolve) => setTimeout(resolve, SUSPENDED_POLL_MS));
    }
    return true;
  }

  #runningOpen(exhausted: ReadonlyMap<string, unknown>): Promise<unknown>[] {
    return [...this.#open]
      .filter(
        ([id]) =>
          !exhausted.has(id) &&
          this.#engine.executions.get(id)?.status !== "suspended"
      )
      .map(([, ending]) => ending);
  }

  #submit({
    idempotencyKey,
    scheduleId,
  }: DispatchRequest): Effect.Effect<
    { readonly jobId: string },
    DispatchError
  > {
    return Effect.suspend(() => {
      const known = this.#jobs.get(idempotencyKey);
      if (known !== undefined) {
        return Effect.succeed({ jobId: known });
      }
      return dispatchEffect(() => this.#live(scheduleId)).pipe(
        Effect.flatMap((schedule) =>
          // Track a launched run before shutdown can interrupt dispatch.
          dispatchEffect(() => this.#launch(schedule, idempotencyKey)).pipe(
            Effect.uninterruptible
          )
        )
      );
    });
  }

  async #launch(
    schedule: Schedule,
    idempotencyKey: string
  ): Promise<{ readonly jobId: string }> {
    const known = this.#jobs.get(idempotencyKey);
    if (known !== undefined) {
      return { jobId: known };
    }
    this.#refuseWhenStopped();
    const { print } = this.#options;
    print(`[schedule] ${schedule.key} → ${schedule.workflow}`);
    let started: Launched<unknown>;
    try {
      started = await startScheduled(this.#engine, schedule, idempotencyKey);
    } catch (error) {
      print(`[schedule] ${schedule.key} failed: ${String(error)}`);
      return this.#remember(idempotencyKey, refusedJob(idempotencyKey));
    }
    this.#follow(schedule, started);
    return this.#remember(idempotencyKey, started.id);
  }

  #remember(key: string, jobId: string): { readonly jobId: string } {
    this.#jobs.set(key, jobId);
    return { jobId };
  }

  #forget(jobId: string): void {
    this.#followed.delete(jobId);
    for (const [key, known] of this.#jobs) {
      if (known === jobId) {
        this.#jobs.delete(key);
      }
    }
  }

  async #live(scheduleId: string): Promise<Schedule> {
    this.#refuseWhenStopped();
    const schedule = (await this.#engine.schedules()).find(
      (candidate) => candidate.key === scheduleId
    );
    if (schedule === undefined) {
      throw new Error(`"${scheduleId}" is no longer scheduled`);
    }
    this.#refuseWhenStopped();
    return schedule;
  }

  #refuseWhenStopped(): void {
    if (this.#stopping.signal.aborted) {
      throw new Error("the schedule loop is stopping");
    }
  }

  #follow(schedule: Schedule, started: Launched<unknown>): void {
    const followed: Followed = { ended: false, failed: false };
    this.#followed.set(started.id, followed);
    const done = (async () => {
      try {
        let launch: Launch | undefined;
        try {
          launch = pendingOf(schedule, await started.result);
        } catch (error) {
          followed.failed = true;
          this.#options.print(
            `[schedule] ${schedule.key} failed: ${String(error)}`
          );
          if (schedule.kind === "monitor" && !this.#stopping.signal.aborted) {
            launch = await pendingMonitorLaunch(this.#engine, schedule.key);
          }
        }
        if (launch !== undefined && !this.#stopping.signal.aborted) {
          await this.#handoff(schedule.key, launch);
        }
      } catch (error) {
        followed.failed = true;
        this.#options.print(
          `[schedule] ${schedule.key} failed: ${String(error)}`
        );
      } finally {
        followed.ended = true;
      }
    })();
    this.#track(started.id, done);
  }

  #handoff(key: string, launch: Launch): Promise<void> {
    const handoff = (async () => {
      const target = await startPending(this.#engine, key, launch);
      this.#track(target.id, target.result);
    })();
    const tracked = handoff.then(
      () => {
        this.#handoffs.delete(tracked);
      },
      () => {
        this.#handoffs.delete(tracked);
      }
    );
    this.#handoffs.add(tracked);
    return handoff;
  }

  #track(id: string, ending: Promise<unknown>): void {
    const settled = ending.then(
      () => undefined,
      () => undefined
    );
    this.#open.set(id, settled);
    settled
      .finally(() => {
        this.#open.delete(id);
        if (!this.#cancellations.has(id)) {
          this.#cancelled.delete(id);
        }
      })
      .catch(() => undefined);
    if (this.#options.cancel.aborted) {
      this.#cancelTracked(id);
    }
  }

  #cancelTracked(id: string): void {
    if (this.#cancellations.has(id) || this.#cancelled.has(id)) {
      return;
    }
    this.#cancel(id).catch(() => undefined);
  }

  #startOpenCancellations(skip?: ReadonlyMap<string, unknown>): void {
    for (const id of this.#open.keys()) {
      if (!skip?.has(id)) {
        this.#cancelTracked(id);
      }
    }
  }

  async #status(jobId: string): Promise<DispatchStatus> {
    const refused = refusedAt(jobId);
    if (refused !== undefined) {
      this.#forget(jobId);
      return { kind: "settled", outcome: "failed", settledAt: refused };
    }
    const followed = this.#followed.get(jobId);
    if (followed?.ended === false) {
      return { kind: "open" };
    }
    const run = await this.#engine.executions.peek(jobId);
    if (run === undefined) {
      this.#forget(jobId);
      return { kind: "settled", outcome: "cancelled", settledAt: Date.now() };
    }
    const outcome = outcomeOf(run.status);
    if (outcome === undefined) {
      return { kind: "open" };
    }
    this.#forget(jobId);
    return {
      kind: "settled",
      outcome: followed?.failed === true ? "failed" : outcome,
      settledAt: Date.parse(
        run.timestamps.settledAt ?? run.timestamps.updatedAt
      ),
    };
  }

  async #cancel(jobId: string): Promise<void> {
    if (refusedAt(jobId) !== undefined) {
      return;
    }
    const pending = this.#cancellations.get(jobId);
    if (pending !== undefined) {
      return await pending;
    }
    const cancelling = Promise.resolve()
      .then(() => this.#engine.cancel(jobId))
      .then(() => {
        this.#cancelled.add(jobId);
      })
      .finally(() => {
        if (this.#cancellations.get(jobId) === cancelling) {
          this.#cancellations.delete(jobId);
        }
        if (!this.#open.has(jobId)) {
          this.#cancelled.delete(jobId);
        }
      });
    this.#cancellations.set(jobId, cancelling);
    await cancelling;
  }
}
