import type { ModelMessage, ProviderMetadata, ToolSet, UIMessage } from "ai";

import { convertToModelMessages } from "ai";
import type { SessionMessage, SessionPart } from "../schema";
import { toolResultStatus } from "../schema";
import { stringifyValue } from "./serialize";

type ToolResultPart = Extract<SessionPart, { type: "tool_result" }>;
type ToolCallPart = Extract<SessionPart, { type: "tool_call" }>;
type ApprovalRequestPart = Extract<
  SessionPart,
  { type: "tool_approval_request" }
>;
type ApprovalResponsePart = Extract<
  SessionPart,
  { type: "tool_approval_response" }
>;

export async function toModelMessages(
  messages: SessionMessage[],
  tools?: ToolSet
): Promise<ModelMessage[]> {
  return convertToModelMessages(
    toUIMessages(messages),
    tools ? { tools } : undefined
  );
}

interface ConversionContext {
  requests: Map<string, ApprovalRequestPart>;
  responses: Map<string, ApprovalResponsePart>;
  results: Map<string, ToolResultPart>;
}

function toUIMessages(messages: SessionMessage[]): UIMessage[] {
  const results = new Map<string, ToolResultPart>();
  const requests = new Map<string, ApprovalRequestPart>();
  const responses = new Map<string, ApprovalResponsePart>();
  for (const m of messages) {
    for (const p of m.parts) {
      if (p.type === "tool_result") {
        results.set(p.toolCallId, p);
      }
      if (p.type === "tool_approval_request" && !p.approvalMode) {
        requests.set(p.toolCallId, p);
      }
      if (p.type === "tool_approval_response") {
        responses.set(p.approvalId, p);
      }
    }
  }
  const ctx: ConversionContext = { requests, responses, results };

  return messages
    .filter((m) => m.role !== "tool")
    .map((m) => ({
      id: m.id,
      parts: m.parts.flatMap((p) => toUIPart(p, ctx)),
      role: (m.role === "summary" ? "system" : m.role) as
        | "user"
        | "assistant"
        | "system",
    }))
    .filter((message) => message.parts.length > 0);
}

function toUIPart(
  part: SessionPart,
  ctx: ConversionContext
): UIMessage["parts"] {
  if (part.type === "text") {
    return [{ state: "done", text: part.text, type: "text" }];
  }
  if (part.type === "reasoning") {
    return [{ state: "done", text: part.text, type: "reasoning" }];
  }
  if (part.type === "image") {
    return [
      { mediaType: part.mediaType ?? "image/*", type: "file", url: part.url },
    ];
  }
  if (part.type === "tool_call") {
    const request = ctx.requests.get(part.toolCallId);
    const response = request
      ? ctx.responses.get(request.approvalId)
      : undefined;
    return [
      toToolPart(part, ctx.results.get(part.toolCallId), request, response),
    ];
  }
  return [];
}

function toToolPart(
  call: ToolCallPart,
  result: ToolResultPart | undefined,
  request: ApprovalRequestPart | undefined,
  response: ApprovalResponsePart | undefined
): UIMessage["parts"][number] {
  const type = `tool-${call.name}` as const;
  const callProviderMetadata = call.providerOptions as
    | ProviderMetadata
    | undefined;
  const signature = request?.signature;

  if (result !== undefined && toolResultStatus(result) === "denied") {
    return {
      approval: deniedApproval(
        request?.approvalId ?? call.toolCallId,
        result.reason ?? response?.reason,
        signature
      ),
      callProviderMetadata,
      input: call.input,
      state: "output-denied",
      toolCallId: call.toolCallId,
      type,
    };
  }

  if (request && response && !response.approved) {
    return {
      approval: deniedApproval(request.approvalId, response.reason, signature),
      callProviderMetadata,
      input: call.input,
      state: "approval-responded",
      toolCallId: call.toolCallId,
      type,
    };
  }

  if (request && !response) {
    return {
      approval: pendingApproval(request, signature),
      callProviderMetadata,
      input: call.input,
      state: "approval-requested",
      toolCallId: call.toolCallId,
      type,
    };
  }

  const approval = approvedApproval(request, response, signature);
  if (!result) {
    if (approval) {
      return {
        approval,
        callProviderMetadata,
        input: call.input,
        state: "approval-responded",
        toolCallId: call.toolCallId,
        type,
      };
    }
    return {
      callProviderMetadata,
      input: call.input,
      state: "input-available",
      toolCallId: call.toolCallId,
      type,
    };
  }

  if (toolResultStatus(result) === "failed") {
    return {
      approval,
      callProviderMetadata,
      errorText: stringifyValue(result.output ?? result.reason),
      input: call.input,
      state: "output-error",
      toolCallId: call.toolCallId,
      type,
    };
  }

  return {
    approval,
    callProviderMetadata,
    input: call.input,
    output: result.output,
    state: "output-available",
    toolCallId: call.toolCallId,
    type,
  };
}

function deniedApproval(
  id: string,
  reason: string | undefined,
  signature: string | undefined
): { approved: false; id: string; reason?: string; signature?: string } {
  return {
    approved: false,
    id,
    ...(reason === undefined ? {} : { reason }),
    ...(signature === undefined ? {} : { signature }),
  };
}

function pendingApproval(
  request: ApprovalRequestPart,
  signature: string | undefined
): { id: string; signature?: string } {
  return {
    id: request.approvalId,
    signature,
  };
}

function approvedApproval(
  request: ApprovalRequestPart | undefined,
  response: ApprovalResponsePart | undefined,
  signature: string | undefined
):
  | { approved: true; id: string; reason?: string; signature?: string }
  | undefined {
  if (!(request && response?.approved)) {
    return undefined;
  }
  return {
    approved: true,
    id: request.approvalId,
    reason: response.reason,
    signature,
  };
}

export type InvalidApprovalResponseReason =
  | "already_executed"
  | "already_responded"
  | "duplicate_in_turn"
  | "no_pending_request";

export class InvalidApprovalResponseError extends Error {
  readonly reason?: InvalidApprovalResponseReason;

  constructor(message: string, reason?: InvalidApprovalResponseReason) {
    super(message);
    this.name = "InvalidApprovalResponseError";
    this.reason = reason;
  }
}

export function validateApprovalResponse(
  history: SessionMessage[],
  response: ApprovalResponsePart
): void {
  let request: ApprovalRequestPart | undefined;
  let hasExistingResponse = false;
  for (const m of history) {
    for (const p of m.parts) {
      if (
        p.type === "tool_approval_request" &&
        p.approvalId === response.approvalId
      ) {
        request = p;
      }
      if (
        p.type === "tool_approval_response" &&
        p.approvalId === response.approvalId
      ) {
        hasExistingResponse = true;
      }
    }
  }

  if (!request) {
    throw new InvalidApprovalResponseError(
      `No pending approval request for approvalId "${response.approvalId}"`,
      "no_pending_request"
    );
  }
  if (hasExistingResponse) {
    throw new InvalidApprovalResponseError(
      `Approval "${response.approvalId}" already has a response`,
      "already_responded"
    );
  }

  const alreadyExecuted = history.some((m) =>
    m.parts.some(
      (p) => p.type === "tool_result" && p.toolCallId === request.toolCallId
    )
  );
  if (alreadyExecuted) {
    throw new InvalidApprovalResponseError(
      `Tool call "${request.toolCallId}" already executed`,
      "already_executed"
    );
  }
}
