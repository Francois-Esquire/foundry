import type {
  StorageObserver,
  StorageSubscription,
} from "@foundry/core/storage";
import { systemClock, type Timestamp } from "@foundry/lib/time";

export function polling(intervalMs = 1000): StorageObserver {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error("Polling interval must be positive");
  }
  return {
    watch(_root, changed) {
      const timer = setInterval(changed, intervalMs);
      return Promise.resolve({
        close() {
          clearInterval(timer);
          return Promise.resolve();
        },
      });
    },
  };
}

export function nextWorkspaceObservation(
  previous: Timestamp,
  requested: Timestamp = systemClock()
): Timestamp {
  return Math.max(previous + 1, requested);
}

export interface ObserveOptions {
  readonly shouldCancel?: () => boolean;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

export async function observe(
  subscribe: (
    changed: () => void,
    failed: (error: unknown) => void
  ) => Promise<StorageSubscription | undefined>,
  refresh: () => Promise<unknown>,
  failed: (error: unknown) => void,
  options: ObserveOptions = {}
): Promise<StorageSubscription | undefined> {
  let stopped = false;
  let dirty = false;
  let ready = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let cycle: ReturnType<typeof Promise.withResolvers<void>> | undefined;

  function ensureCycle(): void {
    if (cycle === undefined) {
      cycle = Promise.withResolvers<void>();
      if (options.waitUntil !== undefined) {
        try {
          options.waitUntil(cycle.promise);
        } catch (error) {
          failed(error);
        }
      }
    }
  }

  function finishCycleIfIdle(): void {
    if (
      cycle !== undefined &&
      running === undefined &&
      timer === undefined &&
      !dirty
    ) {
      const done = cycle;
      cycle = undefined;
      done.resolve();
    }
  }

  function schedule(): void {
    if (stopped || timer !== undefined) {
      return;
    }
    ensureCycle();
    timer = setTimeout(() => {
      timer = undefined;
      run();
    }, 50);
  }

  async function drain(): Promise<void> {
    if (stopped) {
      return;
    }
    dirty = false;
    try {
      await refresh();
    } catch (error) {
      failed(error);
    }
  }

  function run(): Promise<void> {
    if (running === undefined) {
      ensureCycle();
      running = drain().finally(() => {
        running = undefined;
        if (!stopped && dirty) {
          schedule();
        } else {
          dirty = false;
          finishCycleIfIdle();
        }
      });
    }
    return running;
  }

  function changed(): void {
    if (stopped) {
      return;
    }
    dirty = true;
    // biome-ignore lint/suspicious/noUnnecessaryConditions: Provider callbacks can run before or after subscription initialization.
    if (!ready) {
      return;
    }
    ensureCycle();
    if (running === undefined && timer === undefined) {
      schedule();
    }
  }

  const subscription = await subscribe(changed, failed);
  if (!subscription) {
    return;
  }
  if (options.shouldCancel?.() === true) {
    stopped = true;
    await subscription.close();
    return;
  }
  ready = true;
  dirty = true;
  await run();
  let closing: Promise<void> | undefined;
  return {
    close() {
      closing ??= (async () => {
        stopped = true;
        dirty = false;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        try {
          await subscription.close();
        } finally {
          await running;
          finishCycleIfIdle();
        }
      })();
      return closing;
    },
  };
}
