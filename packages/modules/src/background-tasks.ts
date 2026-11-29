export type WaitUntil = (promise: Promise<unknown>) => void;

export interface BackgroundTasks {
  drain(): Promise<void>;
  readonly pending: number;
  track(promise: Promise<unknown>): Promise<void>;
}

export function createBackgroundTasks(waitUntil?: WaitUntil): BackgroundTasks {
  const inflight = new Set<Promise<void>>();

  return {
    async drain(): Promise<void> {
      while (inflight.size > 0) {
        await Promise.allSettled([...inflight]);
      }
    },
    get pending(): number {
      return inflight.size;
    },
    track(promise: Promise<unknown>): Promise<void> {
      const settled = promise.then(
        () => undefined,
        () => undefined
      );
      inflight.add(settled);
      const cleanup = settled.finally(() => {
        inflight.delete(settled);
      });
      waitUntil?.(cleanup);
      return cleanup;
    },
  };
}
