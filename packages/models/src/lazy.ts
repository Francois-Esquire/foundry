export interface RetryableLazy<T> {
  current(): Promise<T> | undefined;
  get(): Promise<T>;
}

export function createRetryableLazy<T>(
  load: () => Promise<T> | T
): RetryableLazy<T> {
  let cached: Promise<T> | undefined;
  return {
    current: () => cached,
    get: () => {
      if (cached === undefined) {
        const pending = Promise.resolve().then(load);
        cached = pending;
        pending.catch(() => {
          if (cached === pending) {
            cached = undefined;
          }
        });
      }
      return cached;
    },
  };
}
