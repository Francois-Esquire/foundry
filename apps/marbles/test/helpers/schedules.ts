import { type Occurrence, ScheduleDispatch } from "@foundry/scheduling";
import { run, step } from "@foundry.sh/marbles";
import { Effect } from "effect";
import { runStoreEffect } from "~/lib/runs/records";
import type { ScheduledEngine } from "~/lib/schedule";
import type { ScheduleDispatcher } from "~/lib/schedule/dispatch";
import { runScheduler } from "~/lib/schedule/loop";
import type { Schedule } from "~/lib/schedule/triggers";

export function every(key: string, ms: number, workflow = key): Schedule {
  return {
    input: null,
    key,
    kind: "schedule",
    label: key,
    trigger: { kind: "interval", ms },
    workflow,
  };
}

export function holdUntilAborted(started: { resolve(): void }) {
  return step("hold").do(async () => {
    started.resolve();
    const { signal } = run;
    if (!signal) {
      throw new Error("expected active run signal");
    }
    await new Promise((resolve) =>
      signal.addEventListener("abort", resolve, { once: true })
    );
    signal.throwIfAborted();
  });
}

export function submitThroughDispatcher(
  dispatcher: ScheduleDispatcher,
  scheduleId: string,
  idempotencyKey: string
): Promise<{ readonly jobId: string }> {
  return Effect.runPromise(
    Effect.flatMap(ScheduleDispatch, (dispatch) =>
      dispatch.submit({
        idempotencyKey,
        scheduledFor: 1,
        scheduleId,
        target: { handler: { name: scheduleId }, input: null },
      })
    ).pipe(Effect.provide(dispatcher.layer))
  );
}

export async function flushTurns(turns = 5): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

export interface RunningScheduler {
  readonly done: Promise<void>;
  readonly lines: string[];
  stop(): Promise<void>;
}

export function startScheduler(
  engine: ScheduledEngine,
  options: { readonly cancel?: AbortSignal } = {}
): RunningScheduler {
  const controller = new AbortController();
  const lines: string[] = [];
  const done = runScheduler(engine, {
    ...options,
    print: (line) => lines.push(line),
    signal: controller.signal,
  });
  return {
    done,
    lines,
    stop: async () => {
      controller.abort();
      await done;
    },
  };
}

export async function occurrencesOf(
  engine: Pick<ScheduledEngine, "triggers">,
  key: string
): Promise<readonly Occurrence[]> {
  const store = await engine.triggers.schedules();
  return await runStoreEffect(store.listOccurrences({ scheduleId: key }));
}
