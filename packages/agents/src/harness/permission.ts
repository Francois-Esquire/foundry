import type {
  AccessRequest,
  Authorization,
  Grant,
  Permit,
} from "@foundry/authorization";
import { AuthorizationDeniedError, covers } from "@foundry/authorization";
import type {
  HarnessPermissionCallback,
  HarnessPermissionRequest,
} from "@foundry/core/agents";
import { validateHarnessProfile } from "@foundry/core/agents";
import { withAbort } from "@foundry/lib/abort";
import { capabilityToScope } from "../authorization/authorization";
import type { Capability } from "../authorization/capability";
import type { SessionStore } from "../store";
import {
  type ApprovalContext,
  type ApprovalHookResult,
  fingerprintToolInput,
  grantBelongsToAgent,
  openApprovalGrant,
  persistApprovalRequest,
  settleApprovalGrant,
} from "./approvals";
import type { HarnessAuthoritySettings } from "./harness-session";
import { applyHarnessProfile } from "./permission-profile";
import { redactHarnessSummary, summarizeHarnessInput } from "./redact";
import {
  authorityAccessRequest,
  deriveInvocationId,
} from "./tool-registration";

export type HarnessPermissionSettings = Omit<
  HarnessAuthoritySettings,
  "store"
> & {
  parentActivityId?: string;
  sessionId?: string;
  store?: SessionStore;
};

export interface CheckpointCall extends HarnessPermissionRequest {
  readonly allowInputRewrite?: boolean;
  readonly needsApproval?: (input: unknown) => boolean | Promise<boolean>;
  readonly pauseOnAsk?: boolean;
}

export type CheckpointOutcome =
  | {
      readonly hasUpdatedInput: boolean;
      readonly kind: "allow";
      readonly permit: Permit;
      readonly updatedInput?: unknown;
    }
  | {
      readonly kind: "ask";
      readonly pendingGrant: Grant;
      readonly reason?: string;
    }
  | {
      readonly deferred?: true;
      readonly interrupt?: boolean;
      readonly kind: "deny";
      readonly reason: string;
    };

export async function authorizeNow(
  authorization: Authorization,
  accessRequest: AccessRequest,
  invocationId: string,
  options?: { readonly idempotent?: boolean; readonly signal?: AbortSignal }
): Promise<
  | { readonly kind: "allow"; readonly permit: Permit }
  | { readonly kind: "ask" }
  | { readonly kind: "deny"; readonly reason: string }
> {
  const outcome = await authorization.authorize(accessRequest, invocationId, {
    ...(options?.idempotent ? { idempotent: true } : {}),
    openPending: false,
    ...(options?.signal === undefined ? {} : { signal: options.signal }),
  });
  if (outcome.kind === "permitted") {
    return { kind: "allow", permit: outcome.permit };
  }
  return outcome.kind === "denied"
    ? { kind: "deny", reason: outcome.reason }
    : { kind: "ask" };
}

const revokeSilently = (
  settings: HarnessPermissionSettings,
  id: Grant["id"],
  reason: string
) =>
  settings.authorization
    .revoke({ grantId: id, kind: "grant" }, reason)
    .catch(() => undefined);

const accessRequestFor = (
  settings: HarnessPermissionSettings,
  call: CheckpointCall,
  capability: Capability,
  input: unknown
): AccessRequest =>
  authorityAccessRequest(settings, {
    capability,
    input,
    sessionId: call.sessionId,
    toolCallId: call.toolCallId,
  });

const openForCall = (
  settings: HarnessPermissionSettings,
  call: CheckpointCall,
  capability: Capability,
  invocationId: string,
  approvalMode?: "live" | "deferred"
) =>
  openApprovalGrant(settings, {
    activityId: call.activityId ?? settings.parentActivityId,
    approvalMode,
    capability,
    input: call.input,
    invocationId,
    sessionId: call.sessionId,
    source: call.source,
    toolCallId: call.toolCallId,
    toolName: call.toolName,
  });

