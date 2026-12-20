import type { JsonValue } from "@foundry/lib/json";

import { RecordsGate } from "~/lib/events/records-gate";
import type {
  ExecutionObservation,
  RetentionGap,
} from "~/lib/executions/record";
import { storableJson } from "~/lib/shared/json-data";

export interface ExecutionStore {
  close(): Promise<void>;
  gaps(): Promise<readonly RetentionGap[]>;
  remove(
    ids: readonly string[],
    removals: readonly Removal[],
    updatedAt: string
  ): Promise<readonly RetentionGap[]>;
}

export interface Removal {
  readonly scope: string;
  readonly through: string;
}

export function withRemovals(
  gaps: ReadonlyMap<string, RetentionGap>,
  removals: readonly Removal[],
  updatedAt: string
): Map<string, RetentionGap> {
  const next = new Map(gaps);
  for (const { scope, through } of removals) {
    const gap = next.get(scope);
    next.set(scope, {
      removed: (gap?.removed ?? 0) + 1,
      scope,
      through: gap && gap.through > through ? gap.through : through,
      updatedAt,
    });
  }
  return next;
}

export function storedObservation(
  runId: string,
  observation: ExecutionObservation
): ExecutionObservation {
  return storableJson(
    `execution run ${JSON.stringify(runId)} observation ${JSON.stringify(observation.id)}`,
    observation
  ) as unknown as ExecutionObservation;
}

export function storedProgress(runId: string, progress: JsonValue): JsonValue {
  return storableJson(
    `execution run ${JSON.stringify(runId)} progress`,
    progress
  );
}

export function storedRetentionGap(gap: RetentionGap): RetentionGap {
  return storableJson(
    `retention gap ${JSON.stringify(gap.scope)}`,
    gap
  ) as unknown as RetentionGap;
}

export class MemoryExecutionStore implements ExecutionStore {
  readonly #gate = new RecordsGate("the execution store is closed");
  readonly #gaps = new Map<string, RetentionGap>();

  close(): Promise<void> {
    return this.#gate.close();
  }

  gaps(): Promise<readonly RetentionGap[]> {
    return this.#gate.run(() =>
      Promise.resolve(structuredClone([...this.#gaps.values()]))
    );
  }

  remove(
    _ids: readonly string[],
    removals: readonly Removal[],
    updatedAt: string
  ): Promise<readonly RetentionGap[]> {
    return this.#gate.run(async () => {
      const gaps = withRemovals(this.#gaps, removals, updatedAt);
      const stored = [...gaps.values()].map(storedRetentionGap);
      for (const gap of stored) {
        this.#gaps.set(gap.scope, gap);
      }
      return structuredClone(stored);
    });
  }
}
