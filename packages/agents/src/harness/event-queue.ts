export interface EventQueueOptions {
  readonly maxBuffer?: number;
  readonly onCancel?: () => void;
  readonly signal?: AbortSignal;
}

export interface EventQueue<T> {
  readonly cancelled: boolean;
  close(): void;
  enqueue(item: T): Promise<boolean>;
  iterator(): AsyncIterator<T>;
}

export function createEventQueue<T>(
  options: EventQueueOptions = {}
): EventQueue<T> {
  const maxBuffer = validateMaxBuffer(options.maxBuffer);
  const items: T[] = [];
  const readWaiters: ((result: IteratorResult<T>) => void)[] = [];
  const writeWaiters: {
    readonly item: T;
    readonly resolve: (accepted: boolean) => void;
  }[] = [];
  let closed = false;
  let cancelled = false;
  let aborted = options.signal?.aborted === true;
  let cancelNotified = false;

  const rejectWriteWaiters = () => {
    let writer = writeWaiters.shift();
    while (writer) {
      writer.resolve(false);
      writer = writeWaiters.shift();
    }
  };

  const onAbort = () => {
    aborted = true;
    rejectWriteWaiters();
  };
  if (options.signal && !aborted) {
    options.signal.addEventListener("abort", onAbort, { once: true });
  }
  const detachSignal = () => {
    options.signal?.removeEventListener("abort", onAbort);
  };

  const notifyCancel = () => {
    if (cancelNotified) {
      return;
    }
    cancelNotified = true;
    options.onCancel?.();
  };

  const drainWriteWaiters = () => {
    while (
      writeWaiters.length > 0 &&
      (maxBuffer === undefined || items.length < maxBuffer)
    ) {
      const next = writeWaiters.shift();
      if (!next) {
        break;
      }
      if (closed || cancelled || aborted) {
        next.resolve(false);
        continue;
      }
      const reader = readWaiters.shift();
      if (reader) {
        reader({ done: false, value: next.item });
      } else {
        items.push(next.item);
      }
      next.resolve(true);
    }
  };

  const finishWaiters = () => {
    let reader = readWaiters.shift();
    while (reader) {
      reader({ done: true, value: undefined });
      reader = readWaiters.shift();
    }
    rejectWriteWaiters();
  };

  return {
    get cancelled() {
      return cancelled;
    },
    close() {
      if (closed) {
        return;
      }
      closed = true;
      detachSignal();
      finishWaiters();
    },
    enqueue(item) {
      if (closed || cancelled || aborted) {
        return Promise.resolve(false);
      }
      const reader = readWaiters.shift();
      if (reader) {
        reader({ done: false, value: item });
        return Promise.resolve(true);
      }
      if (maxBuffer === undefined || items.length < maxBuffer) {
        items.push(item);
        return Promise.resolve(true);
      }
      return new Promise<boolean>((resolve) => {
        writeWaiters.push({ item, resolve });
      });
    },
    iterator() {
      return {
        next(): Promise<IteratorResult<T>> {
          if (items.length > 0) {
            const value = items.shift() as T;
            drainWriteWaiters();
            return Promise.resolve({ done: false, value });
          }
          if (closed || cancelled) {
            return Promise.resolve({ done: true, value: undefined });
          }
          return new Promise((resolve) => readWaiters.push(resolve));
        },
        return(): Promise<IteratorResult<T>> {
          cancelled = true;
          items.length = 0;
          detachSignal();
          finishWaiters();
          notifyCancel();
          return Promise.resolve({ done: true, value: undefined });
        },
      };
    },
  };
}

export function validateMaxBuffer(
  value: number | undefined
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError("EventQueue maxBuffer must be a positive integer.");
  }
  return value;
}
