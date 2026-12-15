import type {
  AccessRequest,
  Authorization,
  Grant,
  Principal,
  Scope,
} from "@foundry/authorization";
import {
  AuthorizationDeniedError,
  AuthorizationStateError,
  covers,
  grantId,
} from "@foundry/authorization";
import type { HarnessPermissionProfile } from "@foundry/core/agents";
import { canonicalizeJson, type JsonValue } from "@foundry/lib/json";
import type {
  ApprovalLifetime,
  ApprovalResolution,
} from "../authorization/authorization";
import {
  agentPrincipal,
  agentPrincipalMatcher,
  capabilityToScope,
  HOST_APPROVER,
} from "../authorization/authorization";
import type { Capability, ToolSource } from "../authorization/capability";
import type { SessionMessage, SessionPart } from "../schema";
import {
  InvalidApprovalResponseError,
  validateApprovalResponse,
} from "../session/converter";
import type { AgentApprovalRequest } from "../session/events";
import { listActiveMessages } from "../session/queries";
import { Sessions } from "../session/sessions";
import type { SessionStore } from "../store";
import { summarizeHarnessInput } from "./redact";
import {
  authorityAccessRequest,
  deriveInvocationId,
} from "./tool-registration";

const BASE64_PADDING = /[=]+$/u;
const textEncoder = new TextEncoder();

export interface ApprovalContext extends AgentApprovalRequest {
  readonly accessRequest: AccessRequest;
  readonly inputSummary: string;
  readonly profile: HarnessPermissionProfile;
  readonly publishLive: () => Promise<void>;
  readonly sessionId: string;
  readonly signal: AbortSignal;
  readonly source: ToolSource;
  readonly suggestions?: unknown;
  readonly title?: string;
}

export type ApprovalHookResult =
  | {
      readonly approver?: Principal;
      readonly decision: "allow";
      readonly lifetime?: ApprovalLifetime;
      readonly reason?: string;
      readonly updatedInput?: unknown;
    }
  | {
      readonly approver?: Principal;
      readonly decision: "deny";
      readonly reason?: string;
    }
  | { readonly decision: "defer"; readonly reason?: string };

export type ApprovalHook = (
  context: ApprovalContext
) => ApprovalHookResult | Promise<ApprovalHookResult>;

export function composeApprovalHooks(
  ...hooks: readonly (ApprovalHook | undefined)[]
): ApprovalHook {
  const active = hooks.filter((h): h is ApprovalHook => h !== undefined);
  return async (context) => {
    let reason: string | undefined;
    for (const hook of active) {
      context.signal.throwIfAborted();
      const result = await hook(context);
      if (result.decision !== "defer") {
        return result;
      }
      reason = result.reason ?? reason;
    }
    return reason === undefined
      ? { decision: "defer" }
      : { decision: "defer", reason };
  };
}

class ApprovalSettlementError extends Error {
  override name = "ApprovalSettlementError";
}

export interface ApprovalAuthority {
  readonly agentGeneration?: number;
  readonly agentId: string;
  readonly authoritySessionId?: string;
  readonly authorization: Authorization;
  readonly principalAttributes?: Readonly<Record<string, JsonValue>>;
  readonly store?: SessionStore;
}

export interface ResumedApproval {
  readonly grantId: string;
  readonly inputSnapshot: unknown;
  readonly scope: Scope;
  readonly toolName: string;
}

interface ExpectedApprovalBinding {
  readonly accessRequest?: AccessRequest;
  readonly invocationId?: string;
  readonly sessionId?: string;
  readonly toolName?: string;
}

export interface SettleApprovalOptions {
  readonly allowAlreadySettled?: boolean;
  readonly approvalId: string;
  readonly expected?: ExpectedApprovalBinding;
  readonly grant?: Grant;
  readonly persistResponse?: boolean;
  readonly recordedApprovalId?: string;
  readonly requireDeferredLifetime?: boolean;
  readonly resolution: ApprovalResolution;
  readonly scope?: Scope;
  readonly sessionId: string;
}

