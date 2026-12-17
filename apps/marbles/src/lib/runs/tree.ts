import { isSuspendSignal } from "@foundry/workflows/executable";
import type { StepContext, StepSpec } from "@foundry/workflows/step";
import { Step } from "@foundry/workflows/step";
import type { RetryPolicy } from "@foundry/workflows/types";
import { isBail } from "@foundry/workflows/types";
import { ambient } from "~/lib/async-context";
import type {
  AnyDefinition,
  LockedNode,
  StepRecord,
  WorkflowRecord,
} from "~/lib/definitions";
import { isLockedNode, rootLock } from "~/lib/definitions";
import type { Bindings } from "~/lib/definitions/bindings";
import { DEFINITION_SOURCE } from "~/lib/definitions/handles";
import { notJson, validate } from "~/lib/definitions/schema";
import { withinDurableContext } from "~/lib/durable";
import { asRun } from "~/lib/runs/calling";
import { withinContext } from "~/lib/runs/context";
import type { RunEnvironment } from "~/lib/runs/environment";
import type { RunExecution } from "~/lib/runs/queue";
import type { Frame, RunScope, RunScopes } from "~/lib/runs/scope";
import {
  current,
  PAUSE_KIND,
  raceAbort,
  setupCounters,
  workingDirectory,
} from "~/lib/runs/scope";
import {
  createWorkflowScope,
  type WorkflowScope,
} from "~/lib/runs/workflow-scope";
import { timeoutMs } from "~/lib/schedule/cadence";
import { sha256HexSync } from "~/lib/shared/hash";

type Input = Readonly<Record<string, unknown>>;

type Nesting = readonly WorkflowRecord<Input>[];

const NESTED = "$workflow";

function describe(definition: AnyDefinition, key: string): string {
  return definition.name ? `"${definition.name}"` : `"${key}"`;
}

function isStep(
  definition: AnyDefinition
): definition is StepRecord<Input, unknown> {
  return definition.kind === "step";
}

function isWorkflow(
  definition: AnyDefinition
): definition is WorkflowRecord<Input> {
  return definition.kind === "workflow";
}

type Body =
  | { readonly kind: "step"; readonly step: StepRecord<Input, unknown> }
  | { readonly kind: "workflow"; readonly workflow: WorkflowRecord<Input> };

function bodyOf(definition: AnyDefinition, key: string): Body {
  if (isStep(definition)) {
    return { kind: "step", step: definition };
  }
  if (isWorkflow(definition)) {
    return { kind: "workflow", workflow: definition };
  }
  throw new Error(
    `${describe(definition, key)}: a node must lock a step or a workflow`
  );
}

function nestingOf(definition: AnyDefinition): Nesting {
  return isWorkflow(definition) ? [definition] : [];
}

async function driveSeries(
  children: readonly Step[]
): Promise<Record<string, unknown>> {
  const results: Record<string, unknown> = {};
  for (const child of children) {
    results[child.name] = await child.run();
  }
  return results;
}

async function driveParallel(
  children: readonly Step[],
  frame: Frame
): Promise<Record<string, unknown>> {
  const pending = children.map((child) => child.run());
  for (const run of pending) {
    run.catch(() => undefined);
  }
  frame.detached = pending;
  try {
    const values = await Promise.all(pending);
    frame.detached = [];
    return Object.fromEntries(
      children.map((child, index) => [child.name, values[index]])
    );
  } catch (error) {
    if (isSuspendSignal(error)) {
      throw error;
    }
    frame.controller.abort(error);
    await Promise.allSettled(pending);
    frame.detached = [];
    throw error;
  }
}

async function resolveStepEnvironment(
  step: StepRecord<Input, unknown>,
  key: string,
  input: Input,
  frame: Frame,
  scope: RunScope,
  bindings: Bindings,
  workflowScope?: WorkflowScope,
  inheritedEnv?: RunEnvironment
): Promise<RunEnvironment | undefined> {
  const baseEnv =
    inheritedEnv ?? workflowScope?.environment ?? scope.environment;
  const isRootStep = workflowScope === undefined && frame.path.length === 1;
  const { config } = step;
  const hasOverride =
    !isRootStep &&
    config !== undefined &&
    (config.workspace !== undefined ||
      config.worktree !== undefined ||
      config.sandbox !== undefined ||
      config.profile !== undefined);
  if (!(hasOverride && bindings.environment !== undefined)) {
    return baseEnv;
  }
  const env = bindings.environment({
    config,
    input,
    kind: "step",
    name: step.name ?? key,
    ...(baseEnv === undefined ? {} : { parent: baseEnv }),
    path: frame.path,
    scope,
  });
  await env.prepare();
  scope.registerEnvironment(env);
  return env;
}

