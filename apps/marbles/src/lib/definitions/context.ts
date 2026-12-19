import type { StepContext } from "@foundry/workflows/step";
import { z } from "zod";
import { ambient } from "~/lib/async-context";
import type { CommandResult, Exec, ExecOptions } from "~/lib/commands";
import type { Bindings, ManagerArgs } from "~/lib/definitions/bindings";
import type {
  Approval,
  ApprovalRequest,
  ArtifactRef,
  ArtifactVersion,
  FeedArtifactInput,
  FeedPostInput,
  OpenWorktreeOptions,
  Question,
  RunArtifact,
  RunArtifactLink,
  SandboxHandle,
  SessionRef,
  WorkspaceWorktree,
  WorktreeConnectTarget,
} from "~/lib/definitions/types";
import { withinDurableContext } from "~/lib/durable";
import { executionArgs, executionContext } from "~/lib/durable/execution";
import type { WorktreeEvent } from "~/lib/events/source";
import {
  artifactMediaRef,
  FEED_INPUT_KIND,
  FEED_POST_EVENT,
  feedPayload,
  parseArtifactMediaRef,
} from "~/lib/feed/entry";
import {
  createRunArtifact,
  isAmbientArtifactResource,
  isRunArtifact,
} from "~/lib/runs/artifact";
import { callingRun } from "~/lib/runs/calling";
import type { RunEnvironment } from "~/lib/runs/environment";
import type { Current, Frame, RunScope } from "~/lib/runs/scope";
import {
  emptyRunStats,
  type RunStats,
  type SessionCollection,
  type SessionTracker,
} from "~/lib/runs/session-tracker";
import type { Log, LogLevel } from "~/lib/shared/log";

const ASK_NAME = "marbles.ask";
const APPROVE = "approve";
const REJECT = "reject";

const questionSchema = z.object({
  body: z.string().default(""),
  choices: z
    .array(z.string().trim().min(1, "choices cannot be empty"))
    .max(9, "at most 9 choices")
    .default([]),
  key: z.string().trim().min(1).optional(),
  mode: z.enum(["question", "approval"]),
  title: z.string().trim().min(1, "questions need a title"),
});

interface ActiveStepExecution {
  readonly bindings: Bindings;
  readonly ctx: StepContext;
  readonly cwd: string;
  readonly frame: Frame;
  readonly managerArgs: ManagerArgs;
  readonly scope: RunScope;
  readonly write: (value: unknown) => void;
}

function activeExecution(): ActiveStepExecution | undefined {
  const store: Current | undefined = ambient.currentRun.get();
  if (store?.stepContext === undefined) {
    return undefined;
  }
  const fallback = {
    ctx: store.stepContext,
    frame: store.frame,
    scope: store.scope,
  };
  const active = executionContext(fallback);
  const write = (value: unknown) => active.ctx.write(value);
  const managerArgs = executionArgs({
    frame: active.frame,
    scope: active.scope,
    write,
  });
  return {
    bindings: store.bindings,
    ctx: active.ctx,
    cwd: store.cwd,
    frame: active.frame,
    managerArgs,
    scope: active.scope,
    write,
  };
}

function requireExecution(word: string): ActiveStepExecution {
  const active = activeExecution();
  if (active === undefined) {
    throw new Error(
      `${word} requires an active run; call it inside a step, schedule, monitor, or durable() block`
    );
  }
  return active;
}

export function isInActiveRun(): boolean {
  return activeExecution() !== undefined;
}

export function activeRunId(): string | null {
  return (
    activeExecution()?.scope.id ??
    ambient.currentWorkflow.get()?.id ??
    callingRun() ??
    null
  );
}

export function activeRunPath(): readonly string[] | null {
  return activeExecution()?.ctx.path ?? null;
}

export function activeRunSignal(): AbortSignal | null {
  return activeExecution()?.frame.signal ?? null;
}

export function activeRunSession(): SessionRef | null {
  return activeExecution()?.scope.session ?? null;
}

export function activeRunArtifact(): RunArtifact | null {
  const active = activeExecution();
  if (active === undefined) {
    return null;
  }
  const workflowName = ambient.currentWorkflow.get()?.name;
  return createRunArtifact({
    artifacts: () => active.bindings.artifacts(active.managerArgs),
    ledger: active.scope.ledger,
    runId: active.scope.id,
    serialize: (work) => active.scope.serializeArtifactWrite(work),
    ...(workflowName === undefined ? {} : { workflowName }),
    workspaceId: active.bindings.context?.workspaceId ?? "",
  });
}

