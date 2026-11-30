import { canonicalizeJson } from "@foundry/lib/json";
import { sharedContextRuntime } from "~/lib/async-context/runtime";
import { activeContext } from "~/lib/runs/context";
import { sha256HexSync } from "~/lib/shared/hash";
import { storableJson } from "~/lib/shared/json-data";

export type DurableWork<T = unknown> = () => T | Promise<T>;

const NATIVE_FUNCTION = /\{\s*\[native code\]\s*\}$/;

const context = sharedContextRuntime().variable<readonly string[]>(
  Symbol.for("marbles.durable.context.v1")
);

export function withinDurableContext<T>(
  owner: readonly string[],
  work: () => T
): T {
  return context.run(owner, work);
}

export function durable<T>(
  work: DurableWork<T>,
  dependencies?: readonly unknown[]
): Promise<T>;
export function durable<T>(
  name: string,
  work: DurableWork<T>,
  dependencies?: readonly unknown[]
): Promise<T>;
export async function durable<T>(
  nameOrWork: string | DurableWork<T>,
  workOrDependencies?: DurableWork<T> | readonly unknown[],
  dependencies?: readonly unknown[]
): Promise<T> {
  const name = typeof nameOrWork === "string" ? nameOrWork : null;
  const work =
    typeof nameOrWork === "function" ? nameOrWork : workOrDependencies;
  const deps =
    typeof nameOrWork === "function" ? workOrDependencies : dependencies;
  if (typeof work !== "function" || (name !== null && name.trim() === "")) {
    throw new TypeError(
      "durable(): supply a callback and, optionally, a nonblank name"
    );
  }
  if (deps !== undefined && !Array.isArray(deps)) {
    throw new TypeError("durable(): dependencies must be an array");
  }
  const owner = context.get();
  const execution = activeContext();
  if (owner === undefined || execution?.durable === undefined) {
    throw new Error(
      "durable(): call inside a Marbles callback with an asynchronous context runtime"
    );
  }
  const source = Function.prototype.toString.call(work);
  if (NATIVE_FUNCTION.test(source)) {
    throw new TypeError(
      "durable(): native and bound callbacks have no stable source"
    );
  }
  storableJson("durable dependencies", deps ?? []);
  const key = sha256HexSync(
    canonicalizeJson([execution.workspaceId, owner, name, source, deps ?? []])
  );
  await Promise.resolve();
  if (context.get() !== owner || activeContext() !== execution) {
    throw new Error(
      "durable(): the host must install an asynchronous context runtime"
    );
  }
  return (await execution.durable(key, () =>
    withinDurableContext([...owner, key], work)
  )) as T;
}