async function driveChildren(
  node: LockedNode,
  ctx: StepContext,
  frame: Frame,
  stageSlot?: { value?: unknown }
): Promise<Record<string, unknown>> {
  const declared = ctx.children.slice(0, node.children.length);
  if (node.mode === "staged-parallel") {
    const [first, ...rest] = declared;
    const firstResult = first ? await first.run() : undefined;
    if (stageSlot !== undefined) {
      stageSlot.value = firstResult;
    }
    const parallelResults = await driveParallel(rest, frame);
    return first
      ? { [first.name]: firstResult, ...parallelResults }
      : parallelResults;
  }
  return node.mode === "parallel"
    ? await driveParallel(declared, frame)
    : await driveSeries(declared);
}

async function runBody(
  node: LockedNode,
  body: Body,
  key: string,
  ctx: StepContext,
  scope: RunScope,
  bindings: Bindings,
  nesting: Nesting,
  workflowScope?: WorkflowScope,
  inheritedEnv?: RunEnvironment,
  stageInput?: () => unknown,
  stageSlot?: { value?: unknown }
): Promise<unknown> {
  const frame = scope.frame(ctx.path);
  await scope.enter(frame);
  scope.offerResumePrompt(frame);
  const results = await driveChildren(node, ctx, frame, stageSlot);
  const merged: Input = node.mapInput
    ? await node.mapInput(results, node.literal, stageInput?.())
    : { ...results, ...node.literal };
  const { definition } = node;
  const where = describe(definition, key);
  const input = (
    definition.input && !node.parsed
      ? await validate(definition.input, merged, `${where} input`)
      : merged
  ) as Input;
  if (body.kind === "workflow") {
    const outcome = await settle(frame, ctx, scope, () =>
      current.exit(() =>
        runNested(
          body.workflow,
          key,
          input,
          ctx,
          scope,
          bindings,
          nesting,
          node.children.length,
          workflowScope,
          inheritedEnv
        )
      )
    );
    if ("suspended" in outcome) {
      return outcome.suspended;
    }
    if (!isBail(outcome.output)) {
      workflowScope?.recordOutput(body.workflow, frame.path, outcome.output);
    }
    return outcome.output;
  }
  const { step } = body;
  const activeEnv = await resolveStepEnvironment(
    step,
    key,
    input,
    frame,
    scope,
    bindings,
    workflowScope,
    inheritedEnv
  );
  const fallbackCwd = workingDirectory(scope.cwd);
  const store = {
    bindings,
    get cwd() {
      return activeEnv?.cwd ?? fallbackCwd;
    },
    ...(activeEnv === undefined ? {} : { environment: activeEnv }),
    frame,
    run: (called: AnyDefinition, raw: unknown) => {
      const childEnv = current.getStore()?.environment ?? activeEnv;
      const pending = runChild(
        called,
        raw,
        ctx,
        scope,
        frame,
        bindings,
        workflowScope,
        childEnv
      );
      frame.detached = [...frame.detached, pending];
      pending.catch(() => undefined);
      return pending;
    },
    scope,
    stepContext: ctx,
    write: (value: unknown) => ctx.write(value),
  };
  const timer = startTimeout(step, where, frame);
  const invokeStep = () =>
    withinDurableContext(["step", ...scope.durablePath(frame.path)], () =>
      step.fn(input)
    );
  let outcome: Attempt;
  try {
    outcome = await settle(frame, ctx, scope, () =>
      current.run(store, () =>
        setupCounters.exit(() =>
          Promise.resolve(
            workflowScope === undefined
              ? invokeStep()
              : ambient.currentWorkflow.run(workflowScope, invokeStep)
          )
        )
      )
    );
  } finally {
    clearTimeout(timer);
  }
  if ("suspended" in outcome) {
    return outcome.suspended;
  }
  const { output } = outcome;
  const result =
    step.output && !isBail(output)
      ? await validate(step.output, output, `${where} output`)
      : output;
  const problem = notJson(result);
  if (problem) {
    throw new Error(
      `${where} returned a value that is not JSON: ${problem}; return plain data (an ISO string for a date)`
    );
  }
  if (!isBail(result)) {
    workflowScope?.recordOutput(step, frame.path, result);
  }
  return result;
}

