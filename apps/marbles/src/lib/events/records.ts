import { ownedWrite } from "@foundry/lib/plain-json";
import type { TaskEvent, TaskStore, TaskStoreWrite } from "@foundry/tasks";
import { MemoryTaskStore } from "@foundry/tasks/store/memory";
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
}

interface ScopedChannel {
  readonly listeners: EmitListeners;
  readonly log: MemoryChangeLog;
}

interface MemoryRecordsHub {
  readonly channels: Map<string, ScopedChannel>;
  readonly store: MemoryTaskStore;
}

const SHARED_HUB = Symbol("memory-workspace-records-hub");

interface InternalMemoryWorkspaceRecordsOptions
  extends MemoryWorkspaceRecordsOptions {
  readonly [SHARED_HUB]?: MemoryRecordsHub;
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

function channelOf(hub: MemoryRecordsHub, scope: string): ScopedChannel {
  let channel = hub.channels.get(scope);
  if (channel === undefined) {
    channel = {
      listeners: new EmitListeners(),
      log: new MemoryChangeLog(),
    };
    hub.channels.set(scope, channel);
  }
  return channel;
}

async function eventScope(
  target: TaskStore,
  event: TaskEvent,
  fallback: string
): Promise<string> {
  const fromTask = Array.isArray(event.tasks)
    ? event.tasks.find(
        (delta) => (delta.after?.scope ?? delta.before?.scope) !== undefined
      )
    : undefined;
  const taskScope = fromTask?.after?.scope ?? fromTask?.before?.scope;
  if (taskScope !== undefined) {
    return taskScope;
  }
  const edge =
    event.dependencies?.added?.[0] ?? event.dependencies?.removed?.[0];
  if (edge !== undefined) {
    const task = await target.get(edge.taskId);
    if (task !== null) {
      return task.scope;
    }
  }
  return fallback;
}

export class MemoryWorkspaceRecords implements WorkspaceRecords {
  readonly taskStore: TaskStore;
  readonly log: ChangeLog;
  readonly #gate = new RecordsGate();
  readonly #hub: MemoryRecordsHub;
  readonly #channel: ScopedChannel;

  constructor(options: MemoryWorkspaceRecordsOptions = {}) {
    const internal = options as InternalMemoryWorkspaceRecordsOptions;
    const shared = internal[SHARED_HUB];
    const store =
      shared === undefined
        ? new MemoryTaskStore(
            options.scope === undefined ? {} : { scope: options.scope }
          )
        : shared.store.forScope(options.scope ?? shared.store.scope);
    const { scope } = store;
    const hub: MemoryRecordsHub = shared ?? {
      channels: new Map(),
      store,
    };
    this.#hub = hub;
    const channel = channelOf(hub, scope);
    this.#channel = channel;
    this.log = gated(channel.log, this.#gate);
    const recorded =
      (target: TaskStore, into: Map<string, RecordedFact[]>) =>
      async (owned: TaskStoreWrite): Promise<void> => {
        const runId = causingRun();
        await target.commit(owned);
        for (const fact of owned.events ?? []) {
          const targetScope = await eventScope(target, fact, scope);
          const entry: RecordedFact = {
            fact,
            recordedAt: Date.now(),
            runId,
            source: TASKS_KEY,
          };
          const list = into.get(targetScope);
          if (list === undefined) {
            into.set(targetScope, [entry]);
          } else {
            list.push(entry);
          }
        }
      };
    const settle = (
      byScope: ReadonlyMap<string, readonly RecordedFact[]>
    ): void => {
      for (const [targetScope, facts] of byScope) {
        if (facts.length === 0) {
          continue;
        }
        const targetChannel = channelOf(hub, targetScope);
        targetChannel.log.record(facts);
        targetChannel.listeners.emit();
      }
    };
    this.taskStore = {
      children: (parentId) => this.#gate.run(() => store.children(parentId)),
      commit: (write) =>
        owning(write, (owned) =>
          this.#gate.run(async () => {
            const facts = new Map<string, RecordedFact[]>();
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
          const facts = new Map<string, RecordedFact[]>();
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

  forScope(scope: string): MemoryWorkspaceRecords {
    return new MemoryWorkspaceRecords({
      [SHARED_HUB]: this.#hub,
      scope,
    } as MemoryWorkspaceRecordsOptions);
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
