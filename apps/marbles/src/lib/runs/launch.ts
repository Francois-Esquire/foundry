import type { AnyDefinition, BoundDefinition } from "~/lib/definitions";
import { isBoundDefinition, isDefinition } from "~/lib/definitions";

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
  return isBoundDefinition(value) || isDefinition(value);
}

export function launchValues(
  target: AnyDefinition | BoundDefinition,
  verb: string
): { readonly definition: AnyDefinition; readonly input: unknown } {
  if (!isBoundDefinition(target)) {
    return { definition: target, input: null };
  }
  if (target.binding.kind === "mapper") {
    throw new TypeError(
      `${verb}: give the input as values, as in .with({ key: value }); a function has nothing to read here`
    );
  }
  const { values } = target.binding;
  return {
    definition: target.definition,
    input: Object.keys(values).length === 0 ? null : values,
  };
}

export function launchTarget(
  target: AnyDefinition | BoundDefinition,
  verb: string
): Launch {
  const { definition, input } = launchValues(target, verb);
  if (definition.name === undefined) {
    throw new Error(nameless(verb, definition));
  }
  return { input, workflow: definition.name };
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