export function requireRunArtifact(word: string): RunArtifact {
  requireExecution(word);
  const current = activeRunArtifact();
  if (current === null) {
    throw new Error(
      `${word} requires an active run; call it inside a step, schedule, monitor, or durable() block`
    );
  }
  return current;
}

export function activeRunSessionTracker(): SessionTracker | undefined {
  return activeExecution()?.scope.sessions;
}

export function sessionCollectionOf(
  tracker: () => SessionTracker | undefined
): SessionCollection {
  return Object.freeze<SessionCollection>({
    active: () => tracker()?.active() ?? [],
    byAgent: (target) => tracker()?.byAgent(target) ?? [],
    get: (sessionId) => tracker()?.get(sessionId),
    list: () => tracker()?.list() ?? [],
  });
}

export function activeRunStats(): RunStats {
  return activeRunSessionTracker()?.stats() ?? emptyRunStats();
}

export function activeRunEnvironment(): RunEnvironment | undefined {
  const store = ambient.currentRun.get();
  return (
    store?.environment ??
    ambient.currentWorkflow.get()?.environment ??
    store?.scope.environment
  );
}

export function activeRunSandbox(): Promise<SandboxHandle | null> {
  return activeRunEnvironment()?.sandbox() ?? Promise.resolve(null);
}

const borrowedWorktrees = new WeakMap<WorkspaceWorktree, WorkspaceWorktree>();

export function borrowedWorktree(target: WorkspaceWorktree): WorkspaceWorktree {
  const existing = borrowedWorktrees.get(target);
  if (existing !== undefined) {
    return existing;
  }
  const wrapped = new Proxy(target, {
    get(inner, property) {
      if (property === Symbol.asyncDispose) {
        return () => Promise.resolve();
      }
      if (property === "remove") {
        return () =>
          Promise.reject(
            new Error(
              `cannot remove borrowed worktree at ${inner.root}; only worktrees created by worktree.create() can be removed directly`
            )
          );
      }
      const value: unknown = Reflect.get(inner, property, inner);
      return typeof value === "function" ? value.bind(inner) : value;
    },
  });
  borrowedWorktrees.set(target, wrapped);
  return wrapped;
}

export function activeRunWorktree(): WorkspaceWorktree | null {
  const worktree = activeRunEnvironment()?.worktree ?? null;
  return worktree === null ? null : borrowedWorktree(worktree);
}

export function activeWorktreeEventEmitter():
  | ((event: WorktreeEvent) => Promise<void>)
  | undefined {
  return ambient.currentRun.get()?.bindings.emitWorktreeEvent;
}

export async function emitActiveWorktreeEvent(
  event: WorktreeEvent
): Promise<boolean> {
  const emit = activeWorktreeEventEmitter();
  if (emit === undefined) {
    return false;
  }
  await emit(event);
  return true;
}

export async function connectActiveRunWorktree(
  target: WorktreeConnectTarget,
  options?: OpenWorktreeOptions
): Promise<WorkspaceWorktree> {
  requireExecution("worktree.connect()");
  const env = activeRunEnvironment();
  if (env === undefined) {
    throw new Error(
      "worktree.connect() requires an active run environment; call it inside a step or workflow"
    );
  }
  const connected = await env.connectWorktree(target, options);
  return borrowedWorktree(connected);
}

function isSuspendError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === "SuspendSignal" &&
    "suspension" in error &&
    "key" in error
  );
}

interface WorktreeEnvironmentRequest {
  readonly adopt?: WorkspaceWorktree;
  readonly segment: string;
  readonly word: string;
  readonly worktree?: {
    readonly connect: WorktreeConnectTarget;
    readonly sameRepository?: boolean;
  };
}

