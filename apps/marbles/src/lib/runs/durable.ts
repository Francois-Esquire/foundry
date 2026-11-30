import type { JsonValue } from "@foundry/lib/json";
import type { RunId } from "@foundry/queue";
import type { QueueClient } from "@foundry/queue/client";
import { ambient } from "~/lib/async-context";
import type { DurableWork } from "~/lib/durable";
import { storableJson } from "~/lib/shared/json-data";

export const DURABLE_SOURCE = "marbles.durable";
const DURABLE_POOL = "marbles.durable";

export class DurableRuns {
  readonly #client: QueueClient;
  readonly #pending = new Map<string, Promise<unknown>>();
  readonly #work = new Map<string, DurableWork>();
  readonly #registered = new Map<string, Promise<void>>();
  #pool: Promise<void> | undefined;

  constructor(client: QueueClient) {
    this.#client = client;
  }

  run(key: string, work: DurableWork): Promise<unknown> {
    const pending = this.#pending.get(key);
    if (pending !== undefined) {
      return pending.then((value) => structuredClone(value));
    }
    const snapshot = ambient.snapshot();
    this.#work.set(key, () => snapshot(work));
    const parent =
      ambient.currentRun.get()?.scope.id ?? ambient.callingRun.get();
    const running = this.#run(key, parent).finally(() => {
      this.#pending.delete(key);
      this.#work.delete(key);
    });
    this.#pending.set(key, running);
    return running.then((value) => structuredClone(value));
  }

  async #register(key: string): Promise<void> {
    this.#pool ??= this.#client.configurePool({
      limit: Number.MAX_SAFE_INTEGER,
      name: DURABLE_POOL,
      state: "active",
    });
    await this.#pool;
    let registered = this.#registered.get(key);
    if (registered === undefined) {
      registered = this.#client.register(
        `${DURABLE_SOURCE}:${key}`,
        async ({ signal }) => {
          const work = this.#work.get(key);
          if (work === undefined) {
            return { delayMs: 1000, kind: "yield" };
          }
          signal.throwIfAborted();
          const value = await work();
          signal.throwIfAborted();
          const output: JsonValue =
            value === undefined
              ? {}
              : { value: storableJson("durable result", value) };
          return { kind: "complete", output };
        }
      );
      this.#registered.set(key, registered);
    }
    await registered;
  }

  async #run(key: string, parent?: string): Promise<unknown> {
    await this.#register(key);
    const parentRun = parent?.startsWith("rn-")
      ? await this.#client.getRun(parent as RunId)
      : undefined;
    let identity = `${DURABLE_SOURCE}:${key}`;
    for (;;) {
      const [existing] = await this.#client.listJobs({
        idempotencyKey: identity,
      });
      if (
        existing?.state.kind === "failed" ||
        existing?.state.kind === "cancelled"
      ) {
        identity = `${DURABLE_SOURCE}:${key}:${existing.id}`;
        continue;
      }
      const job =
        existing ??
        (await this.#client.submit({
          handler: { name: `${DURABLE_SOURCE}:${key}` },
          input: null,
          links: {
            source: DURABLE_SOURCE,
            tags: { "marbles.kind": "task" },
            ...(parentRun === undefined ? {} : { parentRunId: parentRun.id }),
          },
          policy: { idempotencyKey: identity },
          pool: DURABLE_POOL,
        }));
      const settled = await this.#client.awaitJob(job.id);
      if (settled.state.kind === "complete") {
        return (settled.state.output as { value?: JsonValue }).value;
      }
      if (settled.state.kind === "failed") {
        throw new Error(settled.state.error.message);
      }
      throw new Error("durable computation was cancelled");
    }
  }
}
