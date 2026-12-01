import type { Bail } from "@foundry/workflows/types";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import {
  activeSetupCounters,
  claimLoadDefinition,
  ownRun,
  trackCreatedDeclaration,
} from "~/authoring/runtime";
import { ambient } from "~/lib/async-context";
import type { CommandResult, ExecOptions } from "~/lib/commands";
import { fillArgv, parseArgv, placeholdersOf } from "~/lib/commands/argv";
import type {
  AnyDefinition,
  LockedNode,
  SetupFn,
  StepConfig,
  StepFn,
  WorkflowConfig,
} from "~/lib/definitions";
import { isLockedNode } from "~/lib/definitions";
import { captureRunExec, sessionCollectionOf } from "~/lib/definitions/context";
import {
  DEFINITION_IDENTITY,
  EXPLICIT_NAME,
  STATIC_TREE,
} from "~/lib/definitions/handles";
import type { Input, Output } from "~/lib/definitions/schema";
import { inputKeysOf } from "~/lib/definitions/schema";
import type {
  RunStats,
  SandboxHandle,
  SessionCollection,
  WorkspaceHandle,
  WorkspaceWorktree,
} from "~/lib/definitions/types";
import { observable, RUNS } from "~/lib/events/source";
import { emptyRunStats } from "~/lib/runs/session-tracker";
import { definitionIdOf } from "~/lib/runs/workflow-scope";
import { timeoutMs } from "~/lib/schedule/cadence";
import { sha256HexSync } from "~/lib/shared/hash";
import { enqueueNamed } from "./instances";
import type {
  Enqueued,
  EnqueueOptions,
  StepDefinition,
  WorkflowDefinition,
} from "./lock";
import { lockable } from "./lock";

type Empty = Record<string, never>;

type Produces<O, X> = unknown extends O ? X : O;

function nameHintOf(kind: "step" | "workflow"): string {
  return `give it one: ${kind}("name") or export it as a named constant`;
}

const CLOSURE_COUNTER_KEY = Symbol.for("marbles.definition.closureCounter.v1");

function nextClosureId(): number {
  const holder = globalThis as Record<symbol, { count: number } | undefined>;
  let state = holder[CLOSURE_COUNTER_KEY];
  if (state === undefined) {
    state = { count: 0 };
    holder[CLOSURE_COUNTER_KEY] = state;
  }
  state.count += 1;
  return state.count;
}

function anonymousIdentity(
  definition: AnyDefinition,
  sourceText?: string
): string {
  const source =
    sourceText ??
    (definition.kind === "step"
      ? definition.fn.toString()
      : definition.setup.toString());
  const hash = sha256HexSync(`${definition.kind}:${source}`).slice(0, 16);
  const setup = activeSetupCounters();
  if (setup !== undefined) {
    const occurrence = setup.get("definition") ?? 0;
    setup.set("definition", occurrence + 1);
    return `setup:definition#${String(occurrence)}:${hash}`;
  }
  const running = ownRun();
  if (running !== undefined) {
    const { occurrence } = running.scope.claim(running.frame, "definition");
    const owner = running.scope.durablePath(running.frame.path).join(".");
    return `run:${owner}:definition#${String(occurrence)}:${hash}`;
  }
  const loaded = claimLoadDefinition(hash);
  if (loaded !== undefined) {
    return loaded;
  }
  return `closure:definition#${String(nextClosureId())}:${hash}`;
}

function tagged<D extends AnyDefinition>(
  definition: D,
  explicitName: boolean,
  staticTree?: LockedNode,
  sourceText?: string
): D {
  if (explicitName) {
    Object.defineProperty(definition, EXPLICIT_NAME, { value: true });
  } else {
    Object.defineProperty(definition, DEFINITION_IDENTITY, {
      configurable: true,
      value: anonymousIdentity(definition, sourceText),
    });
  }
  if (staticTree !== undefined) {
    Object.defineProperty(definition, STATIC_TREE, { value: staticTree });
  }
  trackCreatedDeclaration(definition);
  return definition;
}