async function withinWorktreeEnvironment<T>(
  store: Current,
  createEnvironment: NonNullable<Bindings["environment"]>,
  request: WorktreeEnvironmentRequest,
  body: (worktree: WorkspaceWorktree) => Promise<T> | T
): Promise<T> {
  const { adopt, segment, word, worktree } = request;
  const parentEnv =
    store.environment ??
    ambient.currentWorkflow.get()?.environment ??
    store.scope.environment;
  const parentSandbox = parentEnv?.sandboxSpec ?? null;
  const childEnv = createEnvironment({
    ...(adopt === undefined ? {} : { adopt }),
    config: {
      ...(parentEnv === undefined ? {} : { sandbox: parentSandbox ?? false }),
      ...(worktree === undefined ? {} : { worktree }),
    },
    kind: "connect",
    name: word,
    ...(parentEnv === undefined ? {} : { parent: parentEnv }),
    path: [...store.frame.path, segment],
    scope: store.scope,
  });
  await childEnv.prepare();
  const bound = childEnv.worktree;
  if (bound === null) {
    await childEnv.dispose("failed").catch(() => undefined);
    const target = worktree?.connect;
    const label = typeof target === "object" ? target.root : target;
    throw new Error(`${word}() failed to connect to "${label}"`);
  }
  store.scope.registerEnvironment(childEnv);
  const childStore: Current = {
    ...store,
    get cwd() {
      return childEnv.cwd;
    },
    environment: childEnv,
  };
  let outcome: "complete" | "failed" | "suspended" = "complete";
  try {
    store.frame.signal.throwIfAborted();
    const result = await ambient.currentRun.run(childStore, () =>
      Promise.resolve(body(bound))
    );
    if (store.frame.paused !== undefined) {
      outcome = "suspended";
    }
    return result;
  } catch (error) {
    outcome =
      store.frame.paused !== undefined || isSuspendError(error)
        ? "suspended"
        : "failed";
    throw error;
  } finally {
    if (outcome === "complete") {
      await childEnv.dispose("complete");
    } else {
      await childEnv.dispose(outcome).catch(() => undefined);
    }
  }
}

export async function withConnectedWorktree<T>(
  target: WorktreeConnectTarget,
  options: OpenWorktreeOptions | undefined,
  body: (worktree: WorkspaceWorktree) => Promise<T> | T
): Promise<T> {
  requireExecution("worktree.connect()");
  const store = ambient.currentRun.get();
  if (store === undefined) {
    throw new Error(
      "worktree.connect() requires an active run; call it inside a step, schedule, monitor, or durable() block"
    );
  }
  const createEnvironment = store.bindings.environment;
  if (createEnvironment === undefined) {
    throw new Error(
      "worktree.connect() requires a configured run environment on the engine"
    );
  }
  const { occurrence } = store.scope.claim(store.frame, "worktree.connect");
  return await withinWorktreeEnvironment(
    store,
    createEnvironment,
    {
      segment: `$connect-${occurrence}`,
      word: "worktree.connect",
      worktree: {
        connect: target,
        ...(options?.sameRepository === undefined
          ? {}
          : { sameRepository: options.sameRepository }),
      },
    },
    (connected) =>
      withinDurableContext(
        [
          "worktree.connect",
          ...store.scope.durablePath(store.frame.path),
          String(occurrence),
        ],
        () => Promise.resolve(body(borrowedWorktree(connected)))
      )
  );
}

export async function withCreatedWorktree<T>(
  created: WorkspaceWorktree,
  body: (worktree: WorkspaceWorktree) => Promise<T> | T
): Promise<T> {
  const store = ambient.currentRun.get();
  const createEnvironment = store?.bindings.environment;
  if (store === undefined || createEnvironment === undefined) {
    return await body(created);
  }
  const { occurrence } = store.scope.claim(store.frame, "worktree.create");
  return await withinWorktreeEnvironment(
    store,
    createEnvironment,
    {
      adopt: created,
      segment: `$create-${occurrence}`,
      word: "worktree.create",
    },
    () => body(created)
  );
}

export function activeRunSandboxConfigured(): boolean {
  return activeRunEnvironment()?.sandboxConfigured ?? false;
}

export function activeRunCwd(): string | null {
  return activeExecution()?.cwd ?? activeRunEnvironment()?.cwd ?? null;
}

export function abortActiveRun(reason?: unknown): void {
  activeExecution()?.scope.abort(reason);
}

export function writeRunStream(value: unknown): void {
  activeExecution()?.ctx.write(value);
}

export async function pipeRunStream<T>(
  source: ReadableStream<T> | AsyncIterable<T>
): Promise<void> {
  const active = activeExecution();
  if (active === undefined) {
    return;
  }
  await active.ctx.pipe(source);
}

export function writeRunLog(
  level: LogLevel,
  message: string,
  fallback?: Log
): void {
  const active = activeExecution();
  if (active !== undefined) {
    active.ctx.step.log(level, message);
    active.bindings.log[level](message);
    return;
  }
  const workflowLog = ambient.currentWorkflow.get()?.log;
  if (workflowLog !== undefined) {
    workflowLog[level](message);
    return;
  }
  fallback?.[level](message);
}