async function resolveUnresolved(
  settings: HarnessPermissionSettings,
  call: CheckpointCall,
  capability: Capability,
  invocationId: string,
  reason?: string
): Promise<CheckpointOutcome> {
  if (call.pauseOnAsk === true && settings.profile.unresolved === "ask") {
    const { grant } = await openForCall(
      settings,
      call,
      capability,
      invocationId
    );
    return {
      kind: "ask",
      pendingGrant: grant,
      ...(reason === undefined ? {} : { reason }),
    };
  }
  const { approval, grant } = await openForCall(
    settings,
    call,
    capability,
    invocationId,
    "deferred"
  );
  try {
    call.signal.throwIfAborted();
    await persistApprovalRequest(
      settings,
      call.sessionId,
      approval,
      "deferred"
    );
    call.signal.throwIfAborted();
    await settings.onApprovalRequest?.({
      ...approval,
      approvalMode: "deferred",
      sessionId: call.sessionId,
    });
    call.signal.throwIfAborted();
  } catch (error) {
    await revokeSilently(
      settings,
      grant.id,
      "Deferred approval publication failed."
    );
    throw error;
  }
  return {
    deferred: true,
    interrupt: settings.profile.unresolved !== "deny",
    kind: "deny",
    reason:
      reason ??
      `Needs approval: ${call.toolName}. The request was recorded for a future run.`,
  };
}

async function isValidInvocationApprovalGrant(
  settings: HarnessPermissionSettings,
  grantId: Grant["id"],
  call: CheckpointCall,
  invocationId: string,
  inputHash: string
): Promise<boolean> {
  const grant = await settings.authorization.getGrant(grantId);
  return (
    grant !== null &&
    grant.invocationId === invocationId &&
    grantBelongsToAgent(grant, settings.agentId, settings.agentGeneration) &&
    grant.requestedBy.attributes?.toolName === call.toolName &&
    grant.requestedBy.attributes?.inputHash === inputHash
  );
}

async function validateImmediatePermit(
  settings: HarnessPermissionSettings,
  call: CheckpointCall,
  capability: Capability,
  invocationId: string,
  permit: Permit,
  expectedInputHash: string | undefined
): Promise<CheckpointOutcome> {
  let validApproval: boolean;
  try {
    validApproval = await isValidInvocationApprovalGrant(
      settings,
      permit.receipt.grantId,
      call,
      invocationId,
      expectedInputHash ?? (await fingerprintToolInput(call.input))
    );
  } catch (error) {
    permit.release();
    throw error;
  }
  if (!validApproval) {
    permit.release();
    return {
      kind: "ask",
      pendingGrant: (
        await openForCall(settings, call, capability, invocationId)
      ).grant,
    };
  }
  return { hasUpdatedInput: false, kind: "allow", permit };
}

export async function acquireCheckpoint(
  settings: HarnessPermissionSettings,
  call: CheckpointCall
): Promise<CheckpointOutcome> {
  call.signal.throwIfAborted();
  const capability: Capability = call.capability ?? {
    kind: "tool.call",
    source: call.source ?? "harness",
    tool: call.toolName,
  };
  const invocationId = deriveInvocationId(
    {
      agentGeneration: settings.agentGeneration,
      agentId: settings.agentId,
      sessionId: call.sessionId,
    },
    call.toolCallId
  );
  const accessRequest = accessRequestFor(
    settings,
    call,
    capability,
    call.input
  );
  const decision = await settings.authorization.check(accessRequest);
  if (decision.kind === "deny") {
    return { kind: "deny", reason: decision.reason };
  }
  const requiresInvocationApproval =
    call.needsApproval !== undefined && (await call.needsApproval(call.input));
  let expectedInputHash: string | undefined;
  if (requiresInvocationApproval) {
    expectedInputHash = await fingerprintToolInput(call.input);
    const matchedInvocation =
      decision.kind === "allow" &&
      (await isValidInvocationApprovalGrant(
        settings,
        decision.grantId,
        call,
        invocationId,
        expectedInputHash
      ));
    if (!matchedInvocation) {
      return {
        kind: "ask",
        pendingGrant: (
          await openForCall(settings, call, capability, invocationId)
        ).grant,
      };
    }
  }
  if (decision.kind === "allow") {
    const immediate = await authorizeNow(
      settings.authorization,
      accessRequest,
      invocationId,
      {
        idempotent: true,
        signal: call.signal,
      }
    );
    if (immediate.kind === "allow") {
      return requiresInvocationApproval
        ? await validateImmediatePermit(
            settings,
            call,
            capability,
            invocationId,
            immediate.permit,
            expectedInputHash
          )
        : {
            hasUpdatedInput: false,
            kind: "allow",
            permit: immediate.permit,
          };
    }
    if (immediate.kind === "deny") {
      return immediate;
    }
  }
  if (settings.approvalHook === undefined) {
    return await resolveUnresolved(settings, call, capability, invocationId);
  }
  return await evaluateHook(
    settings,
    call,
    capability,
    invocationId,
    accessRequest
  );
}