type Attempt = { readonly output: unknown } | { readonly suspended: unknown };

async function settle(
  frame: Frame,
  ctx: StepContext,
  scope: RunScope,
  work: () => Promise<unknown>
): Promise<Attempt> {
  let running: Promise<unknown> | undefined;
  try {
    running = work();
    return { output: await raceAbort(frame, running) };
  } catch (error) {
    await running?.catch(() => undefined);
    const { paused } = frame;
    if (!paused) {
      if (!isSuspendSignal(error)) {
        frame.failed = true;
        frame.controller.abort(error);
        await Promise.allSettled(frame.detached);
        frame.detached = [];
      }
      throw error;
    }
    frame.paused = undefined;
    return {
      suspended: await ctx.suspend({
        kind: PAUSE_KIND,
        name: scope.pauseName(frame),
        reason: paused.reason,
        request: {},
      }),
    };
  }
}

function nameOfNested(definition: WorkflowRecord<Input>, key: string): string {
  return definition.name ?? key;
}

async function runNested(
  definition: WorkflowRecord<Input>,
  key: string,
  input: Input,
  ctx: StepContext,
  scope: RunScope,
  bindings: Bindings,
  nesting: Nesting,
  declaredChildren: number,
  parentWorkflow?: WorkflowScope,
  inheritedEnv?: RunEnvironment
): Promise<unknown> {
  if (nesting.includes(definition)) {
    const chain = [...nesting, definition]
      .map((each) => `"${nameOfNested(each, key)}"`)
      .join(" → ");
    throw new Error(
      `${describe(definition, key)}: a workflow cannot be locked inside itself (${chain}); to recurse, call it with .run() from a step`
    );
  }
  const existing = ctx.children
    .slice(declaredChildren)
    .find((candidate) => candidate.name === NESTED);
  if (existing) {
    return await existing.run();
  }
  const { tree, workflowScope } = await setupTree(
    definition,
    nameOfNested(definition, key),
    input,
    scope,
    bindings,
    ctx.path,
    parentWorkflow,
    inheritedEnv,
    [...ctx.path, NESTED],
    ctx.path
  );
  return await ctx
    .fork(
      materialize(
        tree,
        NESTED,
        scope,
        bindings,
        ctx.path,
        [...nesting, definition],
        workflowScope
      )
    )
    .run();
}

async function runChild(
  definition: AnyDefinition,
  raw: unknown,
  parent: StepContext,
  scope: RunScope,
  frame: Frame,
  bindings: Bindings,
  workflowScope?: WorkflowScope,
  inheritedEnv?: RunEnvironment
): Promise<unknown> {
  frame.signal.throwIfAborted();
  const { key, occurrence } = scope.claim(frame, "step.run");
  const attempt = (await parent.steps)[parent.path.join(".")]?.attempt ?? 0;
  frame.signal.throwIfAborted();
  const name = `$run-${occurrence}-${attempt}`;
  const existing = parent.children.find((candidate) => candidate.name === name);
  if (existing) {
    return existing.run();
  }
  const input =
    scope.ledger.get<{ readonly input: Input }>(key)?.input ??
    (await childInput(definition, raw, describe(definition, name)));
  if (notJson(input) === undefined) {
    scope.ledger.set(key, { input });
  }
  const path = [...parent.path, name];
  scope.identifyDurable(path, [
    ...scope.durablePath(parent.path),
    `$run-${occurrence}`,
  ]);
  const root = await rootNode(
    definition,
    name,
    input,
    scope,
    bindings,
    path,
    workflowScope,
    inheritedEnv
  );
  frame.signal.throwIfAborted();
  const child = parent.fork(
    materialize(
      root.node,
      name,
      scope,
      bindings,
      parent.path,
      nestingOf(definition),
      root.workflowScope ?? workflowScope,
      root.workflowScope === undefined ? inheritedEnv : undefined
    )
  );
  const output = await child.run();
  if (isWorkflow(definition) && !isBail(output)) {
    workflowScope?.recordOutput(definition, path, output);
  }
  return output;
}