async function runCapturedExec(
  active: ActiveStepExecution,
  argv: readonly string[],
  options?: ExecOptions,
  caller = "run.exec()"
): Promise<CommandResult> {
  const exec = active.bindings.exec?.(active.managerArgs);
  if (exec === undefined) {
    throw new Error(
      `${caller} is not available: no commandRunner was configured on the engine`
    );
  }
  if (options?.sandbox === undefined) {
    const env = activeRunEnvironment();
    if (env?.sandboxConfigured) {
      const box = await env.sandbox();
      if (box !== null) {
        return await exec(argv, { ...options, sandbox: box });
      }
    }
  }
  return await exec(argv, options);
}

export function captureRunExec(): Exec {
  const active = activeExecution();
  if (active === undefined) {
    return execInRun;
  }
  return (argv, options) => runCapturedExec(active, argv, options);
}

export async function execInRun(
  argv: readonly string[],
  options?: ExecOptions,
  caller = "run.exec()"
): Promise<CommandResult> {
  const active = requireExecution(caller);
  return await runCapturedExec(active, argv, options, caller);
}

interface Answered {
  readonly choice: string;
  readonly note?: string;
}

function answered(resolution: unknown, mode: string): Answered {
  if (typeof resolution === "string") {
    return { choice: resolution };
  }
  if (
    typeof resolution === "object" &&
    resolution !== null &&
    "choice" in resolution &&
    typeof resolution.choice === "string"
  ) {
    const note =
      "note" in resolution && typeof resolution.note === "string"
        ? resolution.note
        : undefined;
    return note
      ? { choice: resolution.choice, note }
      : { choice: resolution.choice };
  }
  throw new Error(`ask.${mode}: the answer was not text`);
}

async function suspendFor(
  raw: z.input<typeof questionSchema>,
  correlationId?: string
): Promise<Answered> {
  const { ctx, frame, scope } = requireExecution(`run.ask.${raw.mode}()`);
  const parsed = questionSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `ask.${raw.mode}: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`
    );
  }
  const { occurrence } = scope.claim(frame, "ask");
  const request = {
    ...parsed.data,
    key: parsed.data.key ?? `ask:${occurrence}`,
  };
  const resolution = await ctx.suspend<unknown>({
    ...(raw.mode === "approval" ? { bindRequest: true } : {}),
    ...(correlationId === undefined ? {} : { correlationId }),
    kind: FEED_INPUT_KIND,
    name: parsed.data.key
      ? `${ASK_NAME}:${parsed.data.key}`
      : `${ASK_NAME}#${occurrence}`,
    reason: request.title,
    request,
  });
  const answer = answered(resolution, raw.mode);
  if (request.choices.length > 0 && !request.choices.includes(answer.choice)) {
    throw new Error(
      `ask.${raw.mode}: "${answer.choice}" is not one of the choices`
    );
  }
  return answer;
}

export async function askApproval(request: ApprovalRequest): Promise<Approval> {
  const answer = await suspendFor(
    {
      ...request,
      choices: [APPROVE, REJECT],
      ...(request.key === undefined && request.grantId !== undefined
        ? { key: request.grantId }
        : {}),
      mode: "approval",
    },
    request.grantId
  );
  return {
    approved: answer.choice === APPROVE,
    ...(request.grantId === undefined ? {} : { grantId: request.grantId }),
    ...(answer.note === undefined ? {} : { note: answer.note }),
  };
}

export async function askQuestion(question: Question): Promise<string> {
  const answer = await suspendFor({
    ...(question.body === undefined ? {} : { body: question.body }),
    ...(question.choices === undefined
      ? {}
      : { choices: [...question.choices] }),
    ...(question.key === undefined ? {} : { key: question.key }),
    mode: "question",
    title: question.title,
  });
  return answer.choice;
}

function isRunArtifactLink(value: unknown): value is RunArtifactLink {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  return (
    typeof Reflect.get(value, "artifactId") === "string" &&
    typeof Reflect.get(value, "contentId") === "string"
  );
}

function isArtifactVersion(value: unknown): value is ArtifactVersion {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  return (
    typeof Reflect.get(value, "artifactId") === "string" &&
    typeof Reflect.get(value, "id") === "string" &&
    typeof Reflect.get(value, "revision") === "number"
  );
}

function collectMediaPaths(entry: FeedPostInput): readonly string[] {
  const videoPaths: readonly string[] =
    typeof entry.video === "string" ? [entry.video] : (entry.video ?? []);
  return [...(entry.images ?? []), ...videoPaths, ...(entry.media ?? [])];
}

