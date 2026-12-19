import type { RetryPolicy } from "@foundry/workflows/types";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { ExecutionConfig } from "~/lib/definitions/types";

export type StepFn<I, O> = (input: I) => O | Promise<O>;
export type SetupFn<I, O = unknown> = (
  input: I
) => LockedNode<O> | Promise<LockedNode<O>>;

export interface LockedNode<O = unknown> {
  readonly __output?: O;
  readonly children: readonly (readonly [string, LockedNode])[];
  readonly definition: AnyDefinition;
  readonly kind: "node";
  readonly literal: Readonly<Record<string, unknown>>;
  readonly mapInput?: (
    results: Readonly<Record<string, unknown>>,
    literal: Readonly<Record<string, unknown>>,
    stageInput?: unknown
  ) =>
    | Readonly<Record<string, unknown>>
    | Promise<Readonly<Record<string, unknown>>>;
  readonly mode: "series" | "parallel" | "staged-parallel";
  readonly parsed?: boolean;
}

interface Shared {
  readonly description?: string;
  readonly input?: StandardSchemaV1;
  readonly name?: string;
  readonly nameHint?: string;
  readonly origin?: string;
}

export interface StepConfig extends ExecutionConfig {
  readonly retry?: RetryPolicy;
  readonly timeout?: number | string;
}

export type WorkflowConfig = ExecutionConfig;

export interface StepRecord<I = never, O = unknown> extends Shared {
  readonly __output?: O;
  readonly config?: StepConfig;
  readonly fn: StepFn<I, unknown>;
  readonly kind: "step";
  readonly output?: StandardSchemaV1;
}

export interface WorkflowRecord<I = never, O = unknown> extends Shared {
  readonly __output?: O;
  readonly config?: WorkflowConfig;
  readonly kind: "workflow";
  readonly setup: SetupFn<I, O>;
}

export type AnyDefinition = StepRecord | WorkflowRecord;

export function quoteOrigin(origin: string | undefined): string {
  return origin === undefined ? "" : ` (${origin})`;
}

export type NamedDefinition = AnyDefinition & { readonly name: string };

export function isNamed(
  definition: AnyDefinition
): definition is NamedDefinition {
  return definition.name !== undefined;
}

export const BOUND_DEFINITION = Symbol.for("marbles.definition.bound");

export interface BoundDefinition<R = Record<string, never>, O = unknown> {
  readonly __input?: readonly [R];
  readonly __output?: O;
  readonly binding:
    | {
        readonly kind: "literal";
        readonly values: Readonly<Record<string, unknown>>;
      }
    | {
        readonly fn: (
          input: never
        ) =>
          | Readonly<Record<string, unknown>>
          | Promise<Readonly<Record<string, unknown>>>;
        readonly kind: "mapper";
      };
  readonly definition: AnyDefinition;
  readonly [BOUND_DEFINITION]: true;
}

export function isBoundDefinition(value: unknown): value is BoundDefinition {
  return (
    typeof value === "object" && value !== null && BOUND_DEFINITION in value
  );
}

export function isDefinition(value: unknown): value is AnyDefinition {
  if (typeof value !== "object" || value === null || !("kind" in value)) {
    return false;
  }
  if (value.kind === "step") {
    return "fn" in value && typeof value.fn === "function";
  }
  return (
    value.kind === "workflow" &&
    "setup" in value &&
    typeof value.setup === "function"
  );
}

export function isLockedNode(value: unknown): value is LockedNode {
  return (
    typeof value === "object" &&
    value !== null &&
    "kind" in value &&
    value.kind === "node"
  );
}

export function rootLock(
  definition: AnyDefinition,
  literal: Readonly<Record<string, unknown>>
): LockedNode {
  return {
    children: [],
    definition,
    kind: "node",
    literal,
    mode: "series",
    parsed: true,
  };
}
