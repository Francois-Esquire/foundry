import type { AnyDefinition, BoundDefinition } from "~/lib/definitions";
import { isBoundDefinition } from "~/lib/definitions";

export interface Launch {
  readonly input: unknown;
  readonly workflow: string;
}

function nameless(verb: string, definition: AnyDefinition): string {
  const hint =
    definition.nameHint === undefined ? "" : `; ${definition.nameHint}`;
  return `${verb}: this ${definition.kind} has no name${hint}`;
}

export function isLaunchTarget(
  value: unknown
): value is AnyDefinition | BoundDefinition {
  if (isBoundDefinition(value)) {
    return true;
  }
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

export function launchTarget(
  target: AnyDefinition | BoundDefinition,
  verb: string
): Launch {
  const bound = isBoundDefinition(target) ? target : undefined;
  if (bound && bound.binding.kind === "mapper") {
    throw new Error(
      `${verb}: give the input as values, as in .with({ key: value }); a function has nothing to read here`
    );
  }
  const definition = bound ? bound.definition : (target as AnyDefinition);
  if (definition.name === undefined) {
    throw new Error(nameless(verb, definition));
  }
  const literal =
    bound && bound.binding.kind === "literal" ? bound.binding.values : {};
  return {
    input: Object.keys(literal).length === 0 ? null : literal,
    workflow: definition.name,
  };
}

export function isLaunch(value: unknown): value is Launch {
  return (
    typeof value === "object" &&
    value !== null &&
    "workflow" in value &&
    typeof value.workflow === "string" &&
    "input" in value
  );
}
