import type { AnyDefinition } from "~/lib/definitions";
import { DEFINITION_IDENTITY } from "~/lib/definitions/handles";
import type { RunEnvironment } from "~/lib/runs/environment";
import type { Ledger } from "~/lib/runs/ledger";
import {
  createSessionTracker,
  type SessionTracker,
} from "~/lib/runs/session-tracker";
import { sha256HexSync } from "~/lib/shared/hash";
import type { Log } from "~/lib/shared/log";

interface WorkflowResultEntry {
  readonly definitionId: string;
  readonly name: string | undefined;
  readonly path: readonly string[];
  readonly value: unknown;
}

export interface WorkflowScope {
  readonly environment?: RunEnvironment;
  readonly id: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly log: Log;
  readonly name: string;
  readonly parent?: WorkflowScope;
  readonly path: readonly string[];
  recordOutput(
    definition: AnyDefinition,
    path: readonly string[],
    value: unknown
  ): void;
  results(): readonly WorkflowResultEntry[];
  readonly sessions: SessionTracker;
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

function sessionsLedgerKeyOf(workflowPath: readonly string[]): string {
  return `marbles:workflow-sessions:${workflowPath.join(".")}`;
}

export interface CreateWorkflowScopeOptions {
  readonly environment?: RunEnvironment;
  readonly id: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly ledger: Ledger;
  readonly log: Log;
  readonly name: string;
  readonly parent?: WorkflowScope;
  readonly parentSessions?: SessionTracker;
  readonly path: readonly string[];
}

export function createWorkflowScope({
  environment,
  id,
  input,
  ledger,
  log,
  name,
  parent,
  parentSessions,
  path,
}: CreateWorkflowScopeOptions): WorkflowScope {
  const key = ledgerKeyOf(path);
  const existing = ledger.get<readonly WorkflowResultEntry[]>(key);
  const entries: WorkflowResultEntry[] = Array.isArray(existing)
    ? existing.map(cloneEntry)
    : [];
  const sessions = createSessionTracker({
    ledger,
    ledgerKey: sessionsLedgerKeyOf(path),
    ...((parent?.sessions ?? parentSessions)
      ? { parent: parent?.sessions ?? parentSessions }
      : {}),
  });

  return {
    ...(environment === undefined ? {} : { environment }),
    id,
    input,
    log,
    name,
    ...(parent === undefined ? {} : { parent }),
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
    sessions,
  };
}
