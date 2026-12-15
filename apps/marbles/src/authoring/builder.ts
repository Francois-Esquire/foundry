import { canonicalizeJson } from "@foundry/lib/json";
import type { Bail } from "@foundry/workflows/types";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import {
  activeSetupCounters,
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
} from "~/lib/definitions";
import { isLockedNode } from "~/lib/definitions";
import {
  activeRunArtifact,
  borrowedWorktree,
  captureRunExec,
  sessionCollectionOf,
} from "~/lib/definitions/context";
import {
  DEFINITION_IDENTITY,
  DEFINITION_SOURCE,
  EXPLICIT_NAME,
  STATIC_TREE,
} from "~/lib/definitions/handles";
import type { Input, Output } from "~/lib/definitions/schema";
import { inputKeysOf } from "~/lib/definitions/schema";
import type {
  RunArtifact,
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
  Accepts,
  Children,
  Enqueued,
  EnqueueOptions,
  LiteralArgs,
  NoInput,
  StepDefinition,
  WorkflowDefinition,
} from "./lock";
import { lockable } from "./lock";
import {
  buildPipelineTree,
  buildStaticPipelineTree,
  trackStageTargets,
} from "./pipeline";
import { synthesizePipelineSchema } from "./pipeline-schema";
import type {
  Empty,
  InputConflictError,
  MergeInputs,
  NextConflict,
  PipelineMapper,
  PipelineStage,
  PipelineTarget,
  RecordBranchConflict,
  RecordInputs,
  RecordOutputs,
  SequenceConflict,
  SequenceInputs,
  SequenceOutput,
  TargetInput,
  TargetOutput,
  TupleConflict,
  TupleInputs,
  TupleOutputs,
  UnboundFromPrev,
} from "./pipeline-types";
import {
  isBoundDefinition,
  isPipelineTarget,
  unwrapTarget,
} from "./pipeline-types";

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
  if (sourceText !== undefined) {
    Object.defineProperty(definition, DEFINITION_SOURCE, {
      value: sourceText,
    });
  }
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
    if (
      config.pool !== undefined &&
      (config.pool.length === 0 || config.pool.trim() !== config.pool)
    ) {
      throw new Error(
        "step().config(): pool name must be non-blank with no leading or trailing whitespace"
      );
    }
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

export interface WorkflowPipeline<I = Empty, O = unknown, R = I>
  extends WorkflowDefinition<I, O, R> {
  do<NextO>(
    fn: (results: O, input: I) => NextO | Promise<NextO>
  ): WorkflowPipeline<I, NextO, R>;
  next<T extends PipelineTarget>(
    target: [NextConflict<R, O, T>] extends [never]
      ? T
      : InputConflictError<NextConflict<R, O, T>>
  ): WorkflowPipeline<
    MergeInputs<I, UnboundFromPrev<O, TargetInput<T>>>,
    TargetOutput<T>,
    MergeInputs<R, UnboundFromPrev<O, TargetInput<T>>>
  >;
  next<T extends PipelineTarget>(
    target: T,
    mapper: (results: O, input: I) => TargetInput<T> | Promise<TargetInput<T>>
  ): WorkflowPipeline<I, TargetOutput<T>, R>;
  next<const S extends readonly [PipelineTarget, ...PipelineTarget[]]>(
    targets: [SequenceConflict<R, O, S>] extends [never]
      ? S
      : InputConflictError<SequenceConflict<R, O, S>>
  ): WorkflowPipeline<
    SequenceInputs<I, O, S>,
    SequenceOutput<O, S>,
    SequenceInputs<R, O, S>
  >;
  parallel<const B extends readonly PipelineTarget[]>(
    branches: [TupleConflict<R, B, O>] extends [never]
      ? B
      : InputConflictError<TupleConflict<R, B, O>>
  ): WorkflowPipeline<
    TupleInputs<I, B, O>,
    TupleOutputs<B>,
    TupleInputs<R, B, O>
  >;
  parallel<const B extends Readonly<Record<string, PipelineTarget>>>(
    branches: [RecordBranchConflict<R, B, O>] extends [never]
      ? B
      : InputConflictError<RecordBranchConflict<R, B, O>>
  ): WorkflowPipeline<
    RecordInputs<I, B, O>,
    RecordOutputs<B>,
    RecordInputs<R, B, O>
  >;
  parallel<C extends Children>(
    children: C & Accepts<R, C>,
    ...input: LiteralArgs<R, C>
  ): LockedNode<O>;
  parallel(...none: NoInput<R>): LockedNode<O>;
}

