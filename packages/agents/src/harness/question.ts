import type {
  HarnessQuestionToolSettings as CoreHarnessQuestionToolSettings,
  DeferredQuestionRequest,
  HarnessQuestion,
  HarnessQuestionCallback,
  HarnessQuestionRequest,
  HarnessQuestionResult,
} from "@foundry/core/agents";
import { markHarnessQuestionExecutor } from "@foundry/core/agents";
import { withAbort } from "@foundry/lib/abort";
import type { Tool } from "ai";
import { tool } from "ai";
import { z } from "zod";
import { Sessions } from "../session/sessions";
import type { SessionStore } from "../store";

export type { HarnessQuestionToolSettings } from "@foundry/core/agents";
// biome-ignore lint/performance/noBarrelFile: Preserve @foundry/agents/harness question predicate re-export.
export { isHarnessQuestionTool } from "@foundry/core/agents";

const questionsSchema = z.object({
  questions: z
    .array(
      z.object({
        header: z.string().optional(),
        id: z.string().min(1),
        multiSelect: z.boolean().optional(),
        options: z
          .array(
            z.object({
              description: z.string().optional(),
              label: z.string().min(1),
            })
          )
          .min(1)
          .optional(),
        question: z.string().min(1),
      })
    )
    .min(1)
    .refine(
      (questions) =>
        new Set(questions.map((question) => question.id)).size ===
        questions.length,
      {
        message: "Question ids must be unique.",
      }
    ),
});

export function createHarnessQuestionTool(
  settings: CoreHarnessQuestionToolSettings
): Tool {
  const question = createHarnessQuestionCallback(settings);
  const result = tool({
    description:
      "Ask the user for information or a decision needed to continue. A declined response is not an answer or permission grant.",
    execute: async (input, options) =>
      await question({
        questions: input.questions,
        ...questionActivity(options.context),
        sessionId: settings.sessionId,
        signal: options.abortSignal ?? new AbortController().signal,
        toolCallId: options.toolCallId,
      }),
    inputSchema: questionsSchema,
  });
  markHarnessQuestionExecutor(result.execute);
  return result;
}

type QuestionOutcome =
  | "requested"
  | "answered"
  | "declined"
  | "interrupted"
  | "deferred";

interface QuestionCallbackSettings extends CoreHarnessQuestionToolSettings {
  record?: (
    request: HarnessQuestionRequest,
    outcome: QuestionOutcome,
    answerCount?: number
  ) => Promise<void>;
  signal?: AbortSignal | (() => AbortSignal | undefined);
}

export function isDeferredQuestionResult(value: unknown): value is Extract<
  HarnessQuestionResult,
  { outcome: "declined" }
> & {
  deferred: true;
  questionId: string;
} {
  return (
    typeof value === "object" &&
    value !== null &&
    "outcome" in value &&
    value.outcome === "declined" &&
    "deferred" in value &&
    value.deferred === true &&
    "questionId" in value &&
    typeof value.questionId === "string"
  );
}

export interface ResolveHarnessQuestionSettings {
  readonly activityId?: string;
  readonly harness: string;
  readonly questions?: readonly HarnessQuestion[];
  readonly store: SessionStore;
}

export async function resolveHarnessQuestion(
  settings: ResolveHarnessQuestionSettings,
  sessionId: string,
  questionId: string,
  result: HarnessQuestionResult
): Promise<HarnessQuestionResult> {
  const questionList = settings.questions ? [...settings.questions] : undefined;
  if (questionList) {
    validateAnswer(
      {
        questions: questionList,
        sessionId,
        signal: new AbortController().signal,
        toolCallId: questionId,
      },
      result
    );
  } else if (result.outcome === "declined") {
    if (typeof result.reason !== "string" || result.reason.length === 0) {
      throw new Error("A declined question needs a reason.");
    }
  } else if (
    result.outcome !== "answered" ||
    !result.answers ||
    typeof result.answers !== "object"
  ) {
    throw new Error("Invalid host question response.");
  }
  const answerCount =
    result.outcome === "answered"
      ? Object.values(result.answers).reduce(
          (count, answers) => count + answers.length,
          0
        )
      : undefined;
  const questionCount =
    questionList?.length ??
    (result.outcome === "answered" ? Object.keys(result.answers).length : 0);
  await new Sessions({ store: settings.store }).appendMessage({
    parts: [
      {
        ...(settings.activityId === undefined
          ? {}
          : { activityId: settings.activityId }),
        ...(answerCount === undefined ? {} : { answerCount }),
        harness: settings.harness,
        outcome: result.outcome,
        questionCount,
        toolCallId: questionId,
        type: "harness_question",
      },
    ],
    role: "system",
    sessionId,
  });
  return result;
}