function assertBound(condition: boolean, message: string): void {
  if (!condition) {
    throw new ApprovalSettlementError(message);
  }
}

async function appendSystemPart(
  store: SessionStore | undefined,
  sessionId: string,
  part: SessionPart
): Promise<void> {
  if (store !== undefined) {
    await new Sessions({ store }).appendMessage({
      parts: [part],
      role: "system",
      sessionId,
    });
  }
}

export async function openApprovalGrant(
  authority: ApprovalAuthority,
  call: {
    readonly activityId?: string;
    readonly approvalMode?: "live" | "deferred";
    readonly capability: Capability;
    readonly input: unknown;
    readonly invocationId: string;
    readonly sessionId: string;
    readonly source?: ToolSource;
    readonly toolCallId: string;
    readonly toolName: string;
  }
): Promise<{ readonly approval: AgentApprovalRequest; readonly grant: Grant }> {
  const authoritySessionId = authority.authoritySessionId ?? call.sessionId;
  const inputSummary = summarizeHarnessInput(call.input);
  const inputHash = await fingerprintToolInput(call.input);
  const attrs: Record<string, JsonValue> = {
    ...authority.principalAttributes,
    ...(authority.agentGeneration === undefined
      ? {}
      : { agentGeneration: authority.agentGeneration }),
    ...(call.approvalMode === undefined
      ? {}
      : { approvalMode: call.approvalMode }),
    ...(call.activityId === undefined ? {} : { activityId: call.activityId }),
    agentId: authority.agentId,
    inputHash,
    inputSummary,
    recordSessionId: call.sessionId,
    sessionId: authoritySessionId,
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    toolSource: call.source ?? "harness",
  };
  const grant = await authority.authorization.request({
    holder: agentPrincipalMatcher(authority.agentId, authority.agentGeneration),
    invocationId: call.invocationId,
    requestedBy: agentPrincipal(
      authority.agentId,
      authority.agentGeneration,
      attrs
    ),
    scope: capabilityToScope(call.capability),
    sessionId: authoritySessionId,
  });
  return {
    approval: {
      activityId: call.activityId,
      agentGeneration: authority.agentGeneration,
      agentId: authority.agentId,
      approvalId: grant.id,
      capability: call.capability,
      input: inputSummary,
      toolCallId: call.toolCallId,
      toolName: call.toolName,
    },
    grant,
  };
}

export function persistApprovalRequest(
  authority: Pick<ApprovalAuthority, "agentGeneration" | "agentId" | "store">,
  sessionId: string,
  approval: AgentApprovalRequest,
  approvalMode: "live" | "deferred"
): Promise<void> {
  return appendSystemPart(authority.store, sessionId, {
    activityId: approval.activityId,
    agentGeneration: authority.agentGeneration,
    agentId: authority.agentId,
    approvalId: approval.approvalId,
    approvalMode,
    capability: approval.capability,
    input: approval.input,
    name: approval.toolName,
    toolCallId: approval.toolCallId,
    type: "tool_approval_request",
  });
}

export function grantBelongsToAgent(
  grant: Grant,
  agentId: string,
  agentGeneration?: number
): boolean {
  const expectedVersion =
    agentGeneration === undefined ? undefined : String(agentGeneration);
  return (
    grant.holder.kind === "exact" &&
    grant.holder.principal.kind === "agent" &&
    grant.holder.principal.id === agentId &&
    grant.holder.principal.version === expectedVersion
  );
}