class WorkflowBuilder<I = Empty, R = Empty> {
  readonly #fields: WorkflowFields;

  constructor(fields: WorkflowFields = {}) {
    this.#fields = fields;
  }

  config(config: WorkflowConfig): WorkflowBuilder<I, R> {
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

  describe(text: string): WorkflowBuilder<I, R> {
    return new WorkflowBuilder({ ...this.#fields, description: text });
  }

  input<S extends StandardSchemaV1>(
    schema: S
  ): WorkflowBuilder<Output<S>, Input<S>> {
    return new WorkflowBuilder({ ...this.#fields, input: schema });
  }

  parallel<const B extends readonly PipelineTarget[]>(
    branches: [TupleConflict<R, B>] extends [never]
      ? B
      : InputConflictError<TupleConflict<R, B>>
  ): WorkflowPipeline<TupleInputs<I, B>, TupleOutputs<B>, TupleInputs<R, B>>;
  parallel<const B extends Readonly<Record<string, PipelineTarget>>>(
    branches: [RecordBranchConflict<R, B>] extends [never]
      ? B
      : InputConflictError<RecordBranchConflict<R, B>>
  ): WorkflowPipeline<RecordInputs<I, B>, RecordOutputs<B>, RecordInputs<R, B>>;
  parallel(branches: unknown): unknown {
    return finishPipeline(this.#fields, [toParallelStage(branches)]);
  }

  next<T extends PipelineTarget>(
    target: [NextConflict<R, Empty, T>] extends [never]
      ? T
      : InputConflictError<NextConflict<R, Empty, T>>
  ): WorkflowPipeline<
    MergeInputs<I, TargetInput<T>>,
    TargetOutput<T>,
    MergeInputs<R, TargetInput<T>>
  >;
  next<T extends PipelineTarget>(
    target: T,
    mapper: (
      results: Empty,
      input: I
    ) => TargetInput<T> | Promise<TargetInput<T>>
  ): WorkflowPipeline<I, TargetOutput<T>, R>;
  next<const S extends readonly [PipelineTarget, ...PipelineTarget[]]>(
    targets: [SequenceConflict<R, Empty, S>] extends [never]
      ? S
      : InputConflictError<SequenceConflict<R, Empty, S>>
  ): WorkflowPipeline<
    SequenceInputs<I, Empty, S>,
    SequenceOutput<Empty, S>,
    SequenceInputs<R, Empty, S>
  >;
  next(target: unknown, mapper?: unknown): unknown {
    return finishPipeline(this.#fields, toNextStages(target, mapper));
  }

  build<O>(setup: SetupFn<I, O>): WorkflowDefinition<I, O, R> {
    return finishWorkflow<I, O, R>(
      this.#fields.name,
      this.#fields.description,
      this.#fields.input,
      setup,
      undefined,
      this.#fields.config
    );
  }

  do<O>(fn: (input: I) => O | Promise<O>): WorkflowPipeline<I, O, R> {
    return finishPipeline<I, O, R>(this.#fields, [toDoStage(fn, false)]);
  }
}

function toDoStage(
  fn: (...args: never[]) => unknown,
  takesResults: boolean
): Extract<PipelineStage, { readonly kind: "do" }> {
  const stepRecord: StepRecord<Readonly<Record<string, unknown>>, unknown> = {
    fn: takesResults
      ? (payload) =>
          (fn as (results: unknown, input: unknown) => unknown)(
            payload.__results,
            payload.__input
          )
      : (input) => (fn as (input: unknown) => unknown)(input),
    kind: "step",
    name: "$do",
  };
  return {
    kind: "do",
    sourceText: fn.toString(),
    step: stepRecord,
    takesResults,
  };
}

function toNextStages(target: unknown, mapper?: unknown): PipelineStage[] {
  if (Array.isArray(target)) {
    if (target.length === 0) {
      throw new Error("workflow.next(): expected at least one step");
    }
    return (target as readonly PipelineTarget[]).map((item) => ({
      kind: "next",
      target: item,
    }));
  }
  return [
    mapper === undefined
      ? { kind: "next", target: target as PipelineTarget }
      : {
          kind: "next",
          mapper: mapper as PipelineMapper,
          target: target as PipelineTarget,
        },
  ];
}

function toParallelStage(branches: unknown): PipelineStage {
  if (Array.isArray(branches)) {
    if (branches.length === 0) {
      throw new Error("workflow.parallel(): expected at least one branch");
    }
    return {
      branches: [...(branches as readonly PipelineTarget[])],
      kind: "parallel-array",
    };
  }
  const record = branches as Readonly<Record<string, PipelineTarget>>;
  if (Object.keys(record).length === 0) {
    throw new Error("workflow.parallel(): expected at least one branch");
  }
  return {
    branches: { ...record },
    kind: "parallel-record",
  };
}

function isParallelPipelineArg(
  value: unknown,
  hasLiteral: boolean
): value is
  | readonly PipelineTarget[]
  | Readonly<Record<string, PipelineTarget>> {
  if (Array.isArray(value)) {
    return true;
  }
  if (typeof value !== "object" || value === null || isLockedNode(value)) {
    return false;
  }
  const values = Object.values(value);
  if (values.length === 0) {
    return !hasLiteral;
  }
  return values.every((item) => isPipelineTarget(item));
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
    definition.name === undefined
      ? `${definition.kind}:src:${
          typeof Reflect.get(definition, DEFINITION_SOURCE) === "string"
            ? (Reflect.get(definition, DEFINITION_SOURCE) as string)
            : (definition.kind === "step"
                ? definition.fn
                : definition.setup
              ).toString()
        }`
      : `${definition.kind}:name:${definition.name}`;
  return `${base}${stableBindingSource(target)}`;
}

function pipelineSourceText(stages: readonly PipelineStage[]): string {
  const parts = stages.map((stage) => {
    if (stage.kind === "do") {
      return `do:${stage.takesResults ? "chained" : "first"}:${stage.sourceText}`;
    }
    if (stage.kind === "next") {
      const mapper = stage.mapper ? `:${stage.mapper.toString()}` : "";
      return `next:${targetSourceText(stage.target)}${mapper}`;
    }
    if (stage.kind === "parallel-array") {
      return `parallel-array:[${stage.branches.map(targetSourceText).join(",")}]`;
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
  const lockParallel = definition.parallel;
  Object.defineProperties(definition, {
    do: {
      configurable: true,
      enumerable: true,
      value: (fn: (results: unknown, input: unknown) => unknown) => {
        trackLockedDeclaration(definition);
        return finishPipeline(fields, [...stages, toDoStage(fn, true)]);
      },
    },
    next: {
      configurable: true,
      enumerable: true,
      value: (target: unknown, mapper?: PipelineMapper) => {
        trackLockedDeclaration(definition);
        return finishPipeline(fields, [
          ...stages,
          ...toNextStages(target, mapper),
        ]);
      },
    },
    parallel: {
      configurable: true,
      enumerable: true,
      value: (...args: unknown[]) => {
        const [arg, literal] = args;
        if (isParallelPipelineArg(arg, args.length > 1)) {
          trackLockedDeclaration(definition);
          return finishPipeline(fields, [...stages, toParallelStage(arg)]);
        }
        return (
          lockParallel as (
            children?: Children,
            lit?: Record<string, unknown>
          ) => LockedNode
        )(
          arg as Children | undefined,
          literal as Record<string, unknown> | undefined
        );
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
    ...(name === undefined ? { nameHint: nameHintOf("workflow") } : { name }),
    ...(input === undefined ? {} : { input }),
    kind: "workflow",
    setup,
  });
  return tagged(definition, name !== undefined, staticTree, sourceText);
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
  readonly artifact: RunArtifact | null;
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
  artifact: {
    enumerable: true,
    get: (): RunArtifact | null =>
      ambient.currentWorkflow.get() === undefined ? null : activeRunArtifact(),
  },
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
    get: (): WorkspaceWorktree | null => {
      const worktree =
        ambient.currentWorkflow.get()?.environment?.worktree ?? null;
      return worktree === null ? null : borrowedWorktree(worktree);
    },
  },
});

export const workflow: WorkflowExport = createWorkflow as WorkflowExport;

observable(workflow, RUNS);
