import type { StepContext } from "@foundry/workflows/step";
import { z } from "zod";
import { ambient } from "~/lib/async-context";
import type { CommandResult, Exec, ExecOptions } from "~/lib/commands";
import type { Bindings, ManagerArgs } from "~/lib/definitions/bindings";
import type {
  Approval,
  ApprovalRequest,
  ArtifactDefinition,
  ArtifactFiles,
  ArtifactVersion,
  Question,
  ReportEntry,
  SandboxHandle,
  SessionRef,
  WorkspaceHandle,
  WorkspaceWorktree,
} from "~/lib/definitions/types";
import { executionArgs, executionContext } from "~/lib/durable/execution";
import {
  FEED_INPUT_KIND,
  FEED_POST_EVENT,
  feedPayload,
} from "~/lib/feed/entry";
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
  readonly live: () => boolean;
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
  const live = () => active.scope.live(active.frame);
  const write = (value: unknown) => {
    if (live()) {
      active.ctx.write(value);
    }
  };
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
    live,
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

function activeRunEnvironment(): RunEnvironment | undefined {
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

export function activeRunWorkspace(): WorkspaceHandle | null {
  return activeRunEnvironment()?.workspace ?? null;
}

export function activeRunWorktree(): WorkspaceWorktree | null {
  return activeRunEnvironment()?.worktree ?? null;
}

export function activeRunCwd(): string | null {
  return activeExecution()?.cwd ?? activeRunEnvironment()?.cwd ?? null;
}

export function abortActiveRun(reason?: unknown): void {
  const active = activeExecution();
  if (active === undefined || active.frame.signal.aborted || !active.live()) {
    return;
  }
  active.scope.abort(reason);
}

export function writeRunStream(value: unknown): void {
  activeExecution()?.write(value);
}

interface Chunks<T> {
  next(): Promise<{ readonly done?: boolean; readonly value?: T }>;
  release(): void;
  stop(): Promise<unknown>;
}

function chunksOf<T>(source: ReadableStream<T> | AsyncIterable<T>): Chunks<T> {
  if (source instanceof ReadableStream) {
    const reader = source.getReader();
    return {
      next: () => reader.read(),
      release: () => reader.releaseLock(),
      stop: () => reader.cancel(),
    };
  }
  const iterator = source[Symbol.asyncIterator]();
  return {
    next: () => iterator.next(),
    release: () => undefined,
    stop: async () => await iterator.return?.(),
  };
}

export async function pipeRunStream<T>(
  source: ReadableStream<T> | AsyncIterable<T>
): Promise<void> {
  const active = activeExecution();
  if (active === undefined) {
    return;
  }
  const { signal } = active.ctx;
  const chunks = chunksOf(source);
  const stop = () => {
    chunks.stop().catch(() => undefined);
  };
  signal.addEventListener("abort", stop);
  try {
    while (!signal.aborted && active.live()) {
      const next = await chunks.next();
      if (next.done) {
        return;
      }
      active.write(next.value);
    }
    stop();
  } finally {
    signal.removeEventListener("abort", stop);
    chunks.release();
  }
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
  options?: ExecOptions
): Promise<CommandResult> {
  const exec = active.bindings.exec?.(active.managerArgs);
  if (exec === undefined) {
    throw new Error(
      "run.exec() is not available: no commandRunner was configured on the engine"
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
  options?: ExecOptions
): Promise<CommandResult> {
  const active = requireExecution("run.exec()");
  return await runCapturedExec(active, argv, options);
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

export function postFeedEntry(
  kind: "milestone" | "result",
  entry: ReportEntry,
  artifact?: { readonly artifactId: string; readonly contentId: string }
): void {
  const active = requireExecution(`feed.${kind}()`);
  const { occurrence } = active.scope.claim(active.frame, "report");
  const { resolveFeedMedia } = active.bindings;
  active.ctx.emit(FEED_POST_EVENT, {
    ...feedPayload(
      {
        ...(entry.body === undefined ? {} : { body: entry.body }),
        key: entry.key ?? `${kind}:${occurrence}`,
        kind,
        ...(entry.media === undefined ? {} : { media: entry.media }),
        title: entry.title,
      },
      resolveFeedMedia === undefined
        ? undefined
        : { resolveMedia: resolveFeedMedia }
    ),
    ...(artifact === undefined ? {} : { artifact }),
  });
}

export async function postFeedArtifact(
  definition: ArtifactDefinition,
  files: ArtifactFiles,
  entry?: Partial<ReportEntry>
): Promise<ArtifactVersion> {
  const active = requireExecution("feed.artifact()");
  const version = await active.bindings
    .artifacts(active.managerArgs)
    .write(definition, files);
  postFeedEntry(
    "result",
    { ...entry, title: entry?.title ?? definition.name },
    { artifactId: version.artifactId, contentId: version.id }
  );
  return version;
}
