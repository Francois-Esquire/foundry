const DEFAULT_CHANNEL_HISTORY_CAPACITY = 4096;

function normalizeCapacity(capacity: number): number {
  if (Number.isNaN(capacity) || capacity <= 0) {
    return 0;
  }
  return Number.isFinite(capacity) ? Math.floor(capacity) : capacity;
}

export class MessageLog<M> {
  #capacity: number;
  #ring: (M | undefined)[] = [];
  #head = 0;
  #size = 0;
  readonly #subscribers = new Set<ReadableStreamDefaultController<M>>();
  #closed = false as boolean;

  constructor(capacity = DEFAULT_CHANNEL_HISTORY_CAPACITY) {
    this.#capacity = normalizeCapacity(capacity);
  }

  get capacity(): number {
    return this.#capacity;
  }

  get size(): number {
    return this.#size;
  }

  setCapacity(capacity: number): void {
    const next = normalizeCapacity(capacity);
    if (next === this.#capacity) {
      return;
    }
    if (next === 0) {
      this.#capacity = 0;
      this.#ring = [];
      this.#head = 0;
      this.#size = 0;
      return;
    }
    const existing = [...this.#entries()];
    const kept =
      Number.isFinite(next) && existing.length > next
        ? existing.slice(existing.length - next)
        : existing;
    this.#capacity = next;
    this.#ring = kept;
    this.#head = 0;
    this.#size = kept.length;
  }

  record(message: M): void {
    if (this.#closed) {
      return;
    }
    if (this.#capacity > 0) {
      if (!Number.isFinite(this.#capacity)) {
        this.#ring.push(message);
        this.#size += 1;
      } else if (this.#size < this.#capacity) {
        this.#ring[(this.#head + this.#size) % this.#capacity] = message;
        this.#size += 1;
      } else {
        this.#ring[this.#head] = message;
        this.#head = (this.#head + 1) % this.#capacity;
      }
    }
    for (const controller of this.#subscribers) {
      try {
        controller.enqueue(message);
      } catch {
        this.#subscribers.delete(controller);
      }
    }
  }

  close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    for (const controller of this.#subscribers) {
      try {
        controller.close();
      } catch {
        // biome-ignore lint/complexity/noUselessContinue: Close the remaining stream controllers.
        continue;
      }
    }
    this.#subscribers.clear();
  }

  subscribe(signal?: AbortSignal): ReadableStream<M> {
    let subscribed: ReadableStreamDefaultController<M> | undefined;
    const release = () => {
      if (!subscribed) {
        return;
      }
      this.#subscribers.delete(subscribed);
      try {
        subscribed.close();
      } catch {
        // biome-ignore lint/complexity/noUselessReturn: End the best-effort operation on failure.
        return;
      } finally {
        subscribed = undefined;
      }
    };
    return new ReadableStream<M>({
      cancel: () => {
        if (subscribed) {
          this.#subscribers.delete(subscribed);
          subscribed = undefined;
        }
        signal?.removeEventListener("abort", release);
      },
      start: (controller) => {
        for (const message of this.#entries()) {
          controller.enqueue(message);
        }
        if (this.#closed || signal?.aborted) {
          controller.close();
          return;
        }
        subscribed = controller;
        this.#subscribers.add(controller);
        signal?.addEventListener("abort", release, { once: true });
      },
    });
  }

  *#entries(): IterableIterator<M> {
    if (this.#size === 0) {
      return;
    }
    const stride = Number.isFinite(this.#capacity)
      ? this.#capacity
      : this.#ring.length;
    for (let i = 0; i < this.#size; i += 1) {
      yield this.#ring[(this.#head + i) % stride] as M;
    }
  }
}
