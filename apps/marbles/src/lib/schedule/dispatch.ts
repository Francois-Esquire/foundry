import { withAbort } from "@foundry/lib/abort";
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
  readonly #jobs = new Map<string, string>();
  readonly #handoffs = new Set<Promise<void>>();
  readonly #cancellations = new Map<string, Promise<void>>();
  readonly #cancelOutcome = new Map<string, "failed" | "ok">();
  readonly #stopping = new AbortController();
  readonly #onCancel: () => void;

  constructor(engine: ScheduledEngine, options: DispatcherOptions) {
    this.#engine = engine;
    this.#options = options;
    this.#onCancel = () => this.#cancelOpen();
    options.cancel.addEventListener("abort", this.#onCancel, { once: true });
  }

  get layer(): Layer.Layer<ScheduleDispatch> {
    const { print } = this.#options;
    return Layer.merge(
      Layer.succeed(
        ScheduleDispatch,
        ScheduleDispatch.of({
          cancel: (jobId) => dispatchEffect(() => this.#cancel(jobId)),
          status: (jobId) => dispatchEffect(() => this.#status(jobId)),
          submit: (request) =>
            Effect.uninterruptibleMask((restore) =>
              Effect.flatMap(
                restore(dispatchEffect(() => this.#prepare(request))),
                (prepared) =>
                  "jobId" in prepared
                    ? Effect.succeed(prepared)
                    : dispatchEffect(() =>
                        this.#handoff(request.idempotencyKey, prepared)
                      )
              )
            ),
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
    try {
      for (;;) {
        if (this.#options.cancel.aborted) {
          this.#cancelOpen();
        }
        if (this.#handoffs.size > 0) {
          await Promise.allSettled([...this.#handoffs]);
          continue;
        }
        if (this.#cancellations.size > 0) {
          await Promise.allSettled([...this.#cancellations.values()]);
          continue;
        }
        const pending = this.#pendingOpen();
        if (pending.length === 0) {
          return;
        }
        await this.#waitForPending(pending);
      }
    } finally {
      this.#options.cancel.removeEventListener("abort", this.#onCancel);
    }
  }

  #pendingOpen(): Promise<unknown>[] {
    const pending: Promise<unknown>[] = [];
    for (const [id, ending] of this.#open) {
      if (
        this.#options.cancel.aborted &&
        this.#cancelOutcome.get(id) === "failed"
      ) {
        continue;
      }
      if (
        !this.#options.cancel.aborted &&
        this.#engine.executions.get(id)?.status === "suspended"
      ) {
        continue;
      }
      pending.push(ending);
    }
    return pending;
  }

  async #waitForPending(pending: readonly Promise<unknown>[]): Promise<void> {
    if (this.#options.cancel.aborted) {
      await Promise.allSettled(pending);
      return;
    }
    const changed = Promise.withResolvers<void>();
    const wake = () => changed.resolve();
    const unwatch = this.#engine.executions.watch(wake);
    const onCancel = () => {
      this.#cancelOpen();
      wake();
    };
    this.#options.cancel.addEventListener("abort", onCancel, { once: true });
    try {
      await Promise.race([Promise.allSettled(pending), changed.promise]);
    } finally {
      unwatch();
      this.#options.cancel.removeEventListener("abort", onCancel);
    }
  }

  async #prepare({
    idempotencyKey,
    scheduleId,
  }: DispatchRequest): Promise<Schedule | { readonly jobId: string }> {
    const known = this.#jobs.get(idempotencyKey);
    if (known !== undefined) {
      return { jobId: known };
    }
    return await this.#live(scheduleId);
  }

  async #handoff(
    idempotencyKey: string,
    schedule: Schedule
  ): Promise<{ readonly jobId: string }> {
    this.#refuseWhenStopped();
    const launching = this.#launch(idempotencyKey, schedule);
    const tracked = launching.then(
      () => undefined,
      () => undefined
    );
    this.#handoffs.add(tracked);
    try {
      return await launching;
    } finally {
      this.#handoffs.delete(tracked);
    }
  }

  async #launch(
    idempotencyKey: string,
    schedule: Schedule
  ): Promise<{ readonly jobId: string }> {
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
    const schedules = await withAbort(
      this.#engine.schedules(),
      this.#stopping.signal,
      () => new Error("the schedule loop is stopping")
    );
    const schedule = schedules.find(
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
          const target = await startPending(this.#engine, schedule.key, launch);
          this.#track(target.id, target.result);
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

  #track(id: string, ending: Promise<unknown>): void {
    const settled = ending.then(
      () => undefined,
      () => undefined
    );
    this.#open.set(id, settled);
    settled
      .finally(() => {
        this.#open.delete(id);
        this.#cancelOutcome.delete(id);
      })
      .catch(() => undefined);
    if (this.#options.cancel.aborted) {
      this.#cancelOpen();
    }
  }

  #cancelOpen(): void {
    for (const id of this.#open.keys()) {
      if (this.#cancelOutcome.has(id) || this.#cancellations.has(id)) {
        continue;
      }
      this.#cancel(id, true).catch((error: unknown) => {
        this.#options.print(
          `[schedule] cancelling ${id} failed: ${String(error)}`
        );
      });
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

  async #cancel(jobId: string, shutdown = false): Promise<void> {
    if (refusedAt(jobId) !== undefined) {
      return;
    }
    const pending = this.#cancellations.get(jobId);
    if (pending !== undefined) {
      if (!shutdown) {
        return await pending;
      }
      try {
        await pending;
        if (this.#open.has(jobId)) {
          this.#cancelOutcome.set(jobId, "ok");
        }
      } catch (error) {
        if (this.#open.has(jobId)) {
          this.#cancelOutcome.set(jobId, "failed");
        }
        throw error;
      }
      return;
    }
    const cancelling = Promise.resolve()
      .then(() => this.#engine.cancel(jobId))
      .then(
        () => {
          if (shutdown && this.#open.has(jobId)) {
            this.#cancelOutcome.set(jobId, "ok");
          }
        },
        (error: unknown) => {
          if (shutdown && this.#open.has(jobId)) {
            this.#cancelOutcome.set(jobId, "failed");
          }
          throw error;
        }
      )
      .finally(() => {
        if (this.#cancellations.get(jobId) === cancelling) {
          this.#cancellations.delete(jobId);
        }
      });
    this.#cancellations.set(jobId, cancelling);
    await cancelling;
  }
}