function validateGrantBinding(
  grant: Grant | null,
  authority: ApprovalAuthority,
  options: SettleApprovalOptions
): { readonly grant: Grant; readonly lifetime: ApprovalLifetime } {
  assertBound(
    grant !== null &&
      grantBelongsToAgent(grant, authority.agentId, authority.agentGeneration),
    "Approval does not belong to this harness agent generation."
  );
  const owned = grant as Grant;
  const { expected, resolution } = options;
  if (expected !== undefined) {
    assertBound(
      expected.invocationId === undefined ||
        owned.invocationId === expected.invocationId,
      "Approval does not match this tool invocation."
    );
    assertBound(
      expected.sessionId === undefined ||
        owned.sessionId === undefined ||
        owned.sessionId === expected.sessionId,
      "Approval does not belong to this authority session."
    );
    assertBound(
      expected.toolName === undefined ||
        typeof owned.requestedBy.attributes?.toolName !== "string" ||
        owned.requestedBy.attributes.toolName === expected.toolName,
      "Approval does not match this tool."
    );
    assertBound(
      expected.accessRequest === undefined ||
        covers(owned.scope, expected.accessRequest, "allow"),
      "Pending approval scope does not match this tool call."
    );
  }
  const lifetime: ApprovalLifetime = resolution.lifetime ?? "once";
  const isDeferred =
    options.requireDeferredLifetime === true ||
    owned.requestedBy.attributes?.approvalMode === "deferred";
  assertBound(
    !(
      isDeferred &&
      resolution.approved &&
      lifetime !== "persistent" &&
      lifetime !== "session"
    ),
    "A deferred harness approval requires a session or persistent grant for the next run."
  );
  return { grant: owned, lifetime };
}

function grantAlreadyMatchesResolution(
  grant: Grant,
  resolution: ApprovalResolution,
  allowAlreadySettled: boolean | undefined
): boolean {
  if (allowAlreadySettled !== true) {
    return false;
  }
  if (resolution.approved) {
    return (
      grant.state === "active" &&
      (grant.usesRemaining === undefined || grant.usesRemaining > 0)
    );
  }
  return grant.state === "denied";
}

function applyGrantResolution(
  authorization: Authorization,
  grant: Grant,
  resolution: ApprovalResolution,
  approver: Principal,
  allowAlreadySettled: boolean | undefined
): Promise<Grant> {
  if (grantAlreadyMatchesResolution(grant, resolution, allowAlreadySettled)) {
    return Promise.resolve(grant);
  }
  if (resolution.approved) {
    return authorization.approve(grant.id, {
      approver,
      ...(resolution.reason === undefined ? {} : { reason: resolution.reason }),
      rootAuthority: true,
      usesRemaining: 1,
    });
  }
  return authorization.deny(grant.id, {
    approver,
    reason: resolution.reason ?? "Denied by approver.",
  });
}

export async function settleApprovalGrant(
  authority: ApprovalAuthority,
  options: SettleApprovalOptions
): Promise<Grant> {
  const raw =
    options.grant ??
    (await authority.authorization.getGrant(grantId(options.approvalId)));
  const { grant, lifetime } = validateGrantBinding(raw, authority, options);
  const {
    persistResponse = true,
    recordedApprovalId,
    resolution,
    sessionId,
  } = options;
  const approver = resolution.approver ?? HOST_APPROVER;
  const reasonField =
    resolution.reason === undefined ? {} : { reason: resolution.reason };
  const settled = await applyGrantResolution(
    authority.authorization,
    grant,
    resolution,
    approver,
    options.allowAlreadySettled
  );
  if (
    resolution.approved &&
    settled.state === "active" &&
    (lifetime === "session" || lifetime === "persistent")
  ) {
    const authoritySessionId =
      authority.authoritySessionId ?? grant.sessionId ?? sessionId;
    await authority.authorization.grant({
      canDelegate: true,
      holder: grant.holder,
      issuanceKey: `approval:${grant.id}:${lifetime}`,
      issuer: approver,
      ...reasonField,
      requestedBy: grant.requestedBy,
      scope: options.scope ?? grant.scope,
      ...(lifetime === "session" ? { sessionId: authoritySessionId } : {}),
    });
  }
  if (persistResponse) {
    await appendSystemPart(authority.store, sessionId, {
      approvalId: recordedApprovalId ?? grant.id,
      approved: resolution.approved,
      ...(resolution.approved
        ? { granted: true }
        : { reason: resolution.reason }),
      scope: lifetime === "persistent" ? "always" : "once",
      type: "tool_approval_response",
    });
  }
  return settled;
}

