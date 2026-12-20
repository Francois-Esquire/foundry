import { canonicalizeJson } from "@foundry/lib/json";
import type { Bail } from "@foundry/workflows/types";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import {
  claimLoadDefinition,
  ownRun,
  trackCreatedDeclaration,
  trackLockedDeclaration,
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
  StepRecord,
  WorkflowConfig,
  WorkflowRecord,
} from "~/lib/definitions";
import { isBoundDefinition, rootLock } from "~/lib/definitions";
import { captureRunExec, sessionCollectionOf } from "~/lib/definitions/context";
import {
  DEFINITION_IDENTITY,
  DEFINITION_SOURCE,
  EXPLICIT_NAME,
  STATIC_TREE,
} from "~/lib/definitions/handles";
import type { Input, Output } from "~/lib/definitions/schema";
import { inputKeysOf } from "~/lib/definitions/schema";
import type { RunStats, SessionCollection } from "~/lib/definitions/types";
import { observable, RUNS } from "~/lib/events/source";
import { emptyRunStats } from "~/lib/runs/session-tracker";
import { definitionIdOf } from "~/lib/runs/workflow-scope";
import { timeoutMs } from "~/lib/schedule/cadence";
import { sha256HexSync } from "~/lib/shared/hash";
import type { StepDefinition, WorkflowDefinition } from "./lock";
import { lockable } from "./lock";
import {
  buildPipelineTree,
  buildStaticPipelineTree,
  trackStageTargets,
} from "./pipeline";
import { synthesizePipelineSchema } from "./pipeline-schema";
import type {
  ArgumentOutputs,
  ArgumentRecord,
  ChainedConflict,
  ChainedInput,
  Empty,
  FirstConflict,
  FirstInput,
  InputConflictError,
  IsRecordType,
  MergeInputs,
  PipelineStage,
  PipelineTarget,
  RecordBranchConflict,
  RecordInputs,
  RecordOutputs,
  TargetOutput,
} from "./pipeline-types";
import { isPipelineTarget, unwrapTarget } from "./pipeline-types";

type Produces<O, X> = unknown extends O ? X : O;