function isValidApprovalHookResult(
  value: unknown
): value is ApprovalHookResult {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const { decision } = value as { readonly decision?: unknown };
  return decision === "allow" || decision === "deny" || decision === "defer";
}

async function evaluateHook(
  settings: HarnessPermissionSettings,
  call: CheckpointCall,
  capability: Capability,
  invocationId: string,
  accessRequest: AccessRequest
): Promise<CheckpointOutcome> {
  const { approval, grant: pendingGrant } = await openForCall(
    settings,
    call,
    capability,
    invocationId,
    "live"
  );
  let persistPromise: Promise<void> | undefined;
  let persistError: unknown;
  const ensureLivePersisted = () => {
    persistPromise ??= persistApprovalRequest(
      settings,
      call.sessionId,
      approval,
      "live"
    ).catch((error: unknown) => {
      persistError = error;
      throw error;
    });
    return persistPromise;
  };
  let publishPromise: Promise<void> | undefined;
  const publishLive = () => {
    publishPromise ??= (async () => {
      await ensureLivePersisted();
      call.signal.throwIfAborted();
      await settings.onApprovalRequest?.({
        ...approval,
        approvalMode: "live",
        sessionId: call.sessionId,
      });
    })();
    return publishPromise;
  };

  let hookResult: ApprovalHookResult;
  try {
    const context: ApprovalContext = {
      ...approval,
      accessRequest: structuredClone(accessRequest),
      input: structuredClone(call.input),
      inputSummary: summarizeHarnessInput(call.input),
      profile: settings.profile,
      publishLive,
      sessionId: call.sessionId,
      signal: call.signal,
      source: call.source ?? "harness",
      ...(call.suggestions === undefined
        ? {}
        : { suggestions: call.suggestions }),
      ...(call.title === undefined
        ? {}
        : { title: redactHarnessSummary(call.title) }),
    };
    const rawResult: unknown = await withAbort(
      Promise.resolve().then(() => settings.approvalHook?.(context)),
      call.signal
    );
    call.signal.throwIfAborted();
    if (!isValidApprovalHookResult(rawResult)) {
      throw new TypeError("Approval hook returned an invalid result.");
    }
    hookResult = rawResult;
  } catch (error) {
    await revokeSilently(settings, pendingGrant.id, "Live approval cancelled");
    if (
      call.signal.aborted ||
      (persistError !== undefined && error === persistError)
    ) {
      throw error;
    }
    return { kind: "deny", reason: "Approval hook failed." };
  }

  if (hookResult.decision === "defer") {
    await settings.authorization.revoke(
      { grantId: pendingGrant.id, kind: "grant" },
      "Approval deferred."
    );
    return await resolveUnresolved(
      settings,
      call,
      capability,
      invocationId,
      hookResult.reason
    );
  }
  try {
    await ensureLivePersisted();
    call.signal.throwIfAborted();
  } catch (error) {
    await revokeSilently(
      settings,
      pendingGrant.id,
      "Approval persistence failed."
    );
    throw error;
  }
  if (hookResult.decision === "deny") {
    await settleApprovalGrant(settings, {
      approvalId: pendingGrant.id,
      grant: pendingGrant,
      resolution: {
        approved: false,
        approver: hookResult.approver,
        reason: hookResult.reason,
      },
      sessionId: call.sessionId,
    });
    return { kind: "deny", reason: hookResult.reason ?? "Denied by approver." };
  }
  return await settleAllowedHook(
    settings,
    call,
    capability,
    invocationId,
    accessRequest,
    pendingGrant,
    hookResult
  );
}

