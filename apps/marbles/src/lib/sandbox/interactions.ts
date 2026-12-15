import type { Capability, ToolSource } from "@foundry/agents/authorization";
import type {
  ApprovalHook,
  HarnessAuthoritySettings,
  HarnessQuestionRequest,
  HarnessQuestionResult,
} from "@foundry/agents/harness";
import {
  composeApprovalHooks,
  redactHarnessSummary,
  resolveHarnessApproval,
} from "@foundry/agents/harness";
import type { AgentApprovalRequest } from "@foundry/agents/session";
import type { SessionStore } from "@foundry/agents/store";
import type { Authorization, Grant } from "@foundry/authorization";
import type { FeedPublisher } from "~/lib/feed";
import {
  type FeedAnswer,
  type FeedAnswerOptions,
  type FeedQuestionPayload,
  readAnswer,
} from "~/lib/feed/entry";
import type { SandboxAuthority } from "~/lib/sandbox";
import {
  approvalPrompt,
  deferredPrompt,
  operationSummary,
  type Prompt,
  type PromptAnswer,
  questionPrompt,
} from "./interaction-prompts";

const MAX_APPROVAL_INPUT_SUMMARY = 200;

export interface InteractionSource {
  readonly definition: string;
  readonly path: readonly string[];
  readonly runId: string;
}

export interface PendingApprovalSummary {
  readonly agentId?: string;
  readonly inputSummary?: string;
  readonly requestId: string;
  readonly sessionId: string;
  readonly toolName: string;
}

type DeferredNotice = AgentApprovalRequest & {
  agentId: string;
  approvalMode: "live" | "deferred";
  sessionId: string;
};

interface PendingInput {
  active(): boolean;
  answer(answer: PromptAnswer): Promise<void>;
  readonly approval?: PendingApprovalSummary;
  busy: boolean;
  readonly durable: boolean;
  question: FeedQuestionPayload;
  readonly source: InteractionSource;
  writeIn?: string;
}

export interface HarnessInteractionsOptions {
  readonly askable: boolean;
  readonly authorization: Authorization;
  readonly feed: FeedPublisher;
  readonly sessions: SessionStore;
}

function parseSource(value: unknown): InteractionSource | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.definition !== "string" ||
    typeof candidate.runId !== "string" ||
    !Array.isArray(candidate.path) ||
    !candidate.path.every((item) => typeof item === "string")
  ) {
    return undefined;
  }
  return {
    definition: candidate.definition,
    path: [...candidate.path],
    runId: candidate.runId,
  };
}

function deferredNoticeFromGrant(
  grant: Grant
):
  | { readonly notice: DeferredNotice; readonly source: InteractionSource }
  | undefined {
  const attrs = grant.requestedBy.attributes;
  if (attrs?.approvalMode !== "deferred") {
    return undefined;
  }
  const source = parseSource(attrs.marblesSource);
  if (!source) {
    return undefined;
  }
  const agentId =
    grant.holder.kind === "exact"
      ? grant.holder.principal.id
      : grant.requestedBy.id;
  const versionRaw =
    grant.holder.kind === "exact"
      ? grant.holder.principal.version
      : grant.requestedBy.version;
  const agentGeneration =
    versionRaw !== undefined && Number.isInteger(Number(versionRaw))
      ? Number(versionRaw)
      : undefined;
  const sessionId =
    typeof attrs.recordSessionId === "string"
      ? attrs.recordSessionId
      : (grant.sessionId ?? "");
  if (!sessionId) {
    return undefined;
  }
  const fallbackTool =
    grant.scope.target.kind === "exact" ? grant.scope.target.value : "unknown";
  const toolName =
    typeof attrs.toolName === "string" ? attrs.toolName : fallbackTool;
  const toolSource =
    typeof attrs.toolSource === "string"
      ? (attrs.toolSource as ToolSource)
      : "harness";
  const capability: Capability = {
    kind: "tool.call",
    source: toolSource,
    tool: toolName,
  };
  return {
    notice: {
      ...(typeof attrs.activityId === "string"
        ? { activityId: attrs.activityId }
        : {}),
      ...(agentGeneration === undefined ? {} : { agentGeneration }),
      agentId,
      approvalId: grant.id,
      approvalMode: "deferred",
      capability,
      input: typeof attrs.inputSummary === "string" ? attrs.inputSummary : "",
      sessionId,
      toolCallId:
        typeof attrs.toolCallId === "string" ? attrs.toolCallId : grant.id,
      toolName,
    },
    source,
  };
}

export class HarnessInteractions {
  readonly #options: HarnessInteractionsOptions;
  readonly #pending = new Map<string, PendingInput>();
  readonly #waits = new Set<Promise<unknown>>();
  readonly #shutdown = new AbortController();

  constructor(options: HarnessInteractionsOptions) {
    this.#options = options;
  }

  get askable(): boolean {
    return this.#options.askable;
  }

