import type { SessionChangeEvent } from "@foundry/agents/session";
import type { ArtifactEvent } from "@foundry/artifacts";
import type { SandboxEvent } from "@foundry/sandbox/store";
import type { TaskEvent } from "@foundry/tasks";
import type { WorkspaceEvent } from "@foundry/workspaces/schema";
import type { workflow } from "~/authoring/builder";
import type { worktree } from "~/authoring/git";
import type {
  agent,
  artifact,
  sandbox,
  workspace,
} from "~/authoring/resources";
import type { run } from "~/authoring/run";
import { trackCreatedDeclaration } from "~/authoring/runtime";
import type { tasks } from "~/authoring/tasks";
import { OBSERVER_META } from "~/lib/definitions/handles";
import type {
  DomainEvent,
  Handler,
  MarblesEvent,
  Observable,
  Source,
  WorktreeEvent,
} from "~/lib/events/source";
import { SOURCE, sourceKey, TASKS } from "~/lib/events/source";
import type { RunEvent } from "~/lib/runs/records";

export interface ObserverMeta {
  readonly concurrency?: number;
  readonly explicitName: boolean;
  readonly handler: Handler<unknown>;
  readonly retries?: number;
  readonly source: Source;
  readonly timeout?: number;
  readonly types?: readonly string[];
}

export function observe(
  source: typeof tasks,
  handler: Handler<DomainEvent<TaskEvent>>,
  options?: TaskObserveOptions
): Observer;
export function observe<T extends MarblesEvent>(
  source: Observable<T>,
  handler: Handler<T>,
  options?: ObserveOptions<T>
): Observer;
export function observe(
  source: typeof run | typeof workflow,
  handler: Handler<DomainEvent<RunEvent>>,
  options?: ObserveOptions<DomainEvent<RunEvent>>
): Observer;
export function observe(
  source: typeof artifact,
  handler: Handler<DomainEvent<ArtifactEvent>>,
  options?: ObserveOptions<DomainEvent<ArtifactEvent>>
): Observer;
export function observe(
  source: typeof sandbox,
  handler: Handler<DomainEvent<SandboxEvent>>,
  options?: ObserveOptions<DomainEvent<SandboxEvent>>
): Observer;
export function observe(
  source: typeof workspace,
  handler: Handler<DomainEvent<WorkspaceEvent>>,
  options?: ObserveOptions<DomainEvent<WorkspaceEvent>>
): Observer;
export function observe(
  source: typeof agent,
  handler: Handler<DomainEvent<SessionChangeEvent>>,
  options?: ObserveOptions<DomainEvent<SessionChangeEvent>>
): Observer;
export function observe(
  source: typeof worktree,
  handler: Handler<DomainEvent<WorktreeEvent>>,
  options?: ObserveOptions<DomainEvent<WorktreeEvent>>
): Observer;
export function observe(
  source: unknown,
  handler: Handler<never>,
  options: ObserveOptions<MarblesEvent> & Pick<TaskObserveOptions, "tags"> = {}
): Observer {
  const symbol: unknown = (
    source as Partial<Observable<MarblesEvent>> | null
  )?.[SOURCE];
  const key = typeof symbol === "symbol" ? sourceKey(symbol) : undefined;
  if (typeof symbol !== "symbol" || key === undefined) {
    throw new TypeError("observe: the source is not something Marbles emits");
  }
  if (typeof handler !== "function") {
    throw new TypeError("observe: the handler must be a function");
  }
  validateObserveOptions(options);
  const tagsAdded = addedTags(options.tags);
  if (tagsAdded !== undefined && symbol !== TASKS) {
    throw new TypeError("observe: `tags` is only for the `tasks` source");
  }
  const called =
    tagsAdded === undefined
      ? (handler as Handler<unknown>)
      : (whenTagAdded(
          handler as Handler<DomainEvent<TaskEvent>>,
          tagsAdded
        ) as Handler<unknown>);
  const explicitName = options.name !== undefined;
  const name = explicitName ? options.name.trim() : handler.name;
  const types = options.types === undefined ? undefined : [...options.types];
  const extras = {
    ...(options.concurrency === undefined
      ? {}
      : { concurrency: options.concurrency }),
    ...(options.retries === undefined ? {} : { retries: options.retries }),
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    ...(types === undefined ? {} : { types }),
  };
  const observer: Observer = {
    handler: called,
    kind: "observer",
    name,
    source: key,
    ...extras,
  };
  Object.defineProperty(observer, OBSERVER_META, {
    value: {
      explicitName,
      handler: called,
      source: symbol,
      ...extras,
    } satisfies ObserverMeta,
  });
  const frozen = Object.freeze(observer);
  trackCreatedDeclaration(frozen);
  return frozen;
}

function addedTags(
  tags: TaskObserveOptions["tags"]
): readonly string[] | undefined {
  if (tags === undefined) {
    return;
  }
  if (
    !Array.isArray(tags) ||
    tags.length === 0 ||
    tags.some((tag) => typeof tag !== "string")
  ) {
    throw new TypeError("observe: `tags` is a list of at least one tag");
  }
  return [...tags];
}

function whenTagAdded(
  handler: Handler<DomainEvent<TaskEvent>>,
  tags: readonly string[]
): Handler<DomainEvent<TaskEvent>> {
  return (event) => {
    const gained = event.data.tasks.filter(({ after, before }) =>
      tags.some(
        (tag) =>
          after?.tags.includes(tag) === true &&
          before?.tags.includes(tag) !== true
      )
    );
    return gained.length === 0
      ? undefined
      : handler({ ...event, data: { ...event.data, tasks: gained } });
  };
}

function validateObserveOptions(options: ObserveOptions<MarblesEvent>): void {
  if (options.name !== undefined && options.name.trim() === "") {
    throw new TypeError("observe: an observer's name cannot be blank");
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
  if (
    options.retries !== undefined &&
    !(Number.isInteger(options.retries) && options.retries >= 0)
  ) {
    throw new TypeError("observe: `retries` is an integer of 0 or more");
  }
  if (
    options.concurrency !== undefined &&
    !(Number.isInteger(options.concurrency) && options.concurrency >= 1)
  ) {
    throw new TypeError("observe: `concurrency` is an integer of 1 or more");
  }
}

export interface ObserveOptions<T extends MarblesEvent> {
  readonly concurrency?: number;
  readonly name?: string;
  readonly retries?: number;
  readonly timeout?: number;
  readonly types?: readonly T["type"][];
}

export interface TaskObserveOptions
  extends ObserveOptions<DomainEvent<TaskEvent>> {
  readonly tags?: readonly string[];
}

export interface Observer {
  readonly concurrency?: number;
  readonly handler: Handler<unknown>;
  readonly kind: "observer";
  readonly name: string;
  readonly retries?: number;
  readonly source: string;
  readonly timeout?: number;
  readonly types?: readonly string[];
}