interface StepFields {
  readonly config?: StepConfig;
  readonly description?: string;
  readonly input?: StandardSchemaV1;
  readonly name?: string;
  readonly output?: StandardSchemaV1;
}

export class StepBuilder<I = Empty, R = Empty, Ret = unknown, O = unknown> {
  readonly #fields: StepFields;

  constructor(fields: StepFields = {}) {
    this.#fields = fields;
  }

  describe(text: string): StepBuilder<I, R, Ret, O> {
    return new StepBuilder({ ...this.#fields, description: text });
  }

  config(config: StepConfig): StepBuilder<I, R, Ret, O> {
    if (config.timeout !== undefined) {
      try {
        timeoutMs(config.timeout);
      } catch (error) {
        throw new Error(
          `step().config(): cannot read timeout ${JSON.stringify(config.timeout)} (want e.g. 30s, 10m, or milliseconds)`,
          { cause: error }
        );
      }
    }
    return new StepBuilder({ ...this.#fields, config });
  }

  input<S extends StandardSchemaV1>(
    schema: S
  ): StepBuilder<Output<S>, Input<S>, Ret, O> {
    return new StepBuilder({ ...this.#fields, input: schema });
  }

  output<S extends StandardSchemaV1>(
    schema: S
  ): StepBuilder<I, R, Input<S>, Output<S>> {
    return new StepBuilder({ ...this.#fields, output: schema });
  }

  exec(
    command: string | ((input: I) => CommandLine | Promise<CommandLine>),
    options?: ExecOptions | ((input: I) => ExecOptions | Promise<ExecOptions>)
  ): StepDefinition<I, CommandResult, R> {
    const run =
      typeof command === "string"
        ? templateCommand(command, this.#fields)
        : command;
    const { output: _output, ...fields } = this.#fields;
    const sourceText =
      typeof command === "string"
        ? `exec:${command}`
        : `exec:${command.toString()}`;
    const definition = lockable<StepDefinition<I, CommandResult, R>>({
      ...(fields.config === undefined ? {} : { config: fields.config }),
      ...(fields.description === undefined
        ? {}
        : { description: fields.description }),
      fn: async (input) => {
        const exec = captureRunExec();
        const line = await run(input);
        return await exec(
          line,
          typeof options === "function" ? await options(input) : options
        );
      },
      ...(fields.name === undefined
        ? { nameHint: nameHintOf("step") }
        : { name: fields.name }),
      ...(fields.input === undefined ? {} : { input: fields.input }),
      kind: "step",
    });
    return tagged(definition, fields.name !== undefined, undefined, sourceText);
  }

  do<X extends Ret | Bail<unknown>>(
    fn: StepFn<I, X>
  ): StepDefinition<I, Produces<O, Exclude<X, Bail<unknown>>>, R> {
    const { config, description, input, name, output } = this.#fields;
    const definition = lockable<
      StepDefinition<I, Produces<O, Exclude<X, Bail<unknown>>>, R>
    >({
      ...(config === undefined ? {} : { config }),
      ...(description === undefined ? {} : { description }),
      fn,
      ...(name === undefined ? { nameHint: nameHintOf("step") } : { name }),
      ...(input === undefined ? {} : { input }),
      kind: "step",
      ...(output === undefined ? {} : { output }),
    });
    return tagged(definition, name !== undefined);
  }
}

type CommandLine = readonly string[];

function templateCommand(
  template: string,
  { input, name }: StepFields
): (values: unknown) => CommandLine {
  const where = `step(${name === undefined ? "" : JSON.stringify(name)}).exec(${JSON.stringify(template)})`;
  let args: ReturnType<typeof parseArgv>;
  try {
    args = parseArgv(template);
  } catch (error) {
    throw new Error(
      `${where}: ${error instanceof Error ? error.message : String(error)}`,
      {
        cause: error,
      }
    );
  }
  const [program] = args;
  if (!program || program.some((segment) => segment.kind !== "text")) {
    throw new Error(
      `${where}: the program, the first word, must be written out`
    );
  }
  const placeholders = placeholdersOf(args);
  const keys = input ? inputKeysOf(input) : [];
  const unknown = keys && placeholders.filter((key) => !keys.includes(key));
  if (unknown && unknown.length > 0) {
    throw new Error(
      `${where}: ${unknown.map((key) => `$${key}`).join(", ")} ${unknown.length === 1 ? "is" : "are"} not ${input ? "an input key" : "declared; add it to .input()"}`
    );
  }
  return (values) =>
    fillArgv(args, (values ?? {}) as Readonly<Record<string, unknown>>);
}

export function step(name?: string): StepBuilder {
  return new StepBuilder(name === undefined ? {} : { name });
}

step.enqueue = <O = unknown>(
  name: string,
  input?: Record<string, unknown>,
  options?: EnqueueOptions
): Promise<Enqueued<O>> =>
  enqueueNamed("step", name, input ?? {}, options) as Promise<Enqueued<O>>;

interface WorkflowFields {
  readonly config?: WorkflowConfig;
  readonly description?: string;
  readonly input?: StandardSchemaV1;
  readonly name?: string;
}

class WorkflowBuilder<I = Empty, R = Empty> {
  readonly #fields: WorkflowFields;

  constructor(fields: WorkflowFields = {}) {
    this.#fields = fields;
  }

  config(config: WorkflowConfig): WorkflowBuilder<I, R> {
    return new WorkflowBuilder({ ...this.#fields, config });
  }

  describe(text: string): WorkflowBuilder<I, R> {
    return new WorkflowBuilder({ ...this.#fields, description: text });
  }

  input<S extends StandardSchemaV1>(
    schema: S
  ): WorkflowBuilder<Output<S>, Input<S>> {
    return new WorkflowBuilder({ ...this.#fields, input: schema });
  }

  do<O>(setup: SetupFn<I, O>): WorkflowDefinition<I, O, R> {
    return finishWorkflow<I, O, R>(
      this.#fields.name,
      this.#fields.description,
      this.#fields.input,
      setup,
      undefined,
      this.#fields.config
    );
  }
}

function finishWorkflow<I, O, R = I>(
  name: string | undefined,
  description: string | undefined,
  input: StandardSchemaV1 | undefined,
  setup: SetupFn<I, O>,
  staticTree?: LockedNode,
  config?: WorkflowConfig
): WorkflowDefinition<I, O, R> {
  const definition = lockable<WorkflowDefinition<I, O, R>>({
    ...(config === undefined ? {} : { config }),
    ...(description === undefined ? {} : { description }),
    ...(name === undefined ? { nameHint: nameHintOf("workflow") } : { name }),
    ...(input === undefined ? {} : { input }),
    kind: "workflow",
    setup,
  });
  return tagged(definition, name !== undefined, staticTree);
}

type TreeArg<O = unknown> = LockedNode<O> | (() => LockedNode<O>);

export type ResultTarget<O = unknown> =
  | {
      readonly __output?: O;
      readonly fn: (input: never) => unknown;
      readonly kind: "step";
      readonly name?: string;
    }
  | {
      readonly __output?: O;
      readonly kind: "workflow";
      readonly name?: string;
      readonly setup: SetupFn<never, O>;
    }
  | {
      readonly __output?: O;
      readonly kind: "step" | "workflow";
      readonly name: string;
    };

export interface WorkflowResults {
  all<O>(target: ResultTarget<O>): readonly O[];
  byName(name: string): unknown;
  entries(): readonly (readonly [string, unknown])[];
  get<O>(target: ResultTarget<O>): O | undefined;
}

const workflowResults: WorkflowResults = Object.freeze({
  all<O>(target: ResultTarget<O>): readonly O[] {
    const scope = ambient.currentWorkflow.get();
    if (scope === undefined) {
      return [];
    }
    const id = definitionIdOf(target as AnyDefinition);
    return scope
      .results()
      .filter((entry) => entry.definitionId === id)
      .map((entry) => entry.value as O);
  },
  byName(name: string): unknown {
    const scope = ambient.currentWorkflow.get();
    if (scope === undefined) {
      return undefined;
    }
    const matches = scope.results().filter((entry) => entry.name === name);
    return matches.at(-1)?.value;
  },
  entries(): readonly (readonly [string, unknown])[] {
    const scope = ambient.currentWorkflow.get();
    if (scope === undefined) {
      return [];
    }
    return scope
      .results()
      .map((entry) => [entry.name ?? entry.path.join("."), entry.value]);
  },
  get<O>(target: ResultTarget<O>): O | undefined {
    const scope = ambient.currentWorkflow.get();
    if (scope === undefined) {
      return undefined;
    }
    const id = definitionIdOf(target as AnyDefinition);
    const matches = scope
      .results()
      .filter((entry) => entry.definitionId === id);
    return matches.at(-1)?.value as O | undefined;
  },
});

const workflowSessions: SessionCollection = sessionCollectionOf(
  () => ambient.currentWorkflow.get()?.sessions
);

export interface WorkflowExport {
  enqueue<O = unknown>(
    name: string,
    input?: Record<string, unknown>,
    options?: EnqueueOptions
  ): Promise<Enqueued<O>>;
  readonly id: string | null;
  readonly input: Readonly<Record<string, unknown>> | null;
  readonly name: string | null;
  readonly results: WorkflowResults;
  sandbox(): Promise<SandboxHandle | null>;
  readonly sessions: SessionCollection;
  readonly stats: RunStats;
  readonly workspace: WorkspaceHandle | null;
  readonly worktree: WorkspaceWorktree | null;
  <O>(tree: TreeArg<O>): WorkflowDefinition<Empty, O>;
  <O>(name: string, tree: TreeArg<O>): WorkflowDefinition<Empty, O>;
  (name?: string): WorkflowBuilder;
}

function createWorkflow(
  first?: string | TreeArg,
  second?: TreeArg
): WorkflowDefinition | WorkflowBuilder {
  const name = typeof first === "string" ? first : undefined;
  const tree = typeof first === "string" ? second : first;
  if (tree === undefined) {
    return new WorkflowBuilder(name === undefined ? {} : { name });
  }
  if (typeof tree === "function") {
    return finishWorkflow(name, undefined, undefined, () => tree());
  }
  if (!isLockedNode(tree)) {
    throw new Error(
      `workflow(${name ? `"${name}"` : ""}): expected a locked node or a function returning one`
    );
  }
  return finishWorkflow(name, undefined, undefined, () => tree, tree);
}

Object.defineProperties(createWorkflow, {
  enqueue: {
    enumerable: true,
    value: <O = unknown>(
      name: string,
      input?: Record<string, unknown>,
      options?: EnqueueOptions
    ): Promise<Enqueued<O>> =>
      enqueueNamed("workflow", name, input ?? {}, options) as Promise<
        Enqueued<O>
      >,
  },
  id: {
    enumerable: true,
    get: (): string | null => ambient.currentWorkflow.get()?.id ?? null,
  },
  input: {
    enumerable: true,
    get: (): Readonly<Record<string, unknown>> | null =>
      ambient.currentWorkflow.get()?.input ?? null,
  },
  name: {
    enumerable: true,
    get: (): string | null => ambient.currentWorkflow.get()?.name ?? null,
  },
  results: {
    enumerable: true,
    value: workflowResults,
  },
  sandbox: {
    enumerable: true,
    value: (): Promise<SandboxHandle | null> =>
      ambient.currentWorkflow.get()?.environment?.sandbox() ??
      Promise.resolve(null),
  },
  sessions: {
    enumerable: true,
    value: workflowSessions,
  },
  stats: {
    enumerable: true,
    get: (): RunStats =>
      ambient.currentWorkflow.get()?.sessions.stats() ?? emptyRunStats(),
  },
  workspace: {
    enumerable: true,
    get: (): WorkspaceHandle | null =>
      ambient.currentWorkflow.get()?.environment?.workspace ?? null,
  },
  worktree: {
    enumerable: true,
    get: (): WorkspaceWorktree | null =>
      ambient.currentWorkflow.get()?.environment?.worktree ?? null,
  },
});

export const workflow: WorkflowExport = createWorkflow as WorkflowExport;

observable(workflow, RUNS);
