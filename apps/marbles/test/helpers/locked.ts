import type {
  AnyDefinition,
  LockedNode,
  SetupFn,
  WorkflowRecord,
} from "~/lib/definitions";
import { rootLock } from "~/lib/definitions";

export function locked(
  definition: AnyDefinition,
  children: Readonly<Record<string, LockedNode>> = {}
): LockedNode {
  return {
    ...rootLock(definition, {}),
    children: Object.entries(children),
    parsed: false,
  };
}

export function lockedWorkflow<I = Readonly<Record<string, unknown>>>(
  name: string,
  setup: SetupFn<I>,
  fields: Pick<WorkflowRecord<I>, "config"> = {}
): WorkflowRecord<I> & { readonly __rawInput?: readonly [I] } {
  return { ...fields, kind: "workflow", name, setup };
}
