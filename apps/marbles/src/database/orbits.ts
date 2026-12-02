import { and, eq, sql } from "drizzle-orm";
import { asBusy } from "~/database/busy";
import { marblesChangeLogs, marblesChanges } from "~/database/tables";
import type { StoreDatabase } from "~/database/types";
import { WorkspaceRegistry } from "~/database/workspaces";
import type {
  Orbits,
  PropagateInput,
  PropagateResult,
} from "~/lib/events/orbit";
import { outerOrbitOf, workspaceOf } from "~/lib/events/orbit";
import { EmitListeners } from "~/lib/events/records-gate";

export interface DatabaseOrbitsOptions {
  readonly acceptWorkspace?: (id: string) => boolean;
  readonly database: StoreDatabase;
}

export class DatabaseOrbits implements Orbits {
  readonly #database: StoreDatabase;
  readonly #registry: WorkspaceRegistry;
  readonly #listeners = new Map<string, EmitListeners>();

  constructor(options: DatabaseOrbitsOptions) {
    this.#database = options.database;
    this.#registry = new WorkspaceRegistry({
      ...(options.acceptWorkspace === undefined
        ? {}
        : { acceptWorkspace: options.acceptWorkspace }),
      database: options.database,
    });
  }

  propagate(input: PropagateInput): Promise<PropagateResult> {
    return asBusy(async () => {
      const workspaces = (await this.#registry.list()).map((record) =>
        workspaceOf(record.id, record.root)
      );
      const target = outerOrbitOf(input.fromWorkspace, workspaces);
      if (target === undefined) {
        return { propagated: false, reason: "no-outer-orbit" };
      }
      if (
        target.id === input.fromWorkspace.id ||
        target.id === input.origin.workspace.id
      ) {
        return { propagated: false, reason: "origin-loop" };
      }
      const outcome = await appendPropagated(this.#database, target.id, input);
      if (!outcome.deduplicated) {
        this.#listeners.get(target.id)?.emit();
      }
      return {
        deduplicated: outcome.deduplicated,
        position: outcome.position,
        propagated: true,
        target,
      };
    });
  }

  watch(scope: string, listener: () => void): () => void {
    let listeners = this.#listeners.get(scope);
    if (listeners === undefined) {
      listeners = new EmitListeners();
      this.#listeners.set(scope, listeners);
    }
    return listeners.add(listener);
  }
}

async function appendPropagated(
  database: StoreDatabase,
  scope: string,
  input: PropagateInput
): Promise<{ readonly deduplicated: boolean; readonly position: number }> {
  const fact = structuredClone(input.fact);
  return await database.transaction(async (transaction) => {
    const [existing] = await transaction
      .select({ position: marblesChanges.position })
      .from(marblesChanges)
      .where(
        and(
          eq(marblesChanges.scope, scope),
          eq(marblesChanges.originScope, input.origin.workspace.id),
          eq(marblesChanges.originPosition, input.origin.position)
        )
      );
    if (existing !== undefined) {
      return { deduplicated: true, position: existing.position };
    }
    const [counter] = await transaction
      .insert(marblesChangeLogs)
      .values({ position: 1, scope })
      .onConflictDoUpdate({
        set: {
          position: sql`${marblesChangeLogs.position} + 1`,
        },
        target: marblesChangeLogs.scope,
      })
      .returning({ position: marblesChangeLogs.position });
    const position = counter?.position ?? 1;
    await transaction.insert(marblesChanges).values({
      id: fact.id,
      originPosition: input.origin.position,
      originRoot: input.origin.workspace.root,
      originScope: input.origin.workspace.id,
      payload: fact,
      position,
      recordedAt: input.recordedAt,
      runId: input.runId,
      scope,
      source: input.source,
      type: fact.type,
    });
    return { deduplicated: false, position };
  });
}
