import type { ExecutionRun, ExecutionRuns } from "@foundry.sh/marbles/lib";
import { AsyncIteratorClass } from "@orpc/server";
import type {
  AuditEvent,
  AuditRetention,
  AuditRun,
  RetentionPolicy,
} from "~/shared/audit";
import {
  type Compaction,
  DEFAULT_RETENTION,
  type ExecutionRetention,
} from "./retention";

function auditRun(run: ExecutionRun): AuditRun {
  const { input: _input, owner: _owner, ...rest } = run;
  return rest;
}

export interface ExecutionAuditOptions {
  readonly moduleIds?: () => Promise<readonly string[]>;
  readonly retention?: Pick<ExecutionRetention, "policyOf" | "subscribe">;
  readonly runs: Pick<ExecutionRuns, "subscribe">;
}

export class ExecutionAudit {
  readonly #moduleIds: ExecutionAuditOptions["moduleIds"];
  readonly #retention: ExecutionAuditOptions["retention"];
  readonly #runs: ExecutionAuditOptions["runs"];

  constructor(options: ExecutionAuditOptions) {
    this.#moduleIds = options.moduleIds;
    this.#retention = options.retention;
    this.#runs = options.runs;
  }

  async #snapshotRetention(runs: readonly AuditRun[]): Promise<AuditRetention> {
    const ids = new Set<string>();
    if (this.#moduleIds !== undefined) {
      const listed = await this.#moduleIds().catch(() => []);
      for (const id of listed) {
        ids.add(id);
      }
    }
    for (const run of runs) {
      const { moduleId } = run.correlation;
      if (moduleId !== undefined) {
        ids.add(moduleId);
      }
    }
    const defaultPolicy =
      (await this.#retention?.policyOf()) ?? DEFAULT_RETENTION;
    const modules: Record<string, RetentionPolicy> = {};
    if (this.#retention !== undefined) {
      const entries = await Promise.all(
        [...ids].map(
          async (id) => [id, await this.#retention?.policyOf(id)] as const
        )
      );
      for (const [id, policy] of entries) {
        if (policy !== undefined) {
          modules[id] = policy;
        }
      }
    }
    return { defaultPolicy, modules };
  }

  async watch(
    signal?: AbortSignal
  ): Promise<AsyncIteratorClass<AuditEvent, void>> {
    const queue: AuditEvent[] = [];
    let wake: (() => void) | undefined;
    let ended = false;
    const push = (event: AuditEvent) => {
      if (ended) {
        return;
      }
      queue.push(event);
      wake?.();
    };
    const subscription = await this.#runs.subscribe((run) => {
      push({ run: auditRun(run), type: "run" });
    });
    const runs = subscription.snapshot.map(auditRun);
    const retention = await this.#snapshotRetention(runs);
    queue.unshift({
      retention,
      runs,
      type: "snapshot",
    });
    const unsubscribeRetention = this.#retention?.subscribe(
      ({ removed }: Compaction) => {
        push({ ids: removed, type: "removed" });
      }
    );
    const end = () => {
      ended = true;
      subscription.unsubscribe();
      unsubscribeRetention?.();
      wake?.();
    };
    signal?.addEventListener("abort", end, { once: true });
    if (signal?.aborted) {
      end();
    }
    return new AsyncIteratorClass<AuditEvent, void>(
      async () => {
        while (queue.length === 0 && !ended) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = undefined;
        }
        const event = queue.shift();
        return event === undefined
          ? { done: true, value: undefined }
          : { done: false, value: event };
      },
      () => {
        end();
        signal?.removeEventListener("abort", end);
        return Promise.resolve();
      }
    );
  }
}