const isExpectedSettlementError = (error: unknown): error is Error =>
  error instanceof AuthorizationDeniedError ||
  error instanceof AuthorizationStateError ||
  error instanceof ApprovalSettlementError;

async function loadResponseSource(
  active: SessionMessage[],
  response: Extract<SessionPart, { type: "tool_approval_response" }>,
  getFull: () => Promise<SessionMessage[]>
): Promise<SessionMessage[]> {
  try {
    validateApprovalResponse(active, response);
    return active;
  } catch (error) {
    if (
      error instanceof InvalidApprovalResponseError &&
      error.message.startsWith("No pending approval request")
    ) {
      const full = await getFull();
      validateApprovalResponse(full, response);
      return full;
    }
    throw error;
  }
}

const turnResolutionFor = (
  response: Extract<SessionPart, { type: "tool_approval_response" }>
): ApprovalResolution =>
  response.approved
    ? {
        approved: true,
        lifetime: response.scope === "always" ? "persistent" : "once",
        ...(response.reason ? { reason: response.reason } : {}),
      }
    : {
        approved: false,
        reason: response.reason?.trim() || "Denied by approver.",
      };

async function settleSingleTurnResponse(
  authority: ApprovalAuthority,
  sessionId: string,
  response: Extract<SessionPart, { type: "tool_approval_response" }>,
  request: Extract<SessionPart, { type: "tool_approval_request" }>,
  toolCall: Extract<SessionPart, { type: "tool_call" }> | undefined,
  approvedToolCalls: Map<string, ResumedApproval>,
  refusedToolCalls: Map<string, string>
): Promise<void> {
  if (
    response.approved &&
    (toolCall === undefined || toolCall.name !== request.name)
  ) {
    refusedToolCalls.set(
      request.toolCallId,
      "Approval does not match a recorded tool call."
    );
    return;
  }
  const expected: ExpectedApprovalBinding = {
    ...(toolCall === undefined
      ? {}
      : {
          accessRequest: authorityAccessRequest(authority, {
            capability: request.capability,
            input: toolCall.input,
            sessionId,
            toolCallId: request.toolCallId,
          }),
        }),
    invocationId: deriveInvocationId(
      {
        agentGeneration: authority.agentGeneration,
        agentId: authority.agentId,
        sessionId,
      },
      request.toolCallId
    ),
    sessionId: authority.authoritySessionId ?? sessionId,
    toolName: request.name,
  };
  try {
    const settled = await settleApprovalGrant(authority, {
      allowAlreadySettled: true,
      approvalId: response.approvalId,
      expected,
      persistResponse: false,
      resolution: turnResolutionFor(response),
      sessionId,
    });
    if (!response.approved || toolCall === undefined) {
      return;
    }
    if (settled.state === "active") {
      approvedToolCalls.set(request.toolCallId, {
        grantId: settled.id,
        inputSnapshot: structuredClone(toolCall.input),
        scope: settled.scope,
        toolName: request.name,
      });
    } else {
      refusedToolCalls.set(
        request.toolCallId,
        "Approval required but not yet resolved."
      );
    }
  } catch (error) {
    if (!isExpectedSettlementError(error)) {
      throw error;
    }
    if (response.approved) {
      refusedToolCalls.set(
        request.toolCallId,
        error instanceof AuthorizationStateError
          ? "Approval was denied or revoked."
          : error.message
      );
    }
  }
}

export interface ValidatedTurnResponse {
  readonly alreadyPersisted: boolean;
  readonly request: Extract<SessionPart, { type: "tool_approval_request" }>;
  readonly response: Extract<SessionPart, { type: "tool_approval_response" }>;
  readonly toolCall: Extract<SessionPart, { type: "tool_call" }> | undefined;
}

