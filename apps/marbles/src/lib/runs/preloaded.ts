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

  constructor(instanceId: string) {
    this.#instanceId = instanceId;
  }

  async stage(
    definition: string,
    runId: string,
    runnable: Runnable<unknown, unknown, BaseContext>
  ): Promise<void> {
    const previous = this.#entries.get(runId);
    this.#entries.set(runId, { definition, runnable, status: "pending" });
    if (previous !== undefined && previous.runnable !== runnable) {
      await previous.runnable.dispose({ abort: false }).catch(() => undefined);
    }
  }

  markSubmitted(runId: string): void {
    const entry = this.#entries.get(runId);
    if (entry !== undefined) {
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

  async dispose(runId: string): Promise<void> {
    const entry = this.#entries.get(runId);
    if (entry === undefined) {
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
    readRun: (runId: string) => Promise<Run | undefined>
  ): Promise<void> {
    const submitted = [...this.#entries.entries()].filter(
      ([, entry]) => entry.status === "submitted"
    );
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