async function resolveUpdatedTarget(
  settings: HarnessPermissionSettings,
  call: CheckpointCall,
  capability: Capability,
  pendingGrant: Grant,
  hookResult: Extract<ApprovalHookResult, { decision: "allow" }>
): Promise<
  | {
      readonly accessRequest: AccessRequest;
      readonly capability: Capability;
      readonly input: unknown;
    }
  | { readonly denied: CheckpointOutcome }
> {
  const fail = async (
    reason: string,
    revokeReason = "Live approval cancelled"
  ) => {
    await revokeSilently(settings, pendingGrant.id, revokeReason);
    return { denied: { kind: "deny" as const, reason } };
  };
  let input: unknown;
  try {
    input = structuredClone(hookResult.updatedInput);
  } catch {
    return await fail("Approval hook failed.");
  }
  if (capability.kind !== "tool.call" && call.resolveCapability === undefined) {
    const reason = "Cannot apply updatedInput without capability resolver.";
    return await fail(reason, reason);
  }
  let nextCapability = capability;
  if (call.resolveCapability !== undefined) {
    try {
      nextCapability = call.resolveCapability(input);
    } catch {
      return await fail("Approval hook failed.");
    }
  }
  const nextAccessRequest = accessRequestFor(
    settings,
    call,
    nextCapability,
    input
  );
  const recheck = await settings.authorization.check(nextAccessRequest);
  if (recheck.kind === "deny") {
    await settleApprovalGrant(settings, {
      approvalId: pendingGrant.id,
      grant: pendingGrant,
      resolution: {
        approved: false,
        approver: hookResult.approver,
        reason: recheck.reason,
      },
      sessionId: call.sessionId,
    });
    return { denied: { kind: "deny", reason: recheck.reason } };
  }
  return {
    accessRequest: nextAccessRequest,
    capability: nextCapability,
    input,
  };
}

async function approveOrReplaceGrant(
  settings: HarnessPermissionSettings,
  call: CheckpointCall,
  capability: Capability,
  invocationId: string,
  accessRequest: AccessRequest,
  pendingGrant: Grant,
  hookResult: Extract<ApprovalHookResult, { decision: "allow" }>
): Promise<string | undefined> {
  let replacementId: Grant["id"] | undefined;
  try {
    let grantToSettle = pendingGrant;
    let scope: ReturnType<typeof capabilityToScope> | undefined;
    if (!covers(pendingGrant.scope, accessRequest, "allow")) {
      scope = capabilityToScope(capability);
      await settings.authorization.revoke(
        { grantId: pendingGrant.id, kind: "grant" },
        "Approval input updated capability scope."
      );
      grantToSettle = await settings.authorization.request({
        holder: pendingGrant.holder,
        invocationId,
        requestedBy: pendingGrant.requestedBy,
        scope,
        sessionId: settings.authoritySessionId ?? call.sessionId,
      });
      replacementId = grantToSettle.id;
    }
    await settleApprovalGrant(settings, {
      approvalId: grantToSettle.id,
      grant: grantToSettle,
      ...(replacementId === undefined
        ? {}
        : { recordedApprovalId: pendingGrant.id, scope }),
      resolution: {
        approved: true,
        approver: hookResult.approver,
        lifetime: hookResult.lifetime,
        reason: hookResult.reason,
      },
      sessionId: call.sessionId,
    });
    return undefined;
  } catch (error) {
    if (replacementId !== undefined) {
      await revokeSilently(
        settings,
        replacementId,
        "Replacement grant approval failed."
      );
    }
    if (error instanceof AuthorizationDeniedError) {
      return error.message;
    }
    throw error;
  }
}