function responsesMatch(
  existing: Extract<SessionPart, { type: "tool_approval_response" }>,
  incoming: Extract<SessionPart, { type: "tool_approval_response" }>
): boolean {
  return (
    existing.approvalId === incoming.approvalId &&
    existing.approved === incoming.approved &&
    (existing.scope ?? "once") === (incoming.scope ?? "once") &&
    (existing.reason ?? "") === (incoming.reason ?? "")
  );
}

async function canRecoverPersistedResponse(
  authorization: Authorization | undefined,
  allParts: readonly SessionPart[],
  incoming: Extract<SessionPart, { type: "tool_approval_response" }>
): Promise<boolean> {
  if (authorization === undefined) {
    return false;
  }
  const existing = allParts.find(
    (p): p is Extract<SessionPart, { type: "tool_approval_response" }> =>
      p.type === "tool_approval_response" &&
      p.approvalId === incoming.approvalId
  );
  if (existing === undefined || !responsesMatch(existing, incoming)) {
    return false;
  }
  const grant = await authorization.getGrant(grantId(incoming.approvalId));
  if (grant === null) {
    return false;
  }
  if (grant.state === "pending") {
    return true;
  }
  const request = allParts.find(
    (p): p is Extract<SessionPart, { type: "tool_approval_request" }> =>
      p.type === "tool_approval_request" && p.approvalId === incoming.approvalId
  );
  const hasToolResult =
    request !== undefined &&
    allParts.some(
      (p) => p.type === "tool_result" && p.toolCallId === request.toolCallId
    );
  if (hasToolResult) {
    return false;
  }
  if (incoming.approved) {
    return (
      grant.state === "active" &&
      (grant.usesRemaining === undefined || grant.usesRemaining > 0)
    );
  }
  return grant.state === "denied";
}

export async function validateTurnApprovalResponses(
  store: SessionStore,
  sessionId: string,
  parts: readonly SessionPart[],
  authorization?: Authorization
): Promise<readonly ValidatedTurnResponse[]> {
  const responses = parts.filter(
    (p): p is Extract<SessionPart, { type: "tool_approval_response" }> =>
      p.type === "tool_approval_response"
  );
  if (responses.length === 0) {
    return [];
  }
  const active = await listActiveMessages(store, sessionId);
  let full: SessionMessage[] | undefined;
  const getFull = async () => {
    full ??= await store.listMessages(sessionId);
    return full;
  };
  const seenApprovalIds = new Set<string>();
  const validated: ValidatedTurnResponse[] = [];
  for (const response of responses) {
    if (seenApprovalIds.has(response.approvalId)) {
      throw new InvalidApprovalResponseError(
        `Duplicate approval response for "${response.approvalId}" in the same turn.`,
        "duplicate_in_turn"
      );
    }
    seenApprovalIds.add(response.approvalId);
    let source: SessionMessage[];
    let alreadyPersisted = false;
    try {
      source = await loadResponseSource(active, response, getFull);
    } catch (error) {
      if (
        !(
          error instanceof InvalidApprovalResponseError &&
          error.reason === "already_responded"
        )
      ) {
        throw error;
      }
      const activeParts = active.flatMap((m) => m.parts);
      if (
        await canRecoverPersistedResponse(authorization, activeParts, response)
      ) {
        source = active;
        alreadyPersisted = true;
      } else {
        const fullMessages = await getFull();
        const fullParts = fullMessages.flatMap((m) => m.parts);
        if (
          !(await canRecoverPersistedResponse(
            authorization,
            fullParts,
            response
          ))
        ) {
          throw error;
        }
        source = fullMessages;
        alreadyPersisted = true;
      }
    }
    const allParts = source.flatMap((m) => m.parts);
    const request = allParts.find(
      (p): p is Extract<SessionPart, { type: "tool_approval_request" }> =>
        p.type === "tool_approval_request" &&
        p.approvalId === response.approvalId
    );
    if (request === undefined) {
      continue;
    }
    const toolCall = allParts.find(
      (p): p is Extract<SessionPart, { type: "tool_call" }> =>
        p.type === "tool_call" && p.toolCallId === request.toolCallId
    );
    validated.push({ alreadyPersisted, request, response, toolCall });
  }
  return validated;
}

