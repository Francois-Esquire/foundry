import { ownedWrite } from "@foundry/lib/plain-json";
import type { TaskStore, TaskStoreWrite } from "@foundry/tasks";
import { MemoryTaskStore, scopedTaskStore } from "@foundry/tasks/store/memory";
import type { ChangeLog, RecordedFact } from "~/lib/events/log";
import { MemoryChangeLog } from "~/lib/events/log";
import { sourceKey, TASKS } from "~/lib/events/source";
import { callingRun } from "~/lib/runs/calling";
import { current } from "~/lib/runs/scope";
import { EmitListeners, RecordsGate } from "./records-gate";

export interface WorkspaceRecords extends DeliveryLease {
  close(): Promise<void>;
  readonly log: ChangeLog;
  readonly taskStore: TaskStore;
  watch(listener: () => void): () => void;
}

export interface DeliveryLease {
  claimDelivery(): Promise<string | undefined>;
  releaseDelivery(): Promise<void>;
}

export interface MemoryWorkspaceRecordsOptions {
  readonly scope?: string;
  readonly store?: MemoryTaskStore;
}

interface ScopedChannel {
  readonly listeners: EmitListeners;
  readonly log: MemoryChangeLog;
}

export function causingRun(): string | null {
  return current.getStore()?.scope.id ?? callingRun() ?? null;
}

function owning(
  write: TaskStoreWrite,
  work: (owned: TaskStoreWrite) => Promise<void>
): Promise<void> {
  let owned: TaskStoreWrite;
  try {
    owned = ownedWrite(write);
  } catch (error) {
    return Promise.reject(error);
  }
  return work(owned);
}

const TASKS_KEY = sourceKey(TASKS) ?? "tasks";
const channelsByStore = new WeakMap<
  MemoryTaskStore,
  Map<string, ScopedChannel>
>();

function channelOf(backing: MemoryTaskStore, scope: string): ScopedChannel {
  const channels =
    channelsByStore.get(backing) ??
    channelsByStore.set(backing, new Map()).get(backing);
  let channel = channels?.get(scope);
  if (channel === undefined) {
    channel = { listeners: new EmitListeners(), log: new MemoryChangeLog() };
    channels?.set(scope, channel);
  }
  return channel;
}

async function scopeOfWrite(
  target: TaskStore,
  write: TaskStoreWrite,
  fallback: string
): Promise<string> {
  if (write.putTasks?.[0] !== undefined) {
    return write.putTasks[0].scope;
  }
  const ids = [
    ...(write.deleteTasks ?? []),
    ...(write.putDependencies ?? []).flatMap((e) => [e.taskId, e.dependsOnId]),
    ...(write.deleteDependencies ?? []).flatMap((e) => [
      e.taskId,
      e.dependsOnId,
    ]),
  ];
  if (ids.length === 0) {
    return fallback;
  }
  const found = await target.list({ ids });
  return found[0]?.scope ?? fallback;
}

export class MemoryWorkspaceRecords implements WorkspaceRecords {
  readonly taskStore: TaskStore;
  readonly log: ChangeLog;
  readonly #gate = new RecordsGate();
  readonly #channel: ScopedChannel;

  constructor(options: MemoryWorkspaceRecordsOptions = {}) {
    const backing = options.store ?? new MemoryTaskStore();
    const scope = options.scope ?? backing.scope;
    const store = scopedTaskStore(backing, scope);
    this.#channel = channelOf(backing, scope);
    this.log = gated(this.#channel.log, this.#gate);
    const recorded =
      (target: TaskStore, into: [string, RecordedFact[]][]) =>
      async (owned: TaskStoreWrite): Promise<void> => {
        const runId = causingRun();
        const events = owned.events ?? [];
        const targetScope =
          events.length === 0
            ? scope
            : await scopeOfWrite(target, owned, scope);
        await target.commit(owned);
        if (events.length > 0) {
          const recordedAt = Date.now();
          into.push([
            targetScope,
            events.map((fact) => ({
              fact,
              recordedAt,
              runId,
              source: TASKS_KEY,
            })),
          ]);
        }
      };
    const settle = (entries: readonly [string, readonly RecordedFact[]][]) => {
      for (const [targetScope, facts] of entries) {
        const target = channelOf(backing, targetScope);
        target.log.record(facts);
        target.listeners.emit();
      }
    };
    this.taskStore = {
      children: (parentId) => this.#gate.run(() => store.children(parentId)),
      commit: (write) =>
        owning(write, (owned) =>
          this.#gate.run(async () => {
            const facts: [string, RecordedFact[]][] = [];
            await recorded(store, facts)(owned);
            settle(facts);
          })
        ),
      dependenciesOf: (ids) => this.#gate.run(() => store.dependenciesOf(ids)),
      get: (id) => this.#gate.run(() => store.get(id)),
      list: (query) => this.#gate.run(() => store.list(query)),
      listDependencies: (targetScope) =>
        this.#gate.run(() => store.listDependencies(targetScope)),
      scope,
      transaction: (work) =>
        this.#gate.run(async () => {
          const facts: [string, RecordedFact[]][] = [];
          const result = await store.transaction((view) =>
            work({
              children: (parentId) => view.children(parentId),
              commit: (write) => owning(write, recorded(view, facts)),
              dependenciesOf: (ids) => view.dependenciesOf(ids),
              get: (id) => view.get(id),
              list: (query) => view.list(query),
              listDependencies: (targetScope) =>
                view.listDependencies(targetScope),
              scope,
            })
          );
          settle(facts);
          return result;
        }),
    };
  }

  claimDelivery(): Promise<string | undefined> {
    return this.#gate.run(() => Promise.resolve(undefined));
  }

  close(): Promise<void> {
    return this.#gate.close();
  }

  releaseDelivery(): Promise<void> {
    return this.#gate.run(() => Promise.resolve());
  }

  watch(listener: () => void): () => void {
    return this.#channel.listeners.add(listener);
  }
}

function gated(log: ChangeLog, gate: RecordsGate): ChangeLog {
  return {
    compact: (bound) => gate.run(() => log.compact(bound)),
    declare: (key, now) => gate.run(() => log.declare(key, now)),
    fail: (key, failure) => gate.run(() => log.fail(key, failure)),
    head: () => gate.run(() => log.head()),
    move: (key, move) => gate.run(() => log.move(key, move)),
    observers: () => gate.run(() => log.observers()),
    read: (query) => gate.run(() => log.read(query)),
    unstick: (key) => gate.run(() => log.unstick(key)),
  };
}
