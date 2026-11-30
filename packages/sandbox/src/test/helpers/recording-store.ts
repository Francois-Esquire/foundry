import type {
  ContainerRow,
  ContainerStore,
  ContainerStoreWrite,
} from "@foundry/sandbox/store";

type Match = (write: ContainerStoreWrite) => boolean;

interface Gate {
  readonly caught: () => void;
  readonly matches: Match;
  readonly open: Promise<void>;
}

export class RecordingStore implements ContainerStore {
  readonly writes: ContainerStoreWrite[] = [];
  readonly #inner: ContainerStore;
  #gate: Gate | undefined;
  #refusing: Match | undefined;

  constructor(inner: ContainerStore) {
    this.#inner = inner;
  }

  commit(write: ContainerStoreWrite): Promise<void> {
    return this.#commit(this.#inner, write);
  }

  get(id: string): Promise<ContainerRow | null> {
    return this.#inner.get(id);
  }

  identity(): Promise<string> {
    return this.#inner.identity();
  }

  list(): Promise<readonly ContainerRow[]> {
    return this.#inner.list();
  }

  transaction<T>(work: (view: ContainerStore) => Promise<T>): Promise<T> {
    const inner = this.#inner;
    if (inner.transaction === undefined) {
      return work(this);
    }
    return inner.transaction((view) =>
      work({
        commit: (write) => this.#commit(view, write),
        get: (id) => view.get(id),
        identity: () => view.identity(),
        list: () => view.list(),
      })
    );
  }

  events(): [string, string][] {
    return this.writes.flatMap((write) =>
      (write.events ?? []).map((event): [string, string] => [
        event.type,
        event.containerId,
      ])
    );
  }

  puts(): Pick<ContainerRow, "nativeId" | "status">[] {
    return this.writes.flatMap((write) =>
      (write.putContainers ?? []).map(({ nativeId, status }) => ({
        nativeId,
        status,
      }))
    );
  }

  hold(matches: Match): { caught: Promise<void>; release: () => void } {
    const opened = Promise.withResolvers<void>();
    const caught = Promise.withResolvers<void>();
    this.#gate = { caught: caught.resolve, matches, open: opened.promise };
    return { caught: caught.promise, release: opened.resolve };
  }

  refuse(matches: Match | undefined): void {
    this.#refusing = matches;
  }

  async #commit(
    target: ContainerStore,
    write: ContainerStoreWrite
  ): Promise<void> {
    if (this.#refusing?.(write) === true) {
      throw new Error("commit refused");
    }
    this.writes.push(structuredClone(write));
    const gate = this.#gate;
    if (gate?.matches(write)) {
      this.#gate = undefined;
      gate.caught();
      await gate.open;
    }
    await target.commit(write);
  }
}