const WORKFLOW_NAME_HINT =
  'give it one: workflow("name") or export it as a named constant';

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
  definition: WorkflowRecord<never, unknown>,
  sourceText?: string
): string {
  const source = sourceText ?? definition.setup.toString();
  const hash = sha256HexSync(`${definition.kind}:${source}`).slice(0, 16);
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
  staticTree?: LockedNode,
  sourceText?: string
): D {
  if (sourceText !== undefined) {
    Object.defineProperty(definition, DEFINITION_SOURCE, {
      value: sourceText,
    });
  }
  if (definition.kind === "step" || definition.name !== undefined) {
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
  readonly name: string;
  readonly output?: StandardSchemaV1;
}

type StepInputSource = "previous" | "schema" | "typed";

type StepMark<N extends string, S extends StepInputSource> = S extends "schema"
  ? { readonly name: N }
  : { readonly input?: undefined; readonly name: N };

class StepBuilder<
  I = Empty,
  R = Empty,
  Ret = unknown,
  O = unknown,
  N extends string = string,
  S extends StepInputSource = "previous",
> {
  declare readonly __source?: S;
  readonly #fields: StepFields;

  constructor(fields: StepFields) {
    this.#fields = fields;
  }

  describe(text: string): StepBuilder<I, R, Ret, O, N, S> {
    return new StepBuilder({ ...this.#fields, description: text });
  }

  config(config: StepConfig): StepBuilder<I, R, Ret, O, N, S> {
    if (
      config.pool !== undefined &&
      (config.pool.length === 0 || config.pool.trim() !== config.pool)
    ) {
      throw new Error(
        `step(${JSON.stringify(this.#fields.name)}).config(): pool name must be non-blank with no leading or trailing whitespace`
      );
    }
    if (config.timeout !== undefined) {
      try {
        timeoutMs(config.timeout);
      } catch (error) {
        throw new Error(
          `step(${JSON.stringify(this.#fields.name)}).config(): cannot read timeout ${JSON.stringify(config.timeout)} (want e.g. 30s, 10m, or milliseconds)`,
          { cause: error }
        );
      }
    }
    return new StepBuilder({ ...this.#fields, config });
  }

  input<Schema extends StandardSchemaV1>(
    schema: Schema
  ): StepBuilder<Output<Schema>, Input<Schema>, Ret, O, N, "schema"> {
    return new StepBuilder({ ...this.#fields, input: schema });
  }

  output<Schema extends StandardSchemaV1>(
    schema: Schema
  ): StepBuilder<I, R, Input<Schema>, Output<Schema>, N, S> {
    return new StepBuilder({ ...this.#fields, output: schema });
  }

  exec<P = Empty>(
    this: StepBuilder<Empty, Empty, Ret, O, N, "previous">,
    command: string | ((input: P) => CommandLine | Promise<CommandLine>),
    options?: ExecOptions | ((input: P) => ExecOptions | Promise<ExecOptions>)
  ): StepDefinition<P, CommandResult, P> & StepMark<N, "previous">;
  exec(
    command: string | ((input: I) => CommandLine | Promise<CommandLine>),
    options?: ExecOptions | ((input: I) => ExecOptions | Promise<ExecOptions>)
  ): StepDefinition<I, CommandResult, R> & StepMark<N, S>;
  exec(
    command: string | ((input: never) => CommandLine | Promise<CommandLine>),
    options?:
      | ExecOptions
      | ((input: never) => ExecOptions | Promise<ExecOptions>)
  ): unknown {
    const run =
      typeof command === "string"
        ? templateCommand(command, this.#fields)
        : command;
    const { output: _output, ...fields } = this.#fields;
    const sourceText =
      typeof command === "string"
        ? `exec:${command}`
        : `exec:${command.toString()}`;
    const definition = lockable<StepDefinition<never, CommandResult>>({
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
      name: fields.name,
      ...(fields.input === undefined ? {} : { input: fields.input }),
      kind: "step",
    });
    return tagged(definition, undefined, sourceText);
  }

  do<X extends Ret | Bail<unknown>, P = Empty>(
    this: StepBuilder<Empty, Empty, Ret, O, N, "previous">,
    fn: StepFn<P, X>
  ): StepDefinition<P, Produces<O, Exclude<X, Bail<unknown>>>, P> &
    StepMark<N, "previous">;
  do<X extends Ret | Bail<unknown>>(
    fn: StepFn<I, X>
  ): StepDefinition<I, Produces<O, Exclude<X, Bail<unknown>>>, R> &
    StepMark<N, S>;
  do(fn: StepFn<never, unknown>): unknown {
    const { config, description, input, name, output } = this.#fields;
    const definition = lockable<StepDefinition<never>>({
      ...(config === undefined ? {} : { config }),
      ...(description === undefined ? {} : { description }),
      fn,
      ...(input === undefined ? {} : { input }),
      kind: "step",
      name,
      ...(output === undefined ? {} : { output }),
    });
    return tagged(definition);
  }
}

type CommandLine = readonly string[];

function templateCommand(
  template: string,
  { input, name }: StepFields
): (values: unknown) => CommandLine {
  const where = `step(${JSON.stringify(name)}).exec(${JSON.stringify(template)})`;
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

interface Untyped {
  readonly untyped: never;
}

export function step<I = Empty, X = unknown, const N extends string = string>(
  name: N,
  fn: StepFn<I, X | Bail<unknown>>
): StepDefinition<I, Exclude<X, Bail<unknown>>, I> & StepMark<N, "previous">;
export function step<I = Untyped, X = unknown, const N extends string = string>(
  name: N
): [I] extends [Untyped]
  ? StepBuilder<Empty, Empty, unknown, unknown, N>
  : StepBuilder<I, I, X, X, N, "typed">;
export function step(name: string, fn?: StepFn<never, unknown>): unknown {
  if (typeof name !== "string" || name.trim() === "") {
    throw new TypeError('step(): give it a name, as in step("Read diff")');
  }
  const builder = new StepBuilder({ name });
  return fn === undefined ? builder : builder.do(fn);
}

type InlineBranches<P> = Readonly<
  Record<string, StepDefinition<P, unknown, P>>
>;

type InlineArguments<P> = readonly [
  StepDefinition<P, unknown, P>,
  ...StepDefinition<P, unknown, P>[],
];

type BranchArguments<P> = readonly [
  StepDefinition<P, unknown, P> | PipelineTarget,
  ...(StepDefinition<P, unknown, P> | PipelineTarget)[],
];

interface WorkflowFields {
  readonly config?: WorkflowConfig;
  readonly description?: string;
  readonly input?: StandardSchemaV1;
  readonly name?: string;
}

export interface WorkflowPipeline<I = Empty, O = unknown, R = I>
  extends WorkflowDefinition<I, O, R> {
  next<X>(target: StepDefinition<O, X, O>): WorkflowPipeline<I, X, R>;
  next<T extends PipelineTarget>(
    target: [ChainedConflict<R, O, T>] extends [never]
      ? T
      : InputConflictError<ChainedConflict<R, O, T>>
  ): WorkflowPipeline<
    MergeInputs<I, ChainedInput<O, T>>,
    TargetOutput<T>,
    MergeInputs<R, ChainedInput<O, T>>
  >;
  parallel<const B extends InlineBranches<O>>(
    branches: B
  ): WorkflowPipeline<I, RecordOutputs<B>, R>;
  parallel<
    const B extends Readonly<
      Record<string, StepDefinition<O, unknown, O> | PipelineTarget>
    >,
  >(
    branches: [RecordBranchConflict<R, B, O>] extends [never]
      ? B
      : InputConflictError<RecordBranchConflict<R, B, O>>
  ): WorkflowPipeline<
    RecordInputs<I, B, O>,
    RecordOutputs<B>,
    RecordInputs<R, B, O>
  >;
  parallel<const B extends InlineArguments<O>>(
    ...branches: B | InlineArguments<O>
  ): WorkflowPipeline<I, ArgumentOutputs<B>, R>;
  parallel<const B extends BranchArguments<O>>(
    ...branches: [RecordBranchConflict<R, ArgumentRecord<B>, O>] extends [never]
      ? B | BranchArguments<O>
      : [InputConflictError<RecordBranchConflict<R, ArgumentRecord<B>, O>>]
  ): WorkflowPipeline<
    RecordInputs<I, ArgumentRecord<B>, O>,
    ArgumentOutputs<B>,
    RecordInputs<R, ArgumentRecord<B>, O>
  >;
}

type Undeclared<D> = D extends true ? false : true;

class WorkflowBuilder<I = Empty, R = Empty, D extends boolean = false> {
  declare readonly __declared?: D;
  readonly #fields: WorkflowFields;

  constructor(fields: WorkflowFields = {}) {
    this.#fields = fields;
  }

  config(config: WorkflowConfig): WorkflowBuilder<I, R, D> {
    if (
      config.pool !== undefined &&
      (config.pool.length === 0 || config.pool.trim() !== config.pool)
    ) {
      throw new Error(
        "workflow().config(): pool name must be non-blank with no leading or trailing whitespace"
      );
    }
    return new WorkflowBuilder({ ...this.#fields, config });
  }

  describe(text: string): WorkflowBuilder<I, R, D> {
    return new WorkflowBuilder({ ...this.#fields, description: text });
  }

  input<S extends StandardSchemaV1>(
    schema: S &
      (IsRecordType<Output<S>> extends true
        ? unknown
        : InputConflictError<"workflow input must be an object">)
  ): WorkflowBuilder<Output<S>, Input<S>, true> {
    return new WorkflowBuilder({ ...this.#fields, input: schema });
  }

  parallel<const B extends InlineBranches<I>>(
    branches: B
  ): WorkflowPipeline<I, RecordOutputs<B>, R>;
  parallel<
    const B extends Readonly<
      Record<string, StepDefinition<I, unknown, I> | PipelineTarget>
    >,
  >(
    branches: [RecordBranchConflict<R, B, Empty, I, Undeclared<D>>] extends [
      never,
    ]
      ? B
      : InputConflictError<RecordBranchConflict<R, B, Empty, I, Undeclared<D>>>
  ): WorkflowPipeline<
    RecordInputs<I, B, Empty, Undeclared<D>>,
    RecordOutputs<B>,
    RecordInputs<R, B, Empty, Undeclared<D>>
  >;
  parallel<const B extends InlineArguments<I>>(
    ...branches: B | InlineArguments<I>
  ): WorkflowPipeline<I, ArgumentOutputs<B>, R>;
  parallel<const B extends BranchArguments<I>>(
    ...branches: [
      RecordBranchConflict<R, ArgumentRecord<B>, Empty, I, Undeclared<D>>,
    ] extends [never]
      ? B | BranchArguments<I>
      : [
          InputConflictError<
            RecordBranchConflict<R, ArgumentRecord<B>, Empty, I, Undeclared<D>>
          >,
        ]
  ): WorkflowPipeline<
    RecordInputs<I, ArgumentRecord<B>, Empty, Undeclared<D>>,
    ArgumentOutputs<B>,
    RecordInputs<R, ArgumentRecord<B>, Empty, Undeclared<D>>
  >;
  parallel(...branches: readonly unknown[]): unknown {
    return finishPipeline(this.#fields, [toParallelStage(branches)]);
  }

  next<X>(target: StepDefinition<I, X, I>): WorkflowPipeline<I, X, R>;
  next<T extends PipelineTarget>(
    target: [FirstConflict<R, I, Undeclared<D>, T>] extends [never]
      ? T
      : InputConflictError<FirstConflict<R, I, Undeclared<D>, T>>
  ): WorkflowPipeline<
    MergeInputs<I, FirstInput<Undeclared<D>, T>>,
    TargetOutput<T>,
    MergeInputs<R, FirstInput<Undeclared<D>, T>>
  >;
  next(target: unknown): unknown {
    return finishPipeline(this.#fields, [toNextStage(target)]);
  }

  do<O>(
    fn: (input: I) => O | Promise<O>
  ): WorkflowDefinition<I, Exclude<O, Bail<unknown>>, R> {
    const body: StepRecord<Readonly<Record<string, unknown>>, unknown> = {
      fn: (given) => (fn as (input: unknown) => unknown)(given),
      kind: "step",
      name: "$do",
    };
    const { config, description, input, name } = this.#fields;
    return finishWorkflow(
      name,
      description,
      input,
      (launched) => rootLock(body, launched ?? {}) as LockedNode<never>,
      rootLock(body, {}),
      config,
      `pipeline:do:first:${fn.toString()}`
    );
  }
}

function toNextStage(target: unknown): PipelineStage {
  if (!isPipelineTarget(target)) {
    throw new TypeError(
      'workflow.next(): give it a step or a workflow, as in .next(step("Read diff", () => ...))'
    );
  }
  return { kind: "next", target };
}

const RECORD_FORM_HINT =
  "use the record form to choose keys, as in .parallel({ first: a, second: b })";

function branchesByName(
  branches: readonly unknown[]
): Readonly<Record<string, unknown>> {
  const named = new Map<string, unknown>();
  for (const branch of branches) {
    if (!isPipelineTarget(branch)) {
      throw new TypeError(
        'workflow.parallel(): every argument is a step or a workflow, as in .parallel(step("Lint", () => ...), step("Run tests", () => ...))'
      );
    }
    const { name } = unwrapTarget(branch);
    if (name === undefined) {
      throw new TypeError(
        `workflow.parallel(): a workflow without a name has no key; ${RECORD_FORM_HINT}`
      );
    }
    if (named.has(name)) {
      throw new TypeError(
        `workflow.parallel(): two branches are named ${JSON.stringify(name)}; ${RECORD_FORM_HINT}`
      );
    }
    named.set(name, branch);
  }
  return Object.fromEntries(named);
}

function toParallelStage(branches: readonly unknown[]): PipelineStage {
  const [first] = branches;
  if (Array.isArray(first)) {
    throw new TypeError(
      "workflow.parallel(): branches are not passed as an array; write .parallel(a, b) or .parallel({ a, b })"
    );
  }
  const record = (
    branches.length > 1 || isPipelineTarget(first)
      ? branchesByName(branches)
      : (first ?? {})
  ) as Readonly<Record<string, unknown>>;
  const entries = Object.entries(record);
  if (entries.length === 0) {
    throw new Error("workflow.parallel(): expected at least one branch");
  }
  for (const [key, branch] of entries) {
    if (!isPipelineTarget(branch)) {
      throw new TypeError(
        `workflow.parallel(): branch ${JSON.stringify(key)} is not a step or a workflow; write it as ${key}: step("Name", () => ...)`
      );
    }
  }
  return {
    branches: record as Readonly<Record<string, PipelineTarget>>,
    kind: "parallel-record",
  };
}

function stableBindingSource(target: PipelineTarget): string {
  if (!isBoundDefinition(target)) {
    return "";
  }
  if (target.binding.kind === "mapper") {
    return `+with-mapper:${target.binding.fn.toString()}`;
  }
  try {
    return `+with-literal:${canonicalizeJson(target.binding.values)}`;
  } catch {
    return `+with-literal:${String(target.binding.values)}`;
  }
}

function targetSourceText(target: PipelineTarget): string {
  const definition = unwrapTarget(target);
  const base =
    definition.kind === "step" || definition.name !== undefined
      ? `${definition.kind}:name:${definition.name}`
      : `${definition.kind}:src:${
          typeof Reflect.get(definition, DEFINITION_SOURCE) === "string"
            ? (Reflect.get(definition, DEFINITION_SOURCE) as string)
            : definition.setup.toString()
        }`;
  return `${base}${stableBindingSource(target)}`;
}

function pipelineSourceText(stages: readonly PipelineStage[]): string {
  const parts = stages.map((stage) => {
    if (stage.kind === "next") {
      return `next:${targetSourceText(stage.target)}`;
    }
    return `parallel-record:{${Object.entries(stage.branches)
      .map(
        ([key, branch]) => `${JSON.stringify(key)}:${targetSourceText(branch)}`
      )
      .join(",")}}`;
  });
  return `pipeline:${parts.join("|")}`;
}

function finishPipeline<I, O, R>(
  fields: WorkflowFields,
  stages: readonly PipelineStage[]
): WorkflowPipeline<I, O, R> {
  trackStageTargets(stages);
  const schema = synthesizePipelineSchema(fields.input, stages);
  const staticTree = buildStaticPipelineTree(stages);
  const sourceText = pipelineSourceText(stages);
  const setup: SetupFn<I, O> = (input) =>
    buildPipelineTree(
      stages,
      (input ?? {}) as Readonly<Record<string, unknown>>
    ) as LockedNode<O>;
  const definition = finishWorkflow<I, O, R>(
    fields.name,
    fields.description,
    schema,
    setup,
    staticTree,
    fields.config,
    sourceText
  );
  Object.defineProperties(definition, {
    next: {
      configurable: true,
      enumerable: true,
      value: (target: unknown) => {
        trackLockedDeclaration(definition);
        return finishPipeline(fields, [...stages, toNextStage(target)]);
      },
    },
    parallel: {
      configurable: true,
      enumerable: true,
      value: (...branches: readonly unknown[]) => {
        trackLockedDeclaration(definition);
        return finishPipeline(fields, [...stages, toParallelStage(branches)]);
      },
    },
  });
  return definition as WorkflowPipeline<I, O, R>;
}

function finishWorkflow<I, O, R = I>(
  name: string | undefined,
  description: string | undefined,
  input: StandardSchemaV1 | undefined,
  setup: SetupFn<I, O>,
  staticTree?: LockedNode,
  config?: WorkflowConfig,
  sourceText?: string
): WorkflowDefinition<I, O, R> {
  const definition = lockable<WorkflowDefinition<I, O, R>>({
    ...(config === undefined ? {} : { config }),
    ...(description === undefined ? {} : { description }),
    ...(name === undefined ? { nameHint: WORKFLOW_NAME_HINT } : { name }),
    ...(input === undefined ? {} : { input }),
    kind: "workflow",
    setup,
  });
  return tagged(definition, staticTree, sourceText);
}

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
  readonly id: string | null;
  readonly input: Readonly<Record<string, unknown>> | null;
  readonly name: string | null;
  readonly results: WorkflowResults;
  readonly sessions: SessionCollection;
  readonly stats: RunStats;
  <O>(
    name: string,
    body: () => O | Promise<O>
  ): WorkflowDefinition<Empty, Exclude<O, Bail<unknown>>, Empty>;
  (name?: string): WorkflowBuilder;
}

function createWorkflow(
  name?: string,
  body?: () => unknown
): WorkflowDefinition | WorkflowBuilder {
  if (name !== undefined && (typeof name !== "string" || name.trim() === "")) {
    throw new TypeError(
      'workflow(): give it a name, as in workflow("checks"), or leave the name out'
    );
  }
  const builder = new WorkflowBuilder(name === undefined ? {} : { name });
  if (body === undefined) {
    return builder;
  }
  if (typeof name !== "string" || typeof body !== "function") {
    throw new TypeError(
      'workflow(): give it a name and a function, as in workflow("checks", async () => ...)'
    );
  }
  return builder.do(body);
}

Object.defineProperties(createWorkflow, {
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
  sessions: {
    enumerable: true,
    value: workflowSessions,
  },
  stats: {
    enumerable: true,
    get: (): RunStats =>
      ambient.currentWorkflow.get()?.sessions.stats() ?? emptyRunStats(),
  },
});

export const workflow: WorkflowExport = createWorkflow as WorkflowExport;

observable(workflow, RUNS);
