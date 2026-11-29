import {
  type DatabaseLocation,
  libsqlDatabases,
} from "@foundry/lib/testing/sqlite";
import {
  type Job,
  type JobId,
  type JobState,
  Queue,
  type QueueService,
  type Suspension,
} from "@foundry/queue";
import { QueueStore, type QueueStoreService } from "@foundry/queue/store";
import { makeMemoryQueueStore } from "@foundry/queue/store/memory";
import { makeSqliteQueueStore } from "@foundry/queue/store/sqlite";
import { queueTables } from "@foundry/queue/store/tables";
import { Effect, Layer, type Scope, TestContext } from "effect";

const ROUNDS = 2000;

const turn = Effect.promise(
  () =>
    new Promise<void>((resolve) => {
      setImmediate(resolve);
    })
);

export const sqliteDatabases = (location: DatabaseLocation) =>
  libsqlDatabases(location, { name: "queue", tables: [...queueTables] });

const sqlite = sqliteDatabases("memory");

export const queueStores: readonly (readonly [
  string,
  () => Promise<QueueStoreService>,
])[] = [
  ["memory", () => Effect.runPromise(makeMemoryQueueStore)],
  [
    "sqlite",
    async () =>
      makeSqliteQueueStore({ database: await sqlite.open(), scope: "queue" }),
  ],
];

export const hosted = <A, E>(
  store: QueueStoreService,
  body: (queue: QueueService) => Effect.Effect<A, E, Scope.Scope>
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(Effect.flatMap(Queue, body)).pipe(
      Effect.provide(
        Queue.layer({}).pipe(Layer.provide(Layer.succeed(QueueStore, store)))
      ),
      Effect.provide(TestContext.TestContext)
    )
  );

export const until = <A, E>(
  read: Effect.Effect<A, E>,
  ready: (value: A) => boolean,
  stage: string
): Effect.Effect<A, E> =>
  Effect.gen(function* () {
    for (let round = 0; round < ROUNDS; round += 1) {
      const value = yield* read;
      if (ready(value)) {
        return value;
      }
      yield* turn;
    }
    return yield* Effect.dieMessage(`never reached: ${stage}`);
  });

export const jobIn = (
  queue: QueueService,
  id: JobId,
  kind: JobState["kind"]
): Effect.Effect<Job, unknown> =>
  Effect.map(
    until(queue.getJob(id), (job) => job?.state.kind === kind, `${id} ${kind}`),
    (job) => job as Job
  );

export const pendingSuspension = (
  queue: QueueService,
  stage: string
): Effect.Effect<Suspension, unknown> =>
  Effect.map(
    until(
      queue.listSuspensions({ state: "pending" }),
      (found) => found.length > 0,
      stage
    ),
    (found) => found[0] as Suspension
  );
