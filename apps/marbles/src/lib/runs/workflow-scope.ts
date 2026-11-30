import type { AnyDefinition } from "~/lib/definitions";
import { DEFINITION_IDENTITY } from "~/lib/definitions/handles";
import type { Ledger } from "~/lib/runs/ledger";
import { sha256HexSync } from "~/lib/shared/hash";
import type { Log } from "~/lib/shared/log";

interface WorkflowResultEntry {
  readonly definitionId: string;
  readonly name: string | undefined;
  readonly path: readonly string[];
  readonly value: unknown;
}

export interface WorkflowScope {
  readonly id: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly log: Log;
  readonly name: string;
  readonly path: readonly string[];
  recordOutput(
    definition: AnyDefinition,
    path: readonly string[],
    value: unknown
  ): void;
  results(): readonly WorkflowResultEntry[];
}

export function definitionIdOf(definition: AnyDefinition): string {
  if (definition.name !== undefined) {
    return `${definition.kind}:name:${definition.name}`;
  }
  const identity: unknown = Reflect.get(definition, DEFINITION_IDENTITY);
  if (typeof identity === "string" && identity.length > 0) {
    return identity;
  }
  const source: unknown =
    definition.kind === "step" ? definition.fn : definition.setup;
  if (typeof source !== "function") {
    throw new Error(
      `workflow.results: anonymous ${definition.kind} target must be a step or workflow definition`
    );
  }
  return `${definition.kind}:${sha256HexSync(source.toString()).slice(0, 16)}`;
}

function cloneEntry(entry: WorkflowResultEntry): WorkflowResultEntry {
  return {
    definitionId: entry.definitionId,
    name: entry.name,
    path: [...entry.path],
    value: structuredClone(entry.value),
  };
}

function ledgerKeyOf(workflowPath: readonly string[]): string {
  return `marbles:workflow-results:${workflowPath.join(".")}`;
}

export interface CreateWorkflowScopeOptions {
  readonly id: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly ledger: Ledger;
  readonly log: Log;
  readonly name: string;
  readonly path: readonly string[];
}

export function createWorkflowScope({
  id,
  input,
  ledger,
  log,
  name,
  path,
}: CreateWorkflowScopeOptions): WorkflowScope {
  const key = ledgerKeyOf(path);
  const existing = ledger.get<readonly WorkflowResultEntry[]>(key);
  const entries: WorkflowResultEntry[] = Array.isArray(existing)
    ? existing.map(cloneEntry)
    : [];

  return {
    id,
    input,
    log,
    name,
    path,
    recordOutput(definition, stepPath, value) {
      const entry: WorkflowResultEntry = {
        definitionId: definitionIdOf(definition),
        name: definition.name,
        path: [...stepPath],
        value: structuredClone(value),
      };
      const stepKey = stepPath.join(".");
      const index = entries.findIndex(
        (item) => item.path.join(".") === stepKey
      );
      if (index === -1) {
        entries.push(entry);
      } else {
        entries[index] = entry;
      }
      ledger.set(key, entries.map(cloneEntry));
    },
    results() {
      return entries.map(cloneEntry);
    },
  };
}
