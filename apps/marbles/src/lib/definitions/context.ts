import type { StepContext } from "@foundry/workflows/step";
import { z } from "zod";
import type { Bindings } from "~/lib/definitions/bindings";
import type {
  Approval,
  ApprovalRequest,
  ArtifactDefinition,
  ArtifactFiles,
  Ask,
  Context,
  Question,
  Report,
  ReportEntry,
  Run,
  ScopedArtifacts,
} from "~/lib/definitions/types";
import { executionArgs, executionContext } from "~/lib/durable/execution";
import {
  FEED_INPUT_KIND,
  FEED_POST_EVENT,
  feedPayload,
} from "~/lib/feed/entry";
import type { Frame, RunScope } from "~/lib/runs/scope";
import { createLog } from "~/lib/shared/log";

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

interface AskArgs {
  readonly ctx: StepContext;
  readonly frame: Frame;
  readonly scope: RunScope;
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
  args: AskArgs,
  raw: z.input<typeof questionSchema>,
  correlationId?: string
): Promise<Answered> {
  const { ctx, frame, scope } = executionContext(args);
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

function buildAsk(args: AskArgs): Ask {
  return {
    async approval(request: ApprovalRequest): Promise<Approval> {
      const answer = await suspendFor(
        args,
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
    },
    async question(question: Question): Promise<string> {
      const answer = await suspendFor(args, {
        ...(question.body === undefined ? {} : { body: question.body }),
        ...(question.choices === undefined
          ? {}
          : { choices: [...question.choices] }),
        ...(question.key === undefined ? {} : { key: question.key }),
        mode: "question",
        title: question.title,
      });
      return answer.choice;
    },
  };
}

interface ReportArgs extends AskArgs {
  readonly artifacts: () => ScopedArtifacts;
  readonly resolveFeedMedia?: (path: string) => string;
}

function buildReport({
  artifacts,
  ctx,
  frame,
  resolveFeedMedia,
  scope,
}: ReportArgs): Report {
  const post = (
    kind: "milestone" | "result",
    entry: ReportEntry,
    artifact?: { readonly artifactId: string; readonly contentId: string }
  ) => {
    const active = executionContext({ ctx, frame, scope });
    const { occurrence } = active.scope.claim(active.frame, "report");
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
  };
  return {
    async artifact(
      definition: ArtifactDefinition,
      files: ArtifactFiles,
      entry?: Partial<ReportEntry>
    ) {
      const version = await artifacts().write(definition, files);
      post(
        "result",
        { ...entry, title: entry?.title ?? definition.name },
        { artifactId: version.artifactId, contentId: version.id }
      );
      return version;
    },
    milestone: (entry) => post("milestone", entry),
    result: (entry) => post("result", entry),
  };
}

export interface ContextArgs<I> {
  readonly bindings: Bindings;
  readonly ctx: StepContext;
  readonly frame: Frame;
  readonly input: I;
  readonly scope: RunScope;
}

export function buildContext<I>({
  bindings,
  ctx,
  frame,
  input,
  scope,
}: ContextArgs<I>): Context<I> {
  const write = (value: unknown) =>
    executionContext({ ctx, frame, scope }).ctx.write(value);
  const managerArgs = { frame, scope, write };
  const run: Run = {
    abort: (reason) =>
      executionContext({ ctx, frame, scope }).scope.abort(reason),
    get id() {
      return executionContext({ ctx, frame, scope }).scope.id;
    },
    get path() {
      return executionContext({ ctx, frame, scope }).ctx.path;
    },
    get session() {
      return executionContext({ ctx, frame, scope }).scope.session;
    },
    get signal() {
      return executionContext({ ctx, frame, scope }).scope.signal;
    },
    get stream() {
      return executionContext({ ctx, frame, scope }).scope.stream();
    },
  };
  const log = createLog((level, message) => {
    executionContext({ ctx, frame, scope }).ctx.step.log(level, message);
    bindings.log[level](message);
  });
  const askArgs = { ctx, frame, scope };
  return {
    get agents() {
      return bindings.agents(executionArgs(managerArgs));
    },
    get artifacts() {
      return bindings.artifacts(executionArgs(managerArgs));
    },
    ask: buildAsk(askArgs),
    exec: (argv, options) => {
      const exec = bindings.exec?.(executionArgs(managerArgs));
      if (exec === undefined) {
        throw new Error(
          "ctx.exec is not available: no commandRunner was configured on the engine"
        );
      }
      return exec(argv, options);
    },
    input,
    log,
    report: buildReport({
      ...askArgs,
      artifacts: () => bindings.artifacts(executionArgs(managerArgs)),
      ...(bindings.resolveFeedMedia === undefined
        ? {}
        : { resolveFeedMedia: bindings.resolveFeedMedia }),
    }),
    run,
    get sandboxes() {
      return bindings.sandboxes(executionArgs(managerArgs));
    },
    get signal() {
      return executionContext({ ctx, frame, scope }).frame.signal;
    },
    stream: {
      pipe: (source) =>
        executionContext({ ctx, frame, scope }).ctx.pipe(source),
      write,
    },
    get workspaces() {
      return bindings.workspaces(executionArgs(managerArgs));
    },
  };
}
