import type { JsonValue } from "@foundry/lib/json";
import type { RunId, RunOutcome } from "@foundry/queue";
import type { QueueClient } from "@foundry/queue/client";
import { workflowHandler } from "@foundry/workflows/queue-handler";
import { Cause, Effect, Exit } from "effect";
import { ambient } from "~/lib/async-context";
import type { Bindings } from "~/lib/definitions/bindings";
import type { DurableWork } from "~/lib/durable";
import { withinDurableExecution } from "~/lib/durable/execution";
import { asRun } from "~/lib/runs/calling";
import type { EnvironmentOutcome } from "~/lib/runs/environment";
import { current, type RunScopes } from "~/lib/runs/scope";
import { factoryFor } from "~/lib/runs/tree";
import { storableJson } from "~/lib/shared/json-data";

export const DURABLE_SOURCE = "marbles.durable";
const DURABLE_POOL = "marbles.durable";

function outcomeOfExit(
  exit: Exit.Exit<RunOutcome, unknown>
): EnvironmentOutcome {
  if (Exit.isFailure(exit)) {
    return Cause.hasInterruptsOnly(exit.cause) ? "cancelled" : "failed";
  }
  switch (exit.value.kind) {
    case "complete":
      return "complete";
    case "suspended":
    case "yield":
      return "suspended";
    default:
      return "failed";
  }
}

function refuseAbandonedCaller(): void {
  const caller = current.getStore();
  if (caller?.stepContext === undefined) {
    return;
  }
  caller.frame.signal.throwIfAborted();
  if (!caller.scope.live(caller.frame)) {
    throw new Error(
      `step "${caller.frame.key}" began another attempt; durable() is refused from the one it replaced`
    );
  }
}

export class DurableRuns {
  readonly #client: QueueClient;
  readonly #pending = new Map<string, Promise<unknown>>();
  readonly #work = new Map<string, DurableWork>();
  readonly #registered = new Map<string, Promise<void>>();
  readonly #identities = new Map<string, string>();
  #pool: Promise<void> | undefined;

  constructor(client: QueueClient) {
    this.#client = client;
  }

  run(
    key: string,
    work: DurableWork,
    bindings: Bindings,
    scopes: RunScopes
  ): Promise<unknown> {
    refuseAbandonedCaller();
    const pending = this.#pending.get(key);
    if (pending !== undefined) {
      return pending.then((value) => structuredClone(value));
    }
    const snapshot = ambient.snapshot();
    this.#work.set(key, () => {
      const execution = current.getStore();
      if (execution?.stepContext === undefined) {
        throw new Error("durable computation has no execution frame");
      }
      const args = {
        ctx: execution.stepContext,
        frame: execution.frame,
        scope: execution.scope,
        write: execution.write,
      };
      return snapshot(() =>
        current.run(execution, () =>
          asRun(execution.scope.id, () => withinDurableExecution(args, work))
        )
      );
    });
    const parent =
      ambient.currentRun.get()?.scope.id ?? ambient.callingRun.get();
    const running = this.#run(key, bindings, scopes, parent).finally(() => {
      this.#pending.delete(key);
      this.#work.delete(key);
    });
    this.#pending.set(key, running);
    return running.then((value) => structuredClone(value));
  }

  async #register(
    key: string,
    bindings: Bindings,
    scopes: RunScopes
  ): Promise<void> {
    this.#pool ??= this.#client
      .configurePool({
        limit: Number.MAX_SAFE_INTEGER,
        name: DURABLE_POOL,
        state: "active",
      })
      .catch((error: unknown) => {
        this.#pool = undefined;
        throw error;
      });
    await this.#pool;
    let registered = this.#registered.get(key);
    if (registered === undefined) {
      const name = `${DURABLE_SOURCE}:${key}`;
      const factory = factoryFor(
        {
          fn: async () => {
            const work = this.#work.get(key);
            if (work === undefined) {
              throw new Error(
                "durable callback must be reattached before execution"
              );
            }
            const value = await work();
            return value === undefined
              ? {}
              : { value: storableJson("durable result", value) };
          },
          kind: "step",
          name,
        },
        () => bindings,
        scopes
      );
      const handler = workflowHandler(
        (_input, { run }) => factory(null, { runId: run.id }),
        { maxCheckpointBytes: Number.POSITIVE_INFINITY }
      );
      registered = this.#client
        .register(name, (context) =>
          handler(context).pipe(
            Effect.onExit((exit) =>
              Effect.promise(() =>
                scopes.settle(context.run.id, outcomeOfExit(exit))
              )
            )
          )
        )
        .catch((error: unknown) => {
          this.#registered.delete(key);
          throw error;
        });
      this.#registered.set(key, registered);
    }
    await registered;
  }

  async #run(
    key: string,
    bindings: Bindings,
    scopes: RunScopes,
    parent?: string
  ): Promise<unknown> {
    await this.#register(key, bindings, scopes);
    const parentRun = parent?.startsWith("rn-")
      ? await this.#client.getRun(parent as RunId)
      : undefined;
    let identity = this.#identities.get(key) ?? `${DURABLE_SOURCE}:${key}`;
    for (;;) {
      this.#identities.set(key, identity);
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
