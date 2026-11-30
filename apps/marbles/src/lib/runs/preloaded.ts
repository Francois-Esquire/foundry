import type { QueueEvent, Run } from "@foundry/queue";
import type { Runnable } from "@foundry/workflows/definitions";
import type { BaseContext } from "@foundry/workflows/executable";

interface PreloadedEntry {
  readonly definition: string;
  readonly runnable: Runnable<unknown, unknown, BaseContext>;
  status: "pending" | "submitted";
}

export class PreloadedRuns {
  readonly #entries = new Map<string, PreloadedEntry>();
  readonly #instanceId: string;
  #closed = false as boolean;

  constructor(instanceId: string) {
    this.#instanceId = instanceId;
  }

  async stage(
    definition: string,
    runId: string,
    runnable: Runnable<unknown, unknown, BaseContext>
  ): Promise<boolean> {
    if (this.#closed || this.#entries.has(runId)) {
      await runnable.dispose({ abort: false }).catch(() => undefined);
      return false;
    }
    this.#entries.set(runId, { definition, runnable, status: "pending" });
    return true;
  }

  markSubmitted(
    runId: string,
    expected?: Runnable<unknown, unknown, BaseContext>
  ): void {
    const entry = this.#entries.get(runId);
    if (
      entry !== undefined &&
      (expected === undefined || entry.runnable === expected)
    ) {
      entry.status = "submitted";
    }
  }

  take<I, O, X extends BaseContext>(
    definition: string,
    runId: string
  ): Runnable<I, O, X> | undefined {
    const entry = this.#entries.get(runId);
    if (entry === undefined || entry.definition !== definition) {
      return undefined;
    }
    this.#entries.delete(runId);
    return entry.runnable as Runnable<I, O, X>;
  }

  async dispose(
    runId: string,
    expected?: Runnable<unknown, unknown, BaseContext>
  ): Promise<void> {
    const entry = this.#entries.get(runId);
    if (
      entry === undefined ||
      (expected !== undefined && entry.runnable !== expected)
    ) {
      return;
    }
    this.#entries.delete(runId);
    await entry.runnable.dispose({ abort: false }).catch(() => undefined);
  }

  async disposeAll(): Promise<void> {
    const pending = [...this.#entries.values()];
    this.#entries.clear();
    await Promise.allSettled(
      pending.map((entry) => entry.runnable.dispose({ abort: false }))
    );
  }

  close(): Promise<void> {
    this.#closed = true;
    return this.disposeAll();
  }

  observe(event: QueueEvent): void {
    if (event.type === "job.removed") {
      for (const runId of event.runIds) {
        this.dispose(runId).catch(() => undefined);
      }
      return;
    }
    if (event.type === "run.started") {
      if (
        event.run.state.kind === "running" &&
        event.run.state.lease.owner.instanceId !== this.#instanceId
      ) {
        this.dispose(event.run.id).catch(() => undefined);
      }
      return;
    }
    if (
      event.type === "run.cancelled" ||
      event.type === "run.completed" ||
      event.type === "run.failed" ||
      event.type === "run.handed_over" ||
      event.type === "run.interrupted"
    ) {
      this.dispose(event.run.id).catch(() => undefined);
    }
  }

  async prune(
    readRun: (runId: string) => Promise<Run | undefined>,
    options?: { readonly limit?: number }
  ): Promise<void> {
    const limit = options?.limit;
    const submitted: [string, PreloadedEntry][] = [];
    for (const pair of this.#entries.entries()) {
      if (pair[1].status !== "submitted") {
        continue;
      }
      submitted.push(pair);
      if (limit !== undefined && submitted.length >= limit) {
        break;
      }
    }
    if (submitted.length === 0) {
      return;
    }
    await Promise.all(
      submitted.map(async ([runId, entry]) => {
        let stored: Run | undefined;
        try {
          stored = await readRun(runId);
        } catch {
          return;
        }
        if (this.#entries.get(runId) !== entry) {
          return;
        }
        if (!this.#stillOwnedLocally(stored)) {
          this.#entries.delete(runId);
          await entry.runnable.dispose({ abort: false }).catch(() => undefined);
          return;
        }
        if (limit !== undefined) {
          this.#entries.delete(runId);
          this.#entries.set(runId, entry);
        }
      })
    );
  }

  #stillOwnedLocally(stored: Run | undefined): boolean {
    if (stored === undefined) {
      return false;
    }
    if (stored.state.kind === "queued") {
      return (
        stored.state.owner === undefined ||
        stored.state.owner.instanceId === this.#instanceId
      );
    }
    return (
      stored.state.kind === "running" &&
      stored.state.lease.owner.instanceId === this.#instanceId
    );
  }
}
