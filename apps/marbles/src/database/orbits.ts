import { asBusy } from "~/database/busy";
import { propagateChange } from "~/database/changes";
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
      const outcome = await propagateChange(this.#database, target.id, input);
      if (outcome.kind === "no-listener") {
        return { propagated: false, reason: "no-listener" };
      }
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