async function verifyExplicitLink(
  link: RunArtifactLink,
  active: ActiveStepExecution
): Promise<RunArtifactLink> {
  const content = await active.bindings
    .artifacts(active.managerArgs)
    .getContent(link.contentId);
  if (content === null || content.artifactId !== link.artifactId) {
    throw new Error(
      `feed.post(): artifact content "${link.contentId}" does not belong to artifact "${link.artifactId}"`
    );
  }
  return link;
}

async function resolveFeedArtifact(
  input: FeedArtifactInput,
  active: ActiveStepExecution
): Promise<RunArtifactLink | undefined> {
  if (isAmbientArtifactResource(input)) {
    return await activeRunArtifact()?.resolve();
  }
  if (isRunArtifact(input)) {
    return await input.resolve();
  }
  if (isRunArtifactLink(input)) {
    return await verifyExplicitLink(
      { artifactId: input.artifactId, contentId: input.contentId },
      active
    );
  }
  if (isArtifactVersion(input)) {
    return await verifyExplicitLink(
      { artifactId: input.artifactId, contentId: input.id },
      active
    );
  }
  const ref = input as ArtifactRef;
  const latest = await active.bindings
    .artifacts(active.managerArgs)
    .latest(ref);
  if (latest === undefined) {
    const label = typeof ref === "string" ? ref : ref.name;
    throw new Error(
      `feed.post(): artifact "${label}" has no written version yet`
    );
  }
  return {
    artifactId: latest.version.artifactId,
    contentId: latest.version.id,
  };
}

interface RecordedFeedPost {
  readonly artifact: RunArtifactLink | null;
}

function recordedFeedPost(
  active: ActiveStepExecution,
  claimKey: string
): RecordedFeedPost | undefined {
  const saved = active.scope.ledger.get<unknown>(claimKey);
  if (typeof saved !== "object" || saved === null || !("artifact" in saved)) {
    return undefined;
  }
  const artifact: unknown = Reflect.get(saved, "artifact");
  if (artifact === null) {
    return { artifact: null };
  }
  return isRunArtifactLink(artifact) ? { artifact } : undefined;
}

async function artifactFilePaths(
  artifact: RunArtifactLink | undefined,
  active: ActiveStepExecution
): Promise<ReadonlySet<string>> {
  if (artifact === undefined) {
    return new Set();
  }
  const content = await active.bindings
    .artifacts(active.managerArgs)
    .getContent(artifact.contentId);
  return new Set(
    content === null
      ? []
      : Object.entries(content.tree)
          .filter(([, node]) => node.type === "file")
          .map(([path]) => path)
  );
}

export async function postFeedEntry(entry: FeedPostInput): Promise<void> {
  const active = requireExecution("feed.post()");
  const kind = entry.milestone ? "milestone" : "result";
  const { key: claimKey, occurrence } = active.scope.claim(
    active.frame,
    "report"
  );
  const replayed = recordedFeedPost(active, claimKey);
  let resolvedArtifact: RunArtifactLink | undefined;
  if (replayed !== undefined) {
    resolvedArtifact = replayed.artifact ?? undefined;
  } else if (entry.artifact !== undefined) {
    resolvedArtifact = await resolveFeedArtifact(entry.artifact, active);
  }
  const media = collectMediaPaths(entry);
  const { resolveFeedMedia } = active.bindings;
  const inArtifact =
    media.length > 0 && resolvedArtifact !== undefined
      ? await artifactFilePaths(resolvedArtifact, active)
      : new Set<string>();
  const resolveMedia = (path: string): string => {
    if (parseArtifactMediaRef(path) !== undefined) {
      return path;
    }
    if (inArtifact.has(path)) {
      return artifactMediaRef(path);
    }
    return resolveFeedMedia === undefined ? path : resolveFeedMedia(path);
  };
  const payload = {
    ...feedPayload(
      {
        ...(entry.caption === undefined ? {} : { body: entry.caption }),
        key: entry.key ?? `${kind}:${occurrence}`,
        kind,
        ...(media.length === 0 ? {} : { media }),
        title: entry.title,
      },
      { resolveMedia }
    ),
    ...(resolvedArtifact === undefined ? {} : { artifact: resolvedArtifact }),
  };
  if (replayed === undefined) {
    active.scope.ledger.set(claimKey, {
      artifact: resolvedArtifact ?? null,
    } satisfies RecordedFeedPost);
  }
  active.ctx.emit(FEED_POST_EVENT, payload);
}
