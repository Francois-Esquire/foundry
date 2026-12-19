import type {
  AnyDefinition,
  LockedNode,
  SetupFn,
  WorkflowRecord,
} from "~/lib/definitions";
import { rootLock } from "~/lib/definitions";

type Literal = Readonly<Record<string, unknown>>;

export function locked<O = unknown>(
  definition: AnyDefinition,
  children: Readonly<Record<string, LockedNode>> = {},
  literal: Literal = {},
  mode: LockedNode["mode"] = "series"
): LockedNode<O> {
  const node: LockedNode = {
    ...rootLock(definition, literal),
    children: Object.entries(children),
    mode,
    parsed: false,
  };
  return node as LockedNode<O>;
}

export function lockedWorkflow<I = Literal, O = unknown>(
  name: string,
  setup: SetupFn<I, O>,
  fields: Partial<Pick<WorkflowRecord<I, O>, "config" | "input">> = {}
): WorkflowRecord<I, O> & { readonly __rawInput?: readonly [I] } {
  return { ...fields, kind: "workflow", name, setup };
}