async function settleAllowedHook(
  settings: HarnessPermissionSettings,
  call: CheckpointCall,
  baseCapability: Capability,
  invocationId: string,
  baseAccessRequest: AccessRequest,
  pendingGrant: Grant,
  hookResult: Extract<ApprovalHookResult, { decision: "allow" }>
): Promise<CheckpointOutcome> {
  const hasUpdatedInput = hookResult.updatedInput !== undefined;
  if (hasUpdatedInput && call.allowInputRewrite === false) {
    const reason =
      "Host-executed tools cannot apply approval hook input rewrites.";
    await settleApprovalGrant(settings, {
      approvalId: pendingGrant.id,
      grant: pendingGrant,
      resolution: {
        approved: false,
        approver: hookResult.approver,
        reason,
      },
      sessionId: call.sessionId,
    });
    return { kind: "deny", reason };
  }
  let accessRequest = baseAccessRequest;
  let capability = baseCapability;
  let { input } = call;
  if (hasUpdatedInput) {
    const resolved = await resolveUpdatedTarget(
      settings,
      call,
      baseCapability,
      pendingGrant,
      hookResult
    );
    if ("denied" in resolved) {
      return resolved.denied;
    }
    ({ accessRequest, capability, input } = resolved);
  }

  if (hasUpdatedInput && call.needsApproval !== undefined) {
    let needsAfterUpdate = false;
    try {
      needsAfterUpdate = await call.needsApproval(structuredClone(input));
    } catch (error) {
      await revokeSilently(settings, pendingGrant.id, "Approval hook failed.");
      throw error;
    }
    if (needsAfterUpdate) {
      const reason = "Rewritten tool input requires explicit approval.";
      await settleApprovalGrant(settings, {
        approvalId: pendingGrant.id,
        grant: pendingGrant,
        resolution: {
          approved: false,
          approver: hookResult.approver,
          reason,
        },
        sessionId: call.sessionId,
      });
      return { kind: "deny", reason };
    }
  }

  const grantError = await approveOrReplaceGrant(
    settings,
    call,
    capability,
    invocationId,
    accessRequest,
    pendingGrant,
    hookResult
  );
  if (grantError !== undefined) {
    return { kind: "deny", reason: grantError };
  }

  call.signal.throwIfAborted();
  const retry = await authorizeNow(
    settings.authorization,
    accessRequest,
    invocationId,
    {
      idempotent: true,
      signal: call.signal,
    }
  );
  if (retry.kind !== "allow") {
    return {
      kind: "deny",
      reason:
        retry.kind === "deny"
          ? retry.reason
          : "Approval required but not yet resolved.",
    };
  }
  return {
    hasUpdatedInput,
    kind: "allow",
    permit: retry.permit,
    ...(hasUpdatedInput ? { updatedInput: input } : {}),
  };
}

export function createHarnessPermission(
  settings: HarnessPermissionSettings
): HarnessPermissionCallback {
  validateHarnessProfile(settings.profile);
  let reconciledSessionId: string | undefined;
  let reconciling: Promise<void> | undefined;
  const reconcileOnce = (authoritySessionId: string): Promise<void> => {
    if (reconciledSessionId === authoritySessionId && reconciling) {
      return reconciling;
    }
    reconciledSessionId = authoritySessionId;
    const pending = applyHarnessProfile(
      settings.authorization,
      settings.profile,
      {
        agentGeneration: settings.agentGeneration,
        agentId: settings.agentId,
        includeGrants: settings.skipProfileGrants !== true,
        sessionId: authoritySessionId,
      }
    )
      .then(() => undefined)
      .catch((error: unknown) => {
        if (reconciling === pending) {
          reconciledSessionId = undefined;
          reconciling = undefined;
        }
        throw error;
      });
    reconciling = pending;
    return pending;
  };
  return async (request) => {
    request.signal.throwIfAborted();
    const effectiveSessionId = settings.sessionId ?? request.sessionId;
    await reconcileOnce(settings.authoritySessionId ?? effectiveSessionId);
    const outcome = await acquireCheckpoint(settings, {
      ...request,
      pauseOnAsk: false,
      sessionId: effectiveSessionId,
    });
    if (outcome.kind === "allow") {
      return Object.freeze({
        behavior: "allow",
        release: () => outcome.permit.release(),
        signal: outcome.permit.signal,
        ...(outcome.hasUpdatedInput
          ? { updatedInput: outcome.updatedInput }
          : {}),
      });
    }
    return {
      behavior: "deny",
      ...(outcome.kind === "deny" && outcome.deferred
        ? { deferred: true }
        : {}),
      ...(outcome.kind === "deny" && outcome.interrupt !== undefined
        ? { interrupt: outcome.interrupt }
        : {}),
      message: outcome.reason ?? "Approval required but not yet resolved.",
    };
  };
}
