import type { LanguageModel, ModelMessage } from "ai";
import { generateText, pruneMessages } from "ai";
import type { TokenCounter } from "../contexts/types";
import type { SessionMessage } from "../schema";
import type { SessionStore } from "../store";
import { toModelMessages } from "./converter";
import { isDeepStrictEqual } from "./equal";
import { listFoldHistory } from "./queries";
import { stringifyValue } from "./serialize";
import type { SummarizeResult } from "./sessions";
import { foldSet, Sessions } from "./sessions";

type ModelMessagePart = Exclude<ModelMessage["content"], string>[number];

export interface Summarizer {
  summarize(messages: SessionMessage[]): Promise<string>;
}

export interface ModelSummarizerOptions {
  instruction?: string;
  maxOutputTokens?: number;
  model: LanguageModel;
}

const DEFAULT_MAX_OUTPUT_TOKENS = 1024;

const DEFAULT_INSTRUCTION = [
  "Compress a segment of a conversation into a concise, factual summary.",
  "Preserve decisions made, concrete facts, open questions, and any state that",
  "later turns rely on. Drop pleasantries and redundancy. Write plain prose,",
  "third person, no preamble or sign-off.",
].join(" ");

export function createModelSummarizer(
  opts: ModelSummarizerOptions
): Summarizer {
  const maxOutputTokens = opts.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  const instruction = opts.instruction ?? DEFAULT_INSTRUCTION;
  return {
    async summarize(messages: SessionMessage[]): Promise<string> {
      const { text } = await generateText({
        maxOutputTokens,
        model: opts.model,
        prompt: await renderTranscript(messages),
        system: instruction,
      });
      return text.trim();
    },
  };
}

export async function renderTranscript(
  messages: SessionMessage[]
): Promise<string> {
  const pruned = pruneMessages({
    emptyMessages: "remove",
    messages: await toModelMessages(messages),
    reasoning: "all",
  });
  return pruned.map(renderMessage).join("\n\n");
}

function renderMessage(message: ModelMessage): string {
  const body =
    typeof message.content === "string"
      ? message.content
      : message.content
          .map(renderPart)
          .filter((line) => line.length > 0)
          .join("\n");
  return `[${message.role}]\n${body}`;
}

function renderPart(part: ModelMessagePart): string {
  switch (part.type) {
    case "text":
      return part.text;
    case "tool-call":
      return `(tool_call ${part.toolName}) ${stringifyValue(part.input)}`;
    case "tool-result":
      return `(tool_result) ${stringifyValue(part.output)}`;
    case "reasoning":
    case "reasoning-file":
    case "custom":
    case "file":
    case "image":
    case "tool-approval-request":
    case "tool-approval-response":
      return "";
    default:
      break;
  }
  return undefined as never;
}

export async function compact(
  store: SessionStore,
  summarizer: Summarizer,
  sessionId: string,
  messageId: string
): Promise<SummarizeResult | null> {
  const history = await listFoldHistory(store, sessionId, messageId);
  const fold = foldSet(history, messageId);
  if (fold.length === 0) {
    return null;
  }

  const text = await summarizer.summarize(fold);
  const commit = async (
    view: SessionStore
  ): Promise<SummarizeResult | null> => {
    const current = foldSet(
      await listFoldHistory(view, sessionId, messageId),
      messageId
    );
    if (!isDeepStrictEqual(current, fold)) {
      return null;
    }
    return await new Sessions({ store: view }).summarize({
      messageId,
      sessionId,
      summary: { parts: [{ text, type: "text" }] },
    });
  };
  return store.transaction === undefined
    ? commit(store)
    : store.transaction(commit);
}

export interface CompactionOptions {
  counter: TokenCounter;
  keepTokens: number;
  limit: number;
}

export async function maybeCompact(
  store: SessionStore,
  summarizer: Summarizer,
  sessionId: string,
  opts: CompactionOptions
): Promise<SummarizeResult | null> {
  const active = await new Sessions({ store }).activeMessages(sessionId);
  if (contextTokens(active, opts.counter) <= opts.limit) {
    return null;
  }

  const markerId = selectMarker(active, opts.keepTokens, opts.counter);
  if (!markerId) {
    return null;
  }

  return compact(store, summarizer, sessionId, markerId);
}

function contextTokens(
  messages: SessionMessage[],
  counter: TokenCounter
): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const usage = messages[i]?.metadata?.usage;
    if (usage) {
      return usage.inputTokens + usage.outputTokens;
    }
  }
  let total = 0;
  for (const m of messages) {
    total += counter.count(m);
  }
  return total;
}

export function selectMarker(
  messages: SessionMessage[],
  keepTokens: number,
  counter: TokenCounter
): string | undefined {
  let kept = 0;
  let boundary = messages.length;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m) {
      continue;
    }
    kept += counter.count(m);
    boundary = i;
    if (kept >= keepTokens) {
      break;
    }
  }

  let markerIndex: number | undefined;
  for (let i = boundary; i < messages.length; i += 1) {
    if (messages[i]?.role === "user") {
      markerIndex = i;
      break;
    }
  }
  if (markerIndex === undefined) {
    return undefined;
  }

  markerIndex = protectUnresolvedApprovals(messages, markerIndex);
  return markerIndex > 0 ? messages[markerIndex]?.id : undefined;
}

interface ResolutionIndex {
  readonly earliestApprovalResponseAt: Map<string, number>;
  readonly earliestToolResultAt: Map<string, number>;
  readonly latestToolResultAt: Map<string, number>;
}

function indexResolutions(messages: SessionMessage[]): ResolutionIndex {
  const earliestApprovalResponseAt = new Map<string, number>();
  const earliestToolResultAt = new Map<string, number>();
  const latestToolResultAt = new Map<string, number>();
  for (let i = 0; i < messages.length; i += 1) {
    for (const p of messages[i]?.parts ?? []) {
      if (p.type === "tool_approval_response") {
        if (!earliestApprovalResponseAt.has(p.approvalId)) {
          earliestApprovalResponseAt.set(p.approvalId, i);
        }
      } else if (p.type === "tool_result") {
        if (!earliestToolResultAt.has(p.toolCallId)) {
          earliestToolResultAt.set(p.toolCallId, i);
        }
        latestToolResultAt.set(p.toolCallId, i);
      }
    }
  }
  return {
    earliestApprovalResponseAt,
    earliestToolResultAt,
    latestToolResultAt,
  };
}

function partCrossesBoundary(
  part: SessionMessage["parts"][number],
  limit: number,
  index: ResolutionIndex
): boolean {
  if (part.type === "tool_approval_request") {
    const responseAt =
      index.earliestApprovalResponseAt.get(part.approvalId) ??
      Number.POSITIVE_INFINITY;
    const resultAt =
      index.earliestToolResultAt.get(part.toolCallId) ??
      Number.POSITIVE_INFINITY;
    return responseAt >= limit && resultAt >= limit;
  }
  if (part.type === "tool_call") {
    const latestResult = index.latestToolResultAt.get(part.toolCallId);
    return latestResult !== undefined && latestResult >= limit;
  }
  return false;
}

function protectUnresolvedApprovals(
  messages: SessionMessage[],
  markerIndex: number
): number {
  const index = indexResolutions(messages);
  let limit = markerIndex;
  for (let i = markerIndex - 1; i >= 0; i -= 1) {
    if (
      (messages[i]?.parts ?? []).some((p) =>
        partCrossesBoundary(p, limit, index)
      )
    ) {
      limit = i;
    }
  }
  return limit;
}