  pendingApprovalFor(match: {
    readonly runId?: string;
    readonly sessionId?: string;
  }): PendingApprovalSummary | undefined {
    for (const pending of this.#pending.values()) {
      if (pending.approval === undefined || !pending.active()) {
        continue;
      }
      if (
        match.sessionId !== undefined &&
        pending.approval.sessionId === match.sessionId
      ) {
        return pending.approval;
      }
      if (
        match.runId !== undefined &&
        pending.source.runId !== "direct" &&
        pending.source.runId === match.runId
      ) {
        return pending.approval;
      }
    }
    return undefined;
  }

  async restore(): Promise<void> {
    const pendingGrants = await this.#options.authorization.listGrants({
      state: "pending",
    });
    for (const grant of pendingGrants) {
      const parsed = deferredNoticeFromGrant(grant);
      if (!parsed) {
        continue;
      }
      const current = await this.#options.authorization.getGrant(grant.id);
      if (current?.state !== "pending") {
        continue;
      }
      await this.#publishDeferred(
        parsed.notice,
        parsed.source,
        this.#options.authorization,
        true
      );
    }
  }

  interactiveApprovalHook(
    source: InteractionSource,
    wrapWait?: <T>(run: () => Promise<T>) => Promise<T>
  ): ApprovalHook | undefined {
    if (!this.#options.askable) {
      return undefined;
    }
    return async (context) => {
      if (
        context.profile.mode !== "attended" ||
        context.profile.unresolved !== "ask"
      ) {
        return { decision: "defer" };
      }
      await context.publishLive();
      const inputSummary =
        operationSummary(context.input, MAX_APPROVAL_INPUT_SUMMARY) ||
        redactHarnessSummary(context.inputSummary, MAX_APPROVAL_INPUT_SUMMARY);
      const summary: PendingApprovalSummary = {
        ...(context.agentId ? { agentId: context.agentId } : {}),
        ...(inputSummary ? { inputSummary } : {}),
        requestId: context.approvalId,
        sessionId: context.sessionId,
        toolName: context.toolName,
      };
      const wait = () =>
        this.#wait(source, approvalPrompt(context), context.signal, summary);
      return wrapWait ? await wrapWait(wait) : await wait();
    };
  }

  authority(
    source: InteractionSource,
    override?: Partial<
      Pick<
        HarnessAuthoritySettings,
        | "approvalHook"
        | "authorization"
        | "onApprovalRequest"
        | "principalAttributes"
      >
    >,
    options?: { readonly interactive?: boolean }
  ): SandboxAuthority {
    const authorization =
      override?.authorization ?? this.#options.authorization;
    const durable = authorization === this.#options.authorization;
    const interactiveHook =
      options?.interactive === false
        ? undefined
        : this.interactiveApprovalHook(source);
    const approvalHook =
      override?.approvalHook && interactiveHook
        ? composeApprovalHooks(override.approvalHook, interactiveHook)
        : (override?.approvalHook ?? interactiveHook);
    return {
      ...(approvalHook === undefined ? {} : { approvalHook }),
      authorization,
      onApprovalRequest: async (request) => {
        if (request.approvalMode === "deferred") {
          const { agentId } = request;
          if (!agentId) {
            throw new Error("Approval has no agent identity.");
          }
          await this.#publishDeferred(
            { ...request, agentId },
            source,
            authorization,
            durable
          );
        }
        await override?.onApprovalRequest?.(request);
      },
      principalAttributes: {
        ...override?.principalAttributes,
        marblesSource: {
          definition: source.definition,
          path: [...source.path],
          runId: source.runId,
        },
      },
    };
  }

  async question(
    source: InteractionSource,
    request: HarnessQuestionRequest,
    attended: boolean
  ): Promise<HarnessQuestionResult> {
    if (!(attended && this.#options.askable)) {
      await this.#options.feed.publish(
        {
          body:
            "This unattended run needs an answer. Start an attended session to answer and continue.\n\n" +
            request.questions.map((question) => question.question).join("\n\n"),
          key: `question:${request.sessionId}:${request.toolCallId}`,
          kind: "milestone",
          media: [],
          title: "Agent needs input",
        },
        source
      );
      return {
        outcome: "declined",
        reason:
          "No person is available in this scheduled run. Do not invent an answer.",
      };
    }
    const answers: Record<string, string[]> = {};
    for (const question of request.questions) {
      const result = await this.#wait(
        source,
        questionPrompt(request, question),
        request.signal
      );
      if (!result) {
        return { outcome: "declined", reason: "The user declined to answer." };
      }
      answers[question.id] = result;
    }
    return { answers, outcome: "answered" };
  }

  async answer(
    entryId: string,
    value: FeedAnswer,
    options?: FeedAnswerOptions
  ): Promise<boolean> {
    if (
      options?.suspensionId !== undefined ||
      options?.expectedRevision !== undefined
    ) {
      return false;
    }
    const pending = this.#pending.get(entryId);
    if (!pending) {
      return false;
    }
    if (!pending.active()) {
      throw new Error("This agent is no longer waiting for an answer.");
    }
    if (pending.busy) {
      throw new Error("This answer is already being processed.");
    }
    const answer = readAnswer(value);
    if (
      pending.question.choices.length &&
      !pending.question.choices.includes(answer.choice)
    ) {
      throw new Error("Choose one of the offered answers.");
    }
    pending.busy = true;
    try {
      if (pending.writeIn !== undefined && answer.choice === pending.writeIn) {
        pending.question = { ...pending.question, choices: [] };
        pending.writeIn = undefined;
        await this.#options.feed.publishInput(
          pending.question,
          pending.source,
          { status: "open" }
        );
        if (!pending.active()) {
          throw new Error("This agent is no longer waiting for an answer.");
        }
      } else {
        await pending.answer(answer);
        this.#pending.delete(entryId);
      }
    } finally {
      pending.busy = false;
    }
    return true;
  }

  async close(): Promise<void> {
    this.#shutdown.abort(new Error("The agent stopped waiting for input."));
    await Promise.allSettled([...this.#waits]);
    for (const [id, pending] of this.#pending) {
      if (!pending.durable) {
        await this.#options.feed.publishInput(
          pending.question,
          pending.source,
          { status: "cancelled" }
        );
        this.#pending.delete(id);
      }
    }
  }

  async #publishDeferred(
    request: DeferredNotice,
    source: InteractionSource,
    authorization: Authorization,
    durable: boolean
  ): Promise<void> {
    const { agentId } = request;
    const prompt = deferredPrompt(request, durable);
    const { question } = prompt;
    let resolved: PromptAnswer | undefined;
    const id = await this.#options.feed.publishInput(question, source, {
      status: "open",
    });
    const rawInput =
      typeof request.input === "string"
        ? request.input
        : operationSummary(request.input, MAX_APPROVAL_INPUT_SUMMARY);
    const inputSummary = rawInput
      ? redactHarnessSummary(rawInput, MAX_APPROVAL_INPUT_SUMMARY)
      : "";
    const approval: PendingApprovalSummary = {
      agentId,
      ...(inputSummary ? { inputSummary } : {}),
      requestId: request.approvalId,
      sessionId: request.sessionId,
      toolName: request.toolName,
    };
    this.#pending.set(id, {
      active: () => !this.#shutdown.signal.aborted,
      answer: async (answer) => {
        if (!resolved) {
          await resolveHarnessApproval(
            {
              agentGeneration: request.agentGeneration,
              agentId,
              authorization,
              store: this.#options.sessions,
            },
            request.sessionId,
            request.approvalId,
            {
              approved: prompt.parse(answer),
              lifetime: "persistent",
              ...(answer.note ? { reason: answer.note } : {}),
            }
          );
          resolved = answer;
        }
        await this.#options.feed.publishInput(question, source, {
          answer: resolved.choice,
          ...(resolved.note ? { note: resolved.note } : {}),
          status: "answered",
        });
      },
      approval,
      busy: false,
      durable,
      question,
      source,
    });
  }

  #wait<T>(
    source: InteractionSource,
    prompt: Prompt<T>,
    signal: AbortSignal,
    approval?: PendingApprovalSummary
  ): Promise<T> {
    if (this.#shutdown.signal.aborted) {
      return Promise.reject(
        new Error("The host is no longer accepting agent input.")
      );
    }
    const pending = this.#open(
      source,
      prompt,
      AbortSignal.any([signal, this.#shutdown.signal]),
      approval
    );
    this.#waits.add(pending);
    pending.finally(() => this.#waits.delete(pending)).catch(() => undefined);
    return pending;
  }

  async #open<T>(
    source: InteractionSource,
    { parse, question, writeIn }: Prompt<T>,
    signal: AbortSignal,
    approval?: PendingApprovalSummary
  ): Promise<T> {
    signal.throwIfAborted();
    const id = await this.#options.feed.publishInput(question, source, {
      status: "open",
    });
    let cancel!: () => void;
    const result = new Promise<T>((resolve, reject) => {
      cancel = () =>
        reject(
          signal.reason ?? new Error("The agent stopped waiting for input.")
        );
      this.#pending.set(id, {
        active: () => !(signal.aborted || this.#shutdown.signal.aborted),
        answer: async (answer) => {
          signal.throwIfAborted();
          const value = parse(answer);
          await this.#options.feed.publishInput(question, source, {
            answer: answer.choice,
            ...(answer.note ? { note: answer.note } : {}),
            status: "answered",
          });
          signal.throwIfAborted();
          resolve(value);
        },
        ...(approval === undefined ? {} : { approval }),
        busy: false,
        durable: false,
        question,
        source,
        ...(writeIn === undefined ? {} : { writeIn }),
      });
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted || this.#shutdown.signal.aborted) {
        cancel();
      }
    });
    try {
      return await result;
    } catch (error) {
      await this.#options.feed.publishInput(question, source, {
        status: "cancelled",
      });
      throw error;
    } finally {
      signal.removeEventListener("abort", cancel);
      this.#pending.delete(id);
    }
  }
}