export async function settleValidatedTurnResponses(
  authority: ApprovalAuthority,
  sessionId: string,
  validated: readonly ValidatedTurnResponse[]
): Promise<{
  readonly approvedToolCalls: Map<string, ResumedApproval>;
  readonly refusedToolCalls: Map<string, string>;
}> {
  const approvedToolCalls = new Map<string, ResumedApproval>();
  const refusedToolCalls = new Map<string, string>();
  for (const { request, response, toolCall } of validated) {
    await settleSingleTurnResponse(
      authority,
      sessionId,
      response,
      request,
      toolCall,
      approvedToolCalls,
      refusedToolCalls
    );
  }
  return { approvedToolCalls, refusedToolCalls };
}

export async function resolveHarnessApproval(
  settings: ApprovalAuthority,
  sessionId: string,
  approvalId: string,
  resolution: ApprovalResolution
): Promise<void> {
  try {
    await settleApprovalGrant(settings, {
      approvalId,
      requireDeferredLifetime: true,
      resolution,
      sessionId,
    });
  } catch (error) {
    if (error instanceof AuthorizationStateError) {
      throw new Error(`Approval "${approvalId}" already has a response`, {
        cause: error,
      });
    }
    throw error;
  }
}

function isJsonOmittedValue(value: unknown): boolean {
  return (
    value === undefined ||
    typeof value === "function" ||
    typeof value === "symbol"
  );
}

function normalizeForCanonicalJson(
  value: unknown,
  seen: WeakSet<object>
): unknown {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string"
  ) {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value !== "object") {
    return undefined;
  }
  if (seen.has(value)) {
    return value;
  }
  if (
    "toJSON" in value &&
    typeof (value as { toJSON?: unknown }).toJSON === "function"
  ) {
    return normalizeForCanonicalJson(
      (value as { toJSON: () => unknown }).toJSON(),
      seen
    );
  }
  if (Array.isArray(value)) {
    seen.add(value);
    try {
      return value.map((item) =>
        isJsonOmittedValue(item) ? null : normalizeForCanonicalJson(item, seen)
      );
    } finally {
      seen.delete(value);
    }
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return value;
  }
  seen.add(value);
  try {
    const out = Object.create(null) as Record<string, unknown>;
    for (const [key, item] of Object.entries(value)) {
      if (isJsonOmittedValue(item)) {
        continue;
      }
      out[key] = normalizeForCanonicalJson(item, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function canonicalToolInput(value: unknown): string {
  const normalized = normalizeForCanonicalJson(value, new WeakSet());
  if (normalized === undefined) {
    return "undefined";
  }
  return canonicalizeJson(normalized);
}

const toBase64Url = (buffer: ArrayBuffer): string =>
  btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(BASE64_PADDING, "");

export async function fingerprintToolInput(input: unknown): Promise<string> {
  return toBase64Url(
    await crypto.subtle.digest(
      "SHA-256",
      textEncoder.encode(canonicalToolInput(input))
    )
  );
}

export async function signToolApproval(
  secret: string | Uint8Array,
  args: {
    readonly approvalId: string;
    readonly input: unknown;
    readonly toolCallId: string;
    readonly toolName: string;
  }
): Promise<string> {
  const raw =
    typeof secret === "string"
      ? textEncoder.encode(secret)
      : new Uint8Array(secret);
  const key = await crypto.subtle.importKey(
    "raw",
    raw,
    { hash: "SHA-256", name: "HMAC" },
    false,
    ["sign"]
  );
  const inputHash = await fingerprintToolInput(args.input);
  const payload = textEncoder.encode(
    JSON.stringify([
      "ai-sdk-tool-approval-v1",
      args.approvalId,
      args.toolCallId,
      args.toolName,
      inputHash,
    ])
  );
  return toBase64Url(await crypto.subtle.sign("HMAC", key, payload));
}
