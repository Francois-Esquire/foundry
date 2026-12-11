import type {
  AccessRequest,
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
import type {
  HarnessPermissionCallback,
  HarnessPermissionRequest,
  HarnessPermissionResult,
} from "@foundry/core/agents";
import { withAbort } from "@foundry/lib/abort";
import type {
  ApprovalLifetime,
  ApprovalResolution,
} from "../authorization/authorization";
import {
  agentPrincipal,
  agentPrincipalMatcher,
  capabilityToAccessRequest,
  capabilityToScope,
  HOST_APPROVER,
} from "../authorization/authorization";
import type { Capability, ToolSource } from "../authorization/capability";
import type { AgentApprovalRequest } from "../session/events";
import { Sessions } from "../session/sessions";
import type { SessionStore } from "../store";
import type { HarnessAuthoritySettings } from "./harness-session";
import { createProfileReconciler } from "./permission-profile";
import { redactSecrets } from "./redact";
import { deriveInvocationId } from "./tool-compiler";

const MAX_SUMMARY = 240;
const MAX_DETAIL = 2000;
const TRUNCATION_MARKER = "… [truncated]";

export interface ApprovalContext extends AgentApprovalRequest {
  readonly accessRequest: AccessRequest;
  readonly inputSummary: string;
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
  | {
      readonly decision: "defer";
      readonly reason?: string;
    };

export type ApprovalHook = (
  context: ApprovalContext
) => ApprovalHookResult | Promise<ApprovalHookResult>;

export function composeApprovalHooks(
  ...hooks: readonly (ApprovalHook | undefined)[]
): ApprovalHook {
  const active = hooks.filter(
    (hook): hook is ApprovalHook => hook !== undefined
  );
  return async (context) => {
    let deferredReason: string | undefined;
    for (const hook of active) {
      context.signal.throwIfAborted();
      const result = await hook(context);
      if (result.decision !== "defer") {
        return result;
      }
      if (result.reason !== undefined) {
        deferredReason = result.reason;
      }
    }
    return deferredReason === undefined
      ? { decision: "defer" }
      : { decision: "defer", reason: deferredReason };
  };
}

export type HarnessPermissionSettings = Omit<
  HarnessAuthoritySettings,
  "store"
> & {
  store?: SessionStore;
};

export function summarizeHarnessInput(input: unknown): string {
  if (typeof input === "string") {
    return `[string: ${input.length} characters]`;
  }
  if (!input || typeof input !== "object") {
    return `[${input === null ? "null" : typeof input}]`;
  }
  if (Array.isArray(input)) {
    return `[array: ${input.length} items]`;
  }
  const keys = Object.keys(input)
    .slice(0, 12)
    .map((key) => key.slice(0, 40));
  return redactHarnessSummary(`fields: ${keys.join(", ")}`);
}

function assertMaxLength(maxLength: number): void {
  if (
    maxLength !== Number.POSITIVE_INFINITY &&
    (!Number.isSafeInteger(maxLength) || maxLength < 1)
  ) {
    throw new Error(
      "Harness summary length must be a positive safe integer or Infinity."
    );
  }
}

export function redactHarnessSummary(
  summary: string,
  maxLength = MAX_SUMMARY
): string {
  assertMaxLength(maxLength);
  return redactSecrets(summary).slice(0, maxLength);
}

export function redactHarnessDetail(
  detail: string,
  maxLength = MAX_DETAIL
): string {
  assertMaxLength(maxLength);
  const redacted = redactSecrets(detail);
  if (redacted.length <= maxLength) {
    return redacted;
  }
  if (maxLength <= TRUNCATION_MARKER.length) {
    return TRUNCATION_MARKER.slice(0, maxLength);
  }
  return `${redacted.slice(0, maxLength - TRUNCATION_MARKER.length)}${TRUNCATION_MARKER}`;
}

function defaultDeferredMessage(toolName: string): string {
  return `Needs approval: ${toolName}. The request was recorded for a future run.`;
}

function capabilityFor(
  request: Pick<HarnessPermissionRequest, "capability" | "source" | "toolName">
): Capability {
  return (
    request.capability ?? {
      kind: "tool.call",
      source: request.source ?? "harness",
      tool: request.toolName,
    }
  );
}

function accessRequestFor(
  settings: Pick<
    HarnessPermissionSettings,
    "agentGeneration" | "agentId" | "authoritySessionId" | "principalAttributes"
  >,
  request: Pick<
    HarnessPermissionRequest,
    | "activityId"
    | "capability"
    | "input"
    | "sessionId"
    | "source"
    | "toolCallId"
    | "toolName"
  >,
  approvalMode: "live" | "deferred"
): {
  readonly accessRequest: AccessRequest;
  readonly capability: Capability;
  readonly invocationId: string;
  readonly requestedBy: ReturnType<typeof agentPrincipal>;
} {
  const capability = capabilityFor(request);
  const authoritySessionId = settings.authoritySessionId ?? request.sessionId;
  const invocationId = deriveInvocationId(
    {
      agentGeneration: settings.agentGeneration,
      agentId: settings.agentId,
      sessionId: request.sessionId,
    },
    request.toolCallId
  );
  const accessRequest = capabilityToAccessRequest({
    agentGeneration: settings.agentGeneration,
    agentId: settings.agentId,
    capability,
    input: request.input,
    invocationId,
    ...(settings.principalAttributes === undefined
      ? {}
      : { principalAttributes: settings.principalAttributes }),
    sessionId: authoritySessionId,
  });
  const requestedBy = agentPrincipal(
    settings.agentId,
    settings.agentGeneration,
    {
      ...settings.principalAttributes,
      agentId: settings.agentId,
      ...(settings.agentGeneration === undefined
        ? {}
        : { agentGeneration: settings.agentGeneration }),
      approvalMode,
      inputSummary: summarizeHarnessInput(request.input),
      recordSessionId: request.sessionId,
      sessionId: authoritySessionId,
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      toolSource: request.source ?? "harness",
      ...(request.activityId === undefined
        ? {}
        : { activityId: request.activityId }),
    }
  );
  return { accessRequest, capability, invocationId, requestedBy };
}

function legacyApproveHook(
  settings: HarnessPermissionSettings,
  approve: NonNullable<HarnessPermissionSettings["approve"]>,
  approval: AgentApprovalRequest
): ApprovalHook {
  return async (context) => {
    await settings.onApprovalRequest?.({
      ...approval,
      approvalMode: "live",
      sessionId: context.sessionId,
    });
    const resolution = await approve({
      ...approval,
      input: context.input,
      inputSummary: context.inputSummary,
      sessionId: context.sessionId,
      signal: context.signal,
      ...(context.title === undefined ? {} : { title: context.title }),
      suggestions: context.suggestions,
    });
    return resolution.approved
      ? {
          ...(resolution.approver === undefined
            ? {}
            : { approver: resolution.approver }),
          decision: "allow",
          ...(resolution.lifetime === undefined
            ? {}
            : { lifetime: resolution.lifetime }),
          ...(resolution.reason === undefined
            ? {}
            : { reason: resolution.reason }),
        }
      : {
          ...(resolution.approver === undefined
            ? {}
            : { approver: resolution.approver }),
          decision: "deny",
          ...(resolution.reason === undefined
            ? {}
            : { reason: resolution.reason }),
        };
  };
}

export function createHarnessPermission(
  settings: HarnessPermissionSettings
): HarnessPermissionCallback {
  const reconcileProfile = createProfileReconciler(settings);
  const legacyLive =
    settings.approve !== undefined &&
    settings.profile.mode === "attended" &&
    settings.profile.unresolved === "ask";
  const initialApprovalMode: "live" | "deferred" =
    settings.approvalHook === undefined && legacyLive ? "live" : "deferred";

  return async (request) => {
    request.signal.throwIfAborted();
    const authoritySessionId = settings.authoritySessionId ?? request.sessionId;
    await reconcileProfile(authoritySessionId);

    const { accessRequest, capability, invocationId, requestedBy } =
      accessRequestFor(settings, request, initialApprovalMode);

    const decision = await settings.authorization.check(accessRequest);
    if (decision.kind === "deny") {
      return { behavior: "deny", message: decision.reason };
    }
    if (decision.kind === "allow") {
      const outcome = await settings.authorization.authorize(
        accessRequest,
        invocationId,
        { idempotent: true, openPending: false, signal: request.signal }
      );
      if (outcome.kind === "permitted") {
        return {
          behavior: "allow",
          release: () => outcome.permit.release(),
          signal: outcome.permit.signal,
        };
      }
      if (outcome.kind === "denied") {
        return { behavior: "deny", message: outcome.reason };
      }
    }

    const pendingGrant = await settings.authorization.request({
      holder: agentPrincipalMatcher(settings.agentId, settings.agentGeneration),
      invocationId,
      requestedBy,
      scope: capabilityToScope(capability),
      sessionId: authoritySessionId,
    });
    const approval = await persistApprovalRequest(
      settings,
      request,
      capability,
      pendingGrant.id,
      initialApprovalMode
    );

    const legacyHook =
      legacyLive && settings.approve !== undefined
        ? legacyApproveHook(settings, settings.approve, approval)
        : undefined;
    const effectiveHook =
      settings.approvalHook && legacyHook
        ? composeApprovalHooks(settings.approvalHook, legacyHook)
        : (settings.approvalHook ?? legacyHook);

    if (effectiveHook === undefined) {
      return await deferApproval(settings, request, approval);
    }

    return await evaluateApprovalHook(
      settings,
      effectiveHook,
      request,
      pendingGrant,
      approval,
      capability,
      authoritySessionId,
      accessRequest,
      invocationId
    );
  };
}

async function deferApproval(
  settings: HarnessPermissionSettings,
  request: HarnessPermissionRequest,
  approval: AgentApprovalRequest,
  reason?: string
): Promise<HarnessPermissionResult> {
  await settings.onApprovalRequest?.({
    ...approval,
    approvalMode: "deferred",
    sessionId: request.sessionId,
  });
  return {
    behavior: "deny",
    deferred: true,
    interrupt: settings.profile.unresolved !== "deny",
    message: reason ?? defaultDeferredMessage(request.toolName),
  };
}

async function evaluateApprovalHook(
  settings: HarnessPermissionSettings,
  hook: ApprovalHook,
  request: HarnessPermissionRequest,
  pendingGrant: Grant,
  approval: AgentApprovalRequest,
  capability: Capability,
  authoritySessionId: string,
  accessRequest: AccessRequest,
  invocationId: string
): Promise<HarnessPermissionResult> {
  const context: ApprovalContext = {
    ...approval,
    accessRequest,
    input: request.input,
    inputSummary: summarizeHarnessInput(request.input),
    sessionId: request.sessionId,
    signal: request.signal,
    source: request.source ?? "harness",
    ...(request.suggestions === undefined
      ? {}
      : { suggestions: request.suggestions }),
    ...(request.title === undefined
      ? {}
      : { title: redactHarnessSummary(request.title) }),
  };

  let hookResult: ApprovalHookResult;
  try {
    hookResult = await withAbort(
      Promise.resolve().then(() => hook(context)),
      request.signal
    );
    request.signal.throwIfAborted();
  } catch (error) {
    await settings.authorization
      .revoke(
        { grantId: pendingGrant.id, kind: "grant" },
        "Live approval cancelled"
      )
      .catch(() => undefined);
    if (request.signal.aborted) {
      throw error;
    }
    return {
      behavior: "deny",
      message: "Approval hook failed.",
    };
  }

  if (hookResult.decision === "defer") {
    return await deferApproval(settings, request, approval, hookResult.reason);
  }

  if (hookResult.decision === "deny") {
    await applyGrantResolution(
      settings,
      pendingGrant,
      pendingGrant.scope,
      request.sessionId,
      authoritySessionId,
      {
        approved: false,
        ...(hookResult.approver === undefined
          ? {}
          : { approver: hookResult.approver }),
        ...(hookResult.reason === undefined
          ? {}
          : { reason: hookResult.reason }),
      }
    );
    return {
      behavior: "deny",
      message: hookResult.reason ?? "Denied by approver.",
    };
  }

  return await settleAllowedHook(
    settings,
    request,
    pendingGrant,
    capability,
    authoritySessionId,
    accessRequest,
    invocationId,
    hookResult
  );
}

async function settleAllowedHook(
  settings: HarnessPermissionSettings,
  request: HarnessPermissionRequest,
  pendingGrant: Grant,
  capability: Capability,
  authoritySessionId: string,
  accessRequest: AccessRequest,
  invocationId: string,
  hookResult: Extract<ApprovalHookResult, { decision: "allow" }>
): Promise<HarnessPermissionResult> {
  const hasUpdatedInput = hookResult.updatedInput !== undefined;
  const effectiveInput = hasUpdatedInput
    ? hookResult.updatedInput
    : request.input;
  const effectiveCapability =
    hasUpdatedInput && request.resolveCapability !== undefined
      ? request.resolveCapability(effectiveInput)
      : capability;
  const effectiveAccessRequest = hasUpdatedInput
    ? capabilityToAccessRequest({
        agentGeneration: settings.agentGeneration,
        agentId: settings.agentId,
        capability: effectiveCapability,
        input: effectiveInput,
        invocationId,
        ...(settings.principalAttributes === undefined
          ? {}
          : { principalAttributes: settings.principalAttributes }),
        sessionId: authoritySessionId,
      })
    : accessRequest;

  if (hasUpdatedInput) {
    const recheck = await settings.authorization.check(effectiveAccessRequest);
    if (recheck.kind === "deny") {
      await applyGrantResolution(
        settings,
        pendingGrant,
        pendingGrant.scope,
        request.sessionId,
        authoritySessionId,
        {
          approved: false,
          ...(hookResult.approver === undefined
            ? {}
            : { approver: hookResult.approver }),
          reason: recheck.reason,
        }
      );
      return {
        behavior: "deny",
        message: recheck.reason,
      };
    }
  }

  const effectiveScope = capabilityToScope(effectiveCapability);
  const resolution = hookResolution(hookResult);
  const grantError = await approveEffectiveGrant({
    authoritySessionId,
    effectiveAccessRequest,
    effectiveScope,
    invocationId,
    pendingGrant,
    resolution,
    sessionId: request.sessionId,
    settings,
  });
  if (grantError !== undefined) {
    return { behavior: "deny", message: grantError };
  }

  request.signal.throwIfAborted();
  const retry = await settings.authorization.authorize(
    effectiveAccessRequest,
    invocationId,
    { idempotent: true, openPending: false, signal: request.signal }
  );
  if (retry.kind === "permitted") {
    return {
      behavior: "allow",
      release: () => retry.permit.release(),
      signal: retry.permit.signal,
      ...(hasUpdatedInput ? { updatedInput: hookResult.updatedInput } : {}),
    };
  }
  return {
    behavior: "deny",
    message:
      retry.kind === "denied"
        ? retry.reason
        : "Approval required but not yet resolved.",
  };
}

function hookResolution(
  hookResult: Extract<ApprovalHookResult, { decision: "allow" }>
): ApprovalResolution {
  return {
    approved: true,
    ...(hookResult.approver === undefined
      ? {}
      : { approver: hookResult.approver }),
    ...(hookResult.lifetime === undefined
      ? {}
      : { lifetime: hookResult.lifetime }),
    ...(hookResult.reason === undefined ? {} : { reason: hookResult.reason }),
  };
}

async function approveEffectiveGrant(args: {
  readonly authoritySessionId: string;
  readonly effectiveAccessRequest: AccessRequest;
  readonly effectiveScope: Scope;
  readonly invocationId: string;
  readonly pendingGrant: Grant;
  readonly resolution: ApprovalResolution;
  readonly sessionId: string;
  readonly settings: HarnessPermissionSettings;
}): Promise<string | undefined> {
  const {
    authoritySessionId,
    effectiveAccessRequest,
    effectiveScope,
    invocationId,
    pendingGrant,
    resolution,
    sessionId,
    settings,
  } = args;
  try {
    if (covers(pendingGrant.scope, effectiveAccessRequest, "allow")) {
      await applyGrantResolution(
        settings,
        pendingGrant,
        pendingGrant.scope,
        sessionId,
        authoritySessionId,
        resolution
      );
      return undefined;
    }
    await settings.authorization.revoke(
      { grantId: pendingGrant.id, kind: "grant" },
      "Approval input updated capability scope."
    );
    const replacement = await settings.authorization.request({
      holder: pendingGrant.holder,
      invocationId,
      requestedBy: pendingGrant.requestedBy,
      scope: effectiveScope,
      sessionId: authoritySessionId,
    });
    await applyGrantResolution(
      settings,
      replacement,
      effectiveScope,
      sessionId,
      authoritySessionId,
      resolution,
      pendingGrant.id
    );
    return undefined;
  } catch (error) {
    if (error instanceof AuthorizationDeniedError) {
      return error.message;
    }
    throw error;
  }
}

async function persistApprovalRequest(
  settings: HarnessPermissionSettings,
  request: HarnessPermissionRequest,
  capability: Capability,
  approvalId: string,
  approvalMode: "live" | "deferred"
): Promise<AgentApprovalRequest> {
  const approval: AgentApprovalRequest = {
    activityId: request.activityId,
    agentGeneration: settings.agentGeneration,
    agentId: settings.agentId,
    approvalId,
    capability,
    input: summarizeHarnessInput(request.input),
    toolCallId: request.toolCallId,
    toolName: request.toolName,
  };
  if (settings.store !== undefined) {
    await new Sessions({ store: settings.store }).appendMessage({
      parts: [
        {
          activityId: approval.activityId,
          agentGeneration: settings.agentGeneration,
          agentId: settings.agentId,
          approvalId: approval.approvalId,
          approvalMode,
          capability: approval.capability,
          input: approval.input,
          name: approval.toolName,
          toolCallId: approval.toolCallId,
          type: "tool_approval_request",
        },
      ],
      role: "system",
      sessionId: request.sessionId,
    });
  }
  return approval;
}

async function applyGrantResolution(
  settings: Pick<HarnessPermissionSettings, "authorization" | "store">,
  grant: Grant,
  scope: Scope,
  sessionId: string,
  authoritySessionId: string,
  resolution: ApprovalResolution,
  recordedApprovalId: string = grant.id
): Promise<void> {
  const approver = resolution.approver ?? HOST_APPROVER;
  const lifetime = resolution.lifetime ?? "once";
  const reasonField =
    resolution.reason === undefined ? {} : { reason: resolution.reason };

  if (resolution.approved) {
    await settings.authorization.approve(grant.id, {
      approver,
      ...reasonField,
      rootAuthority: true,
      usesRemaining: 1,
    });
    if (lifetime === "session" || lifetime === "persistent") {
      await settings.authorization.grant({
        canDelegate: true,
        holder: grant.holder,
        issuanceKey: `approval:${grant.id}:${lifetime}`,
        issuer: approver,
        ...reasonField,
        requestedBy: grant.requestedBy,
        scope,
        ...(lifetime === "session" ? { sessionId: authoritySessionId } : {}),
      });
    }
  } else {
    await settings.authorization.deny(grant.id, {
      approver,
      reason: resolution.reason ?? "Denied by approver.",
    });
  }

  await appendApprovalResponse(
    settings.store,
    sessionId,
    recordedApprovalId,
    resolution,
    lifetime
  );
}

async function appendApprovalResponse(
  store: SessionStore | undefined,
  sessionId: string,
  approvalId: string,
  resolution: ApprovalResolution,
  lifetime: ApprovalLifetime
): Promise<void> {
  if (store === undefined) {
    return;
  }
  await new Sessions({ store }).appendMessage({
    parts: [
      {
        approvalId,
        approved: resolution.approved,
        ...(resolution.approved
          ? { granted: true }
          : { reason: resolution.reason }),
        scope: lifetime === "persistent" ? "always" : "once",
        type: "tool_approval_response",
      },
    ],
    role: "system",
    sessionId,
  });
}

function grantBelongsToAgent(
  grant: Grant,
  agentId: string,
  agentGeneration?: number
): boolean {
  if (grant.holder.kind !== "exact") {
    return false;
  }
  const { principal } = grant.holder;
  if (principal.kind !== "agent" || principal.id !== agentId) {
    return false;
  }
  const expectedVersion =
    agentGeneration === undefined ? undefined : String(agentGeneration);
  return principal.version === expectedVersion;
}

export async function resolveHarnessApproval(
  settings: Pick<
    HarnessAuthoritySettings,
    | "agentGeneration"
    | "agentId"
    | "authoritySessionId"
    | "authorization"
    | "store"
  >,
  sessionId: string,
  approvalId: string,
  resolution: ApprovalResolution
): Promise<void> {
  const grant = await settings.authorization.getGrant(grantId(approvalId));
  if (
    grant === null ||
    !grantBelongsToAgent(grant, settings.agentId, settings.agentGeneration)
  ) {
    throw new Error(
      "Approval does not belong to this harness agent generation."
    );
  }
  if (
    resolution.approved &&
    resolution.lifetime !== "persistent" &&
    resolution.lifetime !== "session"
  ) {
    throw new Error(
      "A deferred harness approval requires a session or persistent grant for the next run."
    );
  }

  try {
    await applyGrantResolution(
      settings,
      grant,
      grant.scope,
      sessionId,
      settings.authoritySessionId ?? grant.sessionId ?? sessionId,
      resolution
    );
  } catch (error) {
    if (error instanceof AuthorizationStateError) {
      throw new Error(`Approval "${approvalId}" already has a response`, {
        cause: error,
      });
    }
    throw error;
  }
}
