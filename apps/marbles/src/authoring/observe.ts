import type { SessionChangeEvent } from "@foundry/agents/session";
import type { ArtifactEvent } from "@foundry/artifacts";
import type { SandboxEvent } from "@foundry/sandbox/store";
import type { WorkspaceEvent } from "@foundry/workspaces/schema";
import type { workflow } from "~/authoring/builder";
import type {
  agent,
  artifact,
  sandbox,
  workspace,
} from "~/authoring/resources";
import type { run } from "~/authoring/run";
import { trackCreatedDeclaration } from "~/authoring/runtime";
import { OBSERVER_META } from "~/lib/definitions/handles";
import type { ObserveOrigin } from "~/lib/events/orbit";
import { isObserveOrigin } from "~/lib/events/orbit";
import type { Fact, Handler, Observable, Source } from "~/lib/events/source";
import { SOURCE, sourceKey } from "~/lib/events/source";
import type { RunEvent } from "~/lib/runs/records";

export type {
  ObserveContext,
  ObserveOrigin,
  ObserveWorkspace,
  PropagateResult,
} from "~/lib/events/orbit";

export interface ObserverMeta {
  readonly explicitName: boolean;
  readonly from?: ObserveOrigin;
  readonly handler: Handler<unknown>;
  readonly source: Source;
  readonly timeout?: number;
  readonly types?: readonly string[];
}

export function observe<T extends Fact>(
  source: Observable<T>,
  handler: Handler<T>,
  options?: ObserveOptions<T>
): Observer;
export function observe(
  source: typeof run | typeof workflow,
  handler: Handler<RunEvent>,
  options?: ObserveOptions<RunEvent>
): Observer;
export function observe(
  source: typeof artifact,
  handler: Handler<ArtifactEvent>,
  options?: ObserveOptions<ArtifactEvent>
): Observer;
export function observe(
  source: typeof sandbox,
  handler: Handler<SandboxEvent>,
  options?: ObserveOptions<SandboxEvent>
): Observer;
export function observe(
  source: typeof workspace,
  handler: Handler<WorkspaceEvent>,
  options?: ObserveOptions<WorkspaceEvent>
): Observer;
export function observe(
  source: typeof agent,
  handler: Handler<SessionChangeEvent>,
  options?: ObserveOptions<SessionChangeEvent>
): Observer;
export function observe(
  source: unknown,
  handler: Handler<never>,
  options: ObserveOptions<Fact> = {}
): Observer {
  const symbol: unknown = (source as Partial<Observable<Fact>> | null)?.[
    SOURCE
  ];
  const key = typeof symbol === "symbol" ? sourceKey(symbol) : undefined;
  if (typeof symbol !== "symbol" || key === undefined) {
    throw new TypeError("observe: the source is not something Marbles emits");
  }
  if (typeof handler !== "function") {
    throw new TypeError("observe: the handler must be a function");
  }
  if (options.name !== undefined && options.name.trim() === "") {
    throw new TypeError("observe: an observer's name cannot be blank");
  }
  if (options.from !== undefined && !isObserveOrigin(options.from)) {
    throw new TypeError('observe: `from` must be "local", "inner", or "all"');
  }
  if (options.types?.length === 0) {
    throw new TypeError(
      "observe: `types` names no type; leave it out to observe every type"
    );
  }
  if (
    options.timeout !== undefined &&
    !(Number.isFinite(options.timeout) && options.timeout > 0)
  ) {
    throw new TypeError(
      "observe: `timeout` is how many ms one call may run, above 0"
    );
  }
  const explicitName = options.name !== undefined;
  const name = explicitName ? options.name.trim() : handler.name;
  const types = options.types === undefined ? undefined : [...options.types];
  const observer: Observer = {
    ...(options.from === undefined ? {} : { from: options.from }),
    handler: handler as Handler<unknown>,
    kind: "observer",
    name,
    source: key,
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    ...(types === undefined ? {} : { types }),
  };
  Object.defineProperty(observer, OBSERVER_META, {
    value: {
      explicitName,
      ...(options.from === undefined ? {} : { from: options.from }),
      handler: handler as Handler<unknown>,
      source: symbol,
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      ...(types === undefined ? {} : { types }),
    } satisfies ObserverMeta,
  });
  const frozen = Object.freeze(observer);
  trackCreatedDeclaration(frozen);
  return frozen;
}

export interface ObserveOptions<T extends Fact> {
  readonly from?: ObserveOrigin;
  readonly name?: string;
  readonly timeout?: number;
  readonly types?: readonly T["type"][];
}

export interface Observer {
  readonly from?: ObserveOrigin;
  readonly handler: Handler<unknown>;
  readonly kind: "observer";
  readonly name: string;
  readonly source: string;
  readonly timeout?: number;
  readonly types?: readonly string[];
}
