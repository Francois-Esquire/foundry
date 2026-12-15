import type { JsonValue } from "@foundry/lib/json";
import type { JobId, RunId, RunOutcome } from "@foundry/queue";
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
const DURABLE_HANDLER = `${DURABLE_SOURCE}:run`;
const DURABLE_POOL = "marbles.durable";
const REATTACH_SUSPENSION_KIND = "marbles.durable.reattach";

interface ActiveDurableWork {
  readonly bindings: Bindings;
  readonly scopes: RunScopes;
  readonly work: DurableWork;
}

function durableKeyOf(input: unknown): string | undefined {
  return typeof input === "object" &&
    input !== null &&
    "key" in input &&
    typeof input.key === "string"
    ? input.key
    : undefined;
}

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

export class DurableRuns {
  readonly #client: QueueClient;
  readonly #pending = new Map<string, Promise<unknown>>();
  readonly #work = new Map<string, ActiveDurableWork>();
  readonly #identities = new Map<string, string>();
  #pool: Promise<void> | undefined;
  #registered: Promise<void> | undefined;

  constructor(client: QueueClient) {
    this.#client = client;
  }

  run(
    key: string,
    work: DurableWork,
    bindings: Bindings,
    scopes: RunScopes
  ): Promise<unknown> {
    const pending = this.#pending.get(key);
    if (pending !== undefined) {
      return pending.then((value) => structuredClone(value));
    }
    const snapshot = ambient.snapshot();
    this.#work.set(key, {
      bindings,
      scopes,
      work: () => {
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
      },
    });
    const parent =
      ambient.currentRun.get()?.scope.id ?? ambient.callingRun.get();
    const running = this.#run(key, parent).finally(() => {
      this.#pending.delete(key);
      this.#work.delete(key);
    });
    this.#pending.set(key, running);
    return running.then((value) => structuredClone(value));
  }

  async #register(): Promise<void> {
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
    if (this.#registered === undefined) {
      const handler = workflowHandler(
        (input, { run }) => {
          const key = durableKeyOf(input);
          const entry = key === undefined ? undefined : this.#work.get(key);
          if (key === undefined || entry === undefined) {
            throw new Error(
              "durable callback must be reattached before execution"
            );
          }
          const factory = factoryFor(
            {
              fn: async () => {
                const value = await entry.work();
                return value === undefined
                  ? {}
                  : { value: storableJson("durable result", value) };
              },
              kind: "step",
              name: `${DURABLE_SOURCE}:${key}`,
            },
            () => entry.bindings,
            entry.scopes
          );
          return factory(null, { runId: run.id });
        },
        { maxCheckpointBytes: Number.POSITIVE_INFINITY }
      );
      this.#registered = this.#client
        .register(DURABLE_HANDLER, (context) => {
          const key = durableKeyOf(context.job.input);
          if (key === undefined) {
            return Effect.fail({
              message: "durable computation is missing its key",
              name: "Error",
            });
          }
          const entry = this.#work.get(key);
          if (entry === undefined) {
            return Effect.succeed({
              kind: "suspended",
              suspension: {
                key: `${REATTACH_SUSPENSION_KIND}:${context.run.id}:${String(context.run.attempt)}`,
                kind: REATTACH_SUSPENSION_KIND,
                reason: "waiting for durable callback to reattach",
                request: { key },
              },
            } satisfies RunOutcome);
          }
          return handler(context).pipe(
            Effect.onExit((exit) =>
              Effect.promise(() =>
                entry.scopes.settle(context.run.id, outcomeOfExit(exit))
              )
            )
          );
        })
        .catch((error: unknown) => {
          this.#registered = undefined;
          throw error;
        });
    }
    await this.#registered;
  }

  async #resumeReattach(jobId: JobId): Promise<void> {
    const runs = await this.#client.listRuns({ jobId });
    for (const run of runs) {
      if (run.state.kind !== "suspended") {
        continue;
      }
      const pending = await this.#client.listSuspensions({
        runId: run.id,
        state: "pending",
      });
      for (const suspension of pending) {
        if (suspension.kind === REATTACH_SUSPENSION_KIND) {
          await this.#client
            .resolveSuspension(suspension.id, null)
            .catch(() => undefined);
        }
      }
    }
  }

  async #run(key: string, parent?: string): Promise<unknown> {
    const unsubscribe = this.#client.subscribe((event) => {
      if (
        event.type === "suspension.opened" &&
        event.suspension.kind === REATTACH_SUSPENSION_KIND &&
        durableKeyOf(event.suspension.request) === key
      ) {
        this.#client
          .resolveSuspension(event.suspension.id, null)
          .catch(() => undefined);
      }
    });
    try {
      await this.#register();
      const parentRun = parent?.startsWith("rn-")
        ? await this.#client.getRun(parent as RunId)
        : undefined;
      const defaultIdentity = `${DURABLE_SOURCE}:${key}`;
      let identity = this.#identities.get(key) ?? defaultIdentity;
      for (;;) {
        if (identity !== defaultIdentity) {
          this.#identities.set(key, identity);
        }
        const [existing] = await this.#client.listJobs({
          idempotencyKey: identity,
        });
        if (
          existing?.state.kind === "failed" ||
          existing?.state.kind === "cancelled" ||
          (existing !== undefined &&
            existing.state.kind !== "complete" &&
            existing.handler.name !== DURABLE_HANDLER)
        ) {
          identity = `${DURABLE_SOURCE}:${key}:${existing.id}`;
          continue;
        }
        if (existing !== undefined && existing.state.kind !== "complete") {
          await this.#resumeReattach(existing.id);
        }
        const job =
          existing ??
          (await this.#client.submit({
            handler: { name: DURABLE_HANDLER },
            input: { key },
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
    } finally {
      unsubscribe();
    }
  }
}