export function createHarnessQuestionCallback(
  settings: QuestionCallbackSettings
): HarnessQuestionCallback {
  return async (input) => {
    const signal = combineQuestionSignal(settings.signal, input.signal);
    signal.throwIfAborted();
    const request: HarnessQuestionRequest = {
      ...input,
      ...questionsSchema.parse(input),
      sessionId: settings.sessionId,
      signal,
    };
    try {
      await settings.record?.(request, "requested");
      signal.throwIfAborted();
      if (settings.mode === "deferred") {
        return await deferQuestion(settings, request);
      }
      return await resolveLiveQuestion(settings, request, signal);
    } catch (error) {
      await settings.record?.(
        request,
        signal.aborted ? "interrupted" : "declined"
      );
      throw error;
    }
  };
}

function combineQuestionSignal(
  configured: QuestionCallbackSettings["signal"],
  inputSignal: AbortSignal
): AbortSignal {
  const hostSignal =
    typeof configured === "function" ? configured() : configured;
  return hostSignal ? AbortSignal.any([hostSignal, inputSignal]) : inputSignal;
}

function toDeferredRequest(
  request: HarnessQuestionRequest,
  questionId: string
): DeferredQuestionRequest {
  return {
    ...(request.activityId === undefined
      ? {}
      : { activityId: request.activityId }),
    questionId,
    questions: request.questions,
    sessionId: request.sessionId,
    toolCallId: request.toolCallId,
  };
}

async function deferQuestion(
  settings: QuestionCallbackSettings,
  request: HarnessQuestionRequest
): Promise<HarnessQuestionResult> {
  const questionId = request.toolCallId;
  await settings.record?.(request, "deferred");
  await settings.onQuestionRequest?.(toDeferredRequest(request, questionId));
  return {
    deferred: true,
    outcome: "declined",
    questionId,
    reason:
      "Question deferred for a future turn. Wait for the user's answer before continuing.",
  };
}

async function resolveLiveQuestion(
  settings: QuestionCallbackSettings,
  request: HarnessQuestionRequest,
  signal: AbortSignal
): Promise<HarnessQuestionResult> {
  const { question } = settings;
  const result = question
    ? await waitForAnswer(
        Promise.resolve().then(() => question(request)),
        signal
      )
    : {
        outcome: "declined" as const,
        reason: "No host question handler is configured.",
      };
  signal.throwIfAborted();
  validateAnswer(request, result);
  const answerCount =
    result.outcome === "answered"
      ? Object.values(result.answers).reduce(
          (count, answers) => count + answers.length,
          0
        )
      : undefined;
  const isDeferred = result.outcome === "declined" && result.deferred === true;
  await settings.record?.(
    request,
    isDeferred ? "deferred" : result.outcome,
    answerCount
  );
  if (isDeferred) {
    const questionId = result.questionId ?? request.toolCallId;
    await settings.onQuestionRequest?.(toDeferredRequest(request, questionId));
  }
  return result;
}

function validateAnswer(
  request: HarnessQuestionRequest,
  result: HarnessQuestionResult
): void {
  if (result.outcome === "declined") {
    if (typeof result.reason !== "string" || result.reason.length === 0) {
      throw new Error("A declined question needs a reason.");
    }
    return;
  }
  if (
    result.outcome !== "answered" ||
    !result.answers ||
    typeof result.answers !== "object"
  ) {
    throw new Error("Invalid host question response.");
  }
  const ids = new Set(request.questions.map((question) => question.id));
  if (Object.keys(result.answers).some((id) => !ids.has(id))) {
    throw new Error("Host answered an unknown question.");
  }
  for (const question of request.questions) {
    const answers = result.answers[question.id];
    if (
      !Array.isArray(answers) ||
      answers.length === 0 ||
      answers.some(
        (answer) => typeof answer !== "string" || answer.length === 0
      )
    ) {
      throw new Error("Host did not answer every question.");
    }
    if (!question.multiSelect && answers.length !== 1) {
      throw new Error(
        "Host supplied multiple answers to a single-choice question."
      );
    }
  }
}

async function waitForAnswer(
  pending: Promise<HarnessQuestionResult>,
  signal: AbortSignal
): Promise<HarnessQuestionResult> {
  try {
    return await withAbort(pending, signal);
  } catch (error) {
    if (signal.aborted) {
      throw error;
    }
    // biome-ignore lint/style/useErrorCause: Original exceptions may contain secrets and must not reach host event logs.
    throw new Error("Host question handler failed.");
  }
}

function questionActivity(context: unknown): { activityId?: string } {
  if (
    typeof context !== "object" ||
    context === null ||
    !("activityId" in context) ||
    typeof context.activityId !== "string"
  ) {
    return {};
  }
  return { activityId: context.activityId };
}
