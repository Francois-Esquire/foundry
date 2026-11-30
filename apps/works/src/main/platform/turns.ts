import { Turns } from "@foundry/lib/turns";

export class KeyedTurns<Key = string> {
  readonly #entries = new Map<Key, { count: number; readonly turns: Turns }>();
  readonly #reentry: string;

  constructor(
    reentry = "Reentrant keyed turn detected; serialize outside nested turns"
  ) {
    this.#reentry = reentry;
  }

  async run<T>(
    key: Key,
    operation: () => T | PromiseLike<T>,
    options?: { readonly signal?: AbortSignal }
  ): Promise<T> {
    let entry = this.#entries.get(key);
    if (!entry) {
      entry = { count: 0, turns: new Turns(this.#reentry) };
      this.#entries.set(key, entry);
    }
    entry.count += 1;
    try {
      return await entry.turns.run(operation, options);
    } finally {
      entry.count -= 1;
      if (entry.count === 0 && this.#entries.get(key) === entry) {
        this.#entries.delete(key);
      }
    }
  }
}