async function childInput(
  definition: AnyDefinition,
  raw: unknown,
  where: string
): Promise<Input> {
  return (
    definition.input
      ? await validate(definition.input, raw ?? {}, `${where} input`)
      : (raw ?? {})
  ) as Input;
}

function startTimeout(
  definition: StepRecord,
  where: string,
  frame: Frame
): ReturnType<typeof setTimeout> | undefined {
  const timeout = definition.config?.timeout;
  if (timeout === undefined) {
    return;
  }
  const { controller } = frame;
  return setTimeout(() => {
    controller.abort(new Error(`${where} timed out after ${String(timeout)}`));
  }, timeoutMs(timeout));
}

function materialize(
  fresh: LockedNode,
  key: string,
  scope: RunScope,
  bindings: Bindings,
  parent: readonly string[] = [],
  nesting: Nesting = [],
  workflowScope?: WorkflowScope,
  inheritedEnv?: RunEnvironment,
  stageInput?: () => unknown
): StepSpec<unknown, unknown> {
  const path = [...parent, key];
  const node: LockedNode = {
    ...fresh,
    literal: scope.literal(path, fresh.literal),
  };
  const body = bodyOf(node.definition, key);
  if (
    body.kind === "workflow" &&
    node.children.some(([childKey]) => childKey === NESTED)
  ) {
    throw new Error(
      `${describe(node.definition, key)}: child "${NESTED}" is reserved for nested workflows`
    );
  }
  const stageSlot: { value?: unknown } | undefined =
    node.mode === "staged-parallel" ? {} : undefined;
  const children = node.children.map(([childKey, child], index) =>
    materialize(
      child,
      childKey,
      scope,
      bindings,
      path,
      nesting,
      workflowScope,
      inheritedEnv,
      stageSlot !== undefined && index > 0 ? () => stageSlot.value : stageInput
    )
  );
  const retry =
    body.kind === "step"
      ? asRunPolicy(scope.id, bindings, body.step.config?.retry)
      : undefined;
  return {
    children,
    ...(retry === undefined ? {} : { config: { retry } }),
    execute: (_input, ctx) =>
      asRunWork(scope.id, bindings, () => {
        const executeBody = () =>
          runBody(
            node,
            body,
            key,
            ctx as StepContext,
            scope,
            bindings,
            nesting,
            workflowScope,
            inheritedEnv,
            stageInput,
            stageSlot
          );
        return workflowScope === undefined
          ? executeBody()
          : ambient.currentWorkflow.run(workflowScope, executeBody);
      }),
    input: node.literal,
    name: key,
  };
}

function asRunPolicy(
  runId: string,
  bindings: Bindings,
  retry: RetryPolicy | undefined
): RetryPolicy | undefined {
  const decide = retry?.shouldRetry;
  if (retry === undefined || decide === undefined) {
    return retry;
  }
  return {
    ...retry,
    shouldRetry: (error, attempt) =>
      asRunWork(runId, bindings, () => decide(error, attempt)),
  };
}

function asRunWork<T>(runId: string, bindings: Bindings, work: () => T): T {
  return withinContext(bindings.context, () => asRun(runId, work));
}

export type DefinitionFactory = (
  input: unknown,
  execution?: RunExecution
) => Promise<Step<unknown, unknown>>;

export function factoryFor(
  definition: AnyDefinition,
  bindings: () => Bindings,
  scopes: RunScopes,
  name: string = nameOf(definition),
  options?: { readonly anonymous?: boolean }
): DefinitionFactory {
  return (rawInput, execution) => {
    const bound = bindings();
    const runId = execution?.runId ?? crypto.randomUUID();
    return asRunWork(runId, bound, () =>
      openRun(
        definition,
        name,
        scopes,
        bound,
        rawInput,
        {
          ...execution,
          runId,
        },
        options?.anonymous === true
      )
    );
  };
}

