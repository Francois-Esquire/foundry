import {
  type Job,
  type JobId,
  type JobState,
  Queue,
  type QueueOptions,
  type QueueService,
  type Run,
  type RunId,
} from "@foundry/queue";
import { QueueStore, type QueueStoreService } from "@foundry/queue/store";
import { makeMemoryQueueStore } from "@foundry/queue/store/memory";
import { Effect, Layer, type Scope } from "effect";
import { TestClock } from "effect/testing";

const ROUNDS = 2000;

const turn = Effect.promise(
  () =>
    new Promise<void>((resolve) => {
      setImmediate(resolve);
    })
);

export const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())));

export const memoryStore = (): Promise<QueueStoreService> =>
  Effect.runPromise(makeMemoryQueueStore);

export const withQueue = <A, E>(
  store: QueueStoreService,
  options: QueueOptions,
  body: (queue: QueueService) => Effect.Effect<A, E, Scope.Scope>
) =>
  Effect.scoped(Effect.flatMap(Queue, body)).pipe(
    Effect.provide(
      Queue.layer(options).pipe(Layer.provide(Layer.succeed(QueueStore, store)))
    )
  );

export const until = <E>(
  check: Effect.Effect<boolean, E>,
  stage: string
): Effect.Effect<void, E> =>
  Effect.gen(function* () {
    for (let round = 0; round < ROUNDS; round += 1) {
      if (yield* check) {
        return;
      }
      yield* turn;
    }
    return yield* Effect.die(new Error(`never reached: ${stage}`));
  });

export const jobIn = (
  queue: Pick<QueueService, "getJob">,
  id: JobId,
  kind: JobState["kind"]
): Effect.Effect<Job, unknown> =>
  Effect.gen(function* () {
    yield* until(
      Effect.map(queue.getJob(id), (found) => found?.state.kind === kind),
      `${id} ${kind}`
    );
    const job = yield* queue.getJob(id);
    return job ?? (yield* Effect.die(new Error(`${id} vanished`)));
  });

export const runsOf = (
  queue: Pick<QueueService, "listRuns">,
  jobId: JobId
): Effect.Effect<readonly Run[], unknown> =>
  Effect.map(queue.listRuns({ jobId }), (runs) =>
    [...runs].sort((one, other) => one.attempt - other.attempt)
  );

export const openRunOf = (
  queue: Pick<QueueService, "listRuns">,
  jobId: JobId
): Effect.Effect<RunId, unknown> =>
  Effect.flatMap(runsOf(queue, jobId), (runs) => {
    const open = runs.find((each) =>
      ["queued", "running", "suspended"].includes(each.state.kind)
    );
    return open === undefined
      ? Effect.die(new Error(`${jobId} has no open run`))
      : Effect.succeed(open.id);
  });
