import type { JsonValue } from "@foundry/lib/json";
import { type Run, type RunId, StoreError } from "@foundry/queue";
import type { QueueStoreService, QueueWrite } from "@foundry/queue/store";
import { makeMemoryQueueStore } from "@foundry/queue/store/memory";
import { Effect } from "effect";
import { z } from "zod";

import { RecordsGate } from "~/lib/events/records-gate";
import { commitEffect, runStoreEffect, storeEffect } from "~/lib/runs/records";
import type { RecordedScope } from "~/lib/runs/scope";
import { storableJson } from "~/lib/shared/json-data";

export interface RunStore {
  close(): Promise<void>;
  readonly durable: boolean;
  open(
    recorded: (runId: string) => RecordedScope | undefined
  ): Promise<unknown>;
  recorded(runId: string): Promise<StoredScope>;
}

export async function openRunStore(
  store: Pick<RunStore, "open">,
  recorded: (runId: string) => RecordedScope | undefined
): Promise<QueueStoreService> {
  return (await store.open(recorded)) as QueueStoreService;
}

export interface StoredScope {
  readonly ledger: Readonly<Record<string, unknown>>;
  readonly literals?: RecordedScope["literals"];
  readonly session?: string;
}

export type TerminalRunStatus = "complete" | "failed" | "cancelled";

export const TERMINAL_RUN_STATUSES: ReadonlySet<string> =
  new Set<TerminalRunStatus>(["complete", "failed", "cancelled"]);

const recordedScopeSchema = z.object({
  ledger: z.record(z.string(), z.unknown()),
  literals: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  sessionId: z.string().nullable().optional(),
});

const isPlainObject = (
  value: unknown
): value is Readonly<Record<string, JsonValue>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function storedScope(runId: string, scope: RecordedScope): RecordedScope {
  const at = `run ${JSON.stringify(runId)}`;
  return {
    ledger: storableJson(
      `${at} ledger`,
      scope.ledger
    ) as RecordedScope["ledger"],
    ...(scope.literals === undefined
      ? {}
      : {
          literals: storableJson(
            `${at} literals`,
            scope.literals
          ) as RecordedScope["literals"],
        }),
    session: {
      id: storableJson(`${at} session`, scope.session.id) as string,
    },
  };
}

function withRecordedScope(
  run: Run,
  recorded: (runId: string) => RecordedScope | undefined
): Run {
  const scope = recorded(run.id);
  if (scope === undefined) {
    return run;
  }
  const stored = storedScope(run.id, scope);
  const marbles: Record<string, JsonValue> = {
    ledger: stored.ledger as JsonValue,
    ...(stored.literals === undefined
      ? {}
      : { literals: stored.literals as JsonValue }),
    sessionId: stored.session.id,
  };
  const base = isPlainObject(run.checkpoint)
    ? run.checkpoint
    : { steps: {}, tree: null };
  return {
    ...run,
    checkpoint: { ...base, marbles },
  };
}

export function withRecordedScopes(
  write: QueueWrite,
  recorded: (runId: string) => RecordedScope | undefined
): QueueWrite {
  const owned = ownedQueueWrite(write);
  if (owned.runs === undefined || owned.runs.length === 0) {
    return owned;
  }
  return {
    ...owned,
    runs: owned.runs.map((run) => withRecordedScope(run, recorded)),
  };
}

export function readRecordedScope(checkpoint: unknown): StoredScope {
  if (!(isPlainObject(checkpoint) && Object.hasOwn(checkpoint, "marbles"))) {
    return { ledger: {} };
  }
  const raw = checkpoint.marbles;
  if (raw === undefined || raw === null) {
    return { ledger: {} };
  }
  const { ledger, literals, sessionId } = recordedScopeSchema.parse(raw);
  return {
    ledger: structuredClone(ledger),
    ...(literals === undefined ? {} : { literals: structuredClone(literals) }),
    ...(sessionId === undefined || sessionId === null
      ? {}
      : { session: sessionId }),
  };
}

const readEveryField = (_unread: Record<PropertyKey, never>) => undefined;

function ownedQueueWrite(write: QueueWrite): QueueWrite {
  const {
    deleteJobs,
    deleteRuns,
    deleteSuspensions,
    events,
    expected,
    jobs,
    pools,
    runEntries,
    runs,
    suspensions,
    ...unread
  } = write;
  readEveryField(unread);
  return {
    ...(deleteJobs === undefined ? {} : { deleteJobs }),
    ...(deleteRuns === undefined ? {} : { deleteRuns }),
    ...(deleteSuspensions === undefined ? {} : { deleteSuspensions }),
    ...(events === undefined ? {} : { events }),
    ...(expected === undefined ? {} : { expected }),
    ...(jobs === undefined ? {} : { jobs }),
    ...(pools === undefined ? {} : { pools }),
    ...(runEntries === undefined ? {} : { runEntries }),
    ...(runs === undefined ? {} : { runs }),
    ...(suspensions === undefined ? {} : { suspensions }),
  };
}

export function gatedQueueStore(
  store: QueueStoreService,
  around: <T>(call: () => Promise<T>) => Promise<T>
): QueueStoreService {
  const through = <A>(effect: Effect.Effect<A, StoreError>) =>
    storeEffect(() => around(() => runStoreEffect(effect)));
  return {
    ...(store.capabilities === undefined
      ? {}
      : { capabilities: store.capabilities }),
    commit: (write) =>
      commitEffect(() => around(() => runStoreEffect(store.commit(write)))),
    getJob: (id) => through(store.getJob(id)),
    getRun: (id) => through(store.getRun(id)),
    getSuspension: (id) => through(store.getSuspension(id)),
    listJobs: (filter) => through(store.listJobs(filter)),
    listPools: Effect.suspend(() => through(store.listPools)),
    listRunEntries: (runId) => through(store.listRunEntries(runId)),
    listRuns: (filter) => through(store.listRuns(filter)),
    listSuspensions: (filter) => through(store.listSuspensions(filter)),
    watermark: Effect.suspend(() => through(store.watermark)),
  };
}

export class MemoryRunStore implements RunStore {
  readonly durable = false;
  readonly #gate = new RecordsGate("the run store is closed");
  readonly #queue = Effect.runSync(makeMemoryQueueStore);

  close(): Promise<void> {
    return this.#gate.close();
  }

  open(
    recorded: (runId: string) => RecordedScope | undefined
  ): Promise<unknown> {
    return this.#gate.run(() => {
      const gated = gatedQueueStore(this.#queue, (call) =>
        this.#gate.run(call)
      );
      return Promise.resolve({
        ...gated,
        commit: (write: QueueWrite) =>
          Effect.suspend(() =>
            Effect.flatMap(
              Effect.try({
                catch: (cause) => new StoreError({ cause }),
                try: () => withRecordedScopes(write, recorded),
              }),
              (prepared) => gated.commit(prepared)
            )
          ),
      });
    });
  }

  recorded(runId: string): Promise<StoredScope> {
    return this.#gate.run(async () => {
      const run = await runStoreEffect(this.#queue.getRun(runId as RunId));
      return readRecordedScope(run?.checkpoint);
    });
  }
}