async function openRun(
  definition: AnyDefinition,
  name: string,
  scopes: RunScopes,
  bound: Bindings,
  rawInput: unknown,
  { resolutions, runId }: RunExecution,
  anonymous = false
): Promise<Step<unknown, unknown>> {
  const input = (
    definition.input
      ? await validate(definition.input, rawInput ?? {}, `"${name}" input`)
      : (rawInput ?? {})
  ) as Input;
  return await scopes.open(
    runId,
    bound.context?.cwd ?? bound.root,
    bound.host,
    async (scope) => {
      const explicitSource = Reflect.get(definition, DEFINITION_SOURCE);
      const source =
        typeof explicitSource === "string"
          ? explicitSource
          : (definition.kind === "step"
              ? definition.fn
              : definition.setup
            ).toString();
      scope.durableOwner =
        definition.name ??
        (anonymous ? `${definition.kind}:${sha256HexSync(source)}` : name);
      if (!isWorkflow(definition) && bound.environment !== undefined) {
        const environment = bound.environment({
          ...(definition.config === undefined
            ? {}
            : { config: definition.config }),
          input,
          kind: "step",
          name: definition.name ?? name,
          path: [name],
          scope,
        });
        await environment.prepare();
        scope.environment = environment;
        scope.registerEnvironment(environment);
      }
      const root = await rootNode(definition, name, input, scope, bound);
      return Step.create(
        materialize(
          root.node,
          name,
          scope,
          bound,
          [],
          nestingOf(definition),
          root.workflowScope
        )
      );
    },
    resolutions
  );
}

function nameOf(definition: AnyDefinition): string {
  if (definition.name === undefined) {
    throw new Error("a nameless definition needs a key to run as a root");
  }
  return definition.name;
}

async function rootNode(
  definition: AnyDefinition,
  name: string,
  input: Input,
  scope: RunScope,
  bindings: Bindings,
  path: readonly string[] = [name],
  parentWorkflow?: WorkflowScope,
  inheritedEnv?: RunEnvironment
): Promise<{
  readonly node: LockedNode;
  readonly workflowScope?: WorkflowScope;
}> {
  if (!isWorkflow(definition)) {
    return { node: rootLock(definition, input) };
  }
  const { tree, workflowScope } = await setupTree(
    definition,
    name,
    input,
    scope,
    bindings,
    path,
    parentWorkflow,
    inheritedEnv
  );
  return { node: tree, workflowScope };
}

async function setupTree(
  definition: WorkflowRecord<Input>,
  name: string,
  input: Input,
  scope: RunScope,
  bindings: Bindings,
  path: readonly string[],
  parentWorkflow?: WorkflowScope,
  inheritedEnv?: RunEnvironment,
  envPath: readonly string[] = path,
  legacyEnvPath?: readonly string[]
): Promise<{
  readonly tree: LockedNode;
  readonly workflowScope: WorkflowScope;
}> {
  const parentEnv =
    inheritedEnv ?? parentWorkflow?.environment ?? scope.environment;
  const environment = bindings.environment?.({
    ...(definition.config === undefined ? {} : { config: definition.config }),
    input,
    kind: "workflow",
    ...(legacyEnvPath === undefined ? {} : { legacyPath: legacyEnvPath }),
    name: definition.name ?? name,
    ...(parentEnv === undefined ? {} : { parent: parentEnv }),
    path: envPath,
    scope,
  });
  if (environment !== undefined) {
    await environment.prepare();
  }
  const workflowScope = createWorkflowScope({
    ...(environment === undefined ? {} : { environment }),
    id: scope.id,
    input,
    ledger: scope.ledger,
    log:
      bindings.setupLog?.({
        id: scope.id,
        workflow: definition.name ?? name,
      }) ?? bindings.log,
    name: definition.name ?? name,
    ...(parentWorkflow === undefined ? {} : { parent: parentWorkflow }),
    parentSessions: scope.sessions,
    path,
  });
  let tree: unknown;
  try {
    tree = await current.exit(() =>
      setupCounters.run(new Map(), () =>
        ambient.currentWorkflow.run(workflowScope, () =>
          withinDurableContext(["workflow", ...scope.durablePath(path)], () =>
            definition.setup(input)
          )
        )
      )
    );
    if (!isLockedNode(tree)) {
      throw new Error(`"${name}": setup must return a locked node`);
    }
  } catch (error) {
    await environment?.dispose("failed");
    throw error;
  }
  if (environment !== undefined) {
    scope.registerEnvironment(environment);
    scope.environment ??= environment;
  }
  return { tree, workflowScope };
}
