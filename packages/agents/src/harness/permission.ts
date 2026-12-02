import type { AccessRequest, Grant } from "@foundry/authorization";
import { AuthorizationStateError, grantId } from "@foundry/authorization";
import type {
  HarnessPermissionCallback,
  HarnessPermissionRequest,
} from "@foundry/core/agents";
import { validateHarnessProfile } from "@foundry/core/agents";
import { withAbort } from "@foundry/lib/abort";
import type { ApprovalResolution } from "../authorization/authorization";
import {
  agentPrincipal,
  agentPrincipalMatcher,
  capabilityToAccessRequest,
  capabilityToScope,
  HOST_APPROVER,
} from "../authorization/authorization";
import type { Capability } from "../authorization/capability";
import type { SessionPart } from "../schema";
import type { AgentApprovalRequest } from "../session/events";
import { listActiveRoleMessages } from "../session/queries";
import { Sessions } from "../session/sessions";
import type { HarnessAuthoritySettings } from "./harness-session";
import { applyHarnessProfile } from "./permission-profile";
import { deriveInvocationId } from "./tool-compiler";

const SECRET_VALUE =
  "(?:\"(?:\\\\.|[^\"\\\\])*\"|'(?:\\\\.|[^'\\\\])*'|[^\\s,;'\"`]+)";
const SECRET_FLAG_VALUE =
  "(?:\"(?:\\\\.|[^\"\\\\])*\"|'(?:\\\\.|[^'\\\\])*'|(?!--)[^\\s,;'\"`]+)";
const SECRET_TERM =
  "(?:api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|signing[_-]?key|auth[_-]?key|token|password|passwd|passphrase|secret|credential|credentials|authorization)";
const SECRET_IDENTIFIER = `(?:[A-Za-z0-9_-]*${SECRET_TERM}[A-Za-z0-9_-]*|(?:[A-Za-z0-9_-]+[_-])?key(?:[_-][A-Za-z0-9_-]+)?)`;
const AUTH_HEADER_QUOTED =
  /(["'])(\s*(?:proxy-)?authorization\s*:\s*)(?:\\.|(?!\1)[^\\])*\1/gi;
const AUTH_HEADER_UNQUOTED =
  /(\b(?:proxy-)?authorization\s*:\s*)(?:(?:bearer|basic|digest|token)\s+)?[^\s,;'"`]+/gi;
const AUTH_SCHEME = /\b(Bearer|Basic|Digest)\s+[^\s,;'"`]+/gi;
const URL_CREDENTIALS = /(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi;
const USER_PASSWORD_FLAG =
  /(^|[\s;|&(])(-u|--user)(\s+|=)[^\s:'"`]+:[^\s'"`]+/gi;
const SECRET_FLAG = new RegExp(
  `(^|[\\s;|&(])(--?${SECRET_IDENTIFIER})(\\s+)${SECRET_FLAG_VALUE}`,
  "gi"
);
const SECRET_ASSIGNMENT = new RegExp(
  `(^|[^A-Za-z0-9_])((?:--)?${SECRET_IDENTIFIER})(["']?\\s*[:=]\\s*)${SECRET_VALUE}`,
  "gi"
);
const MAX_SUMMARY = 240;
const MAX_DETAIL = 2000;
const TRUNCATION_MARKER = "… [truncated]";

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

function redactSecrets(text: string): string {
  return text
    .replace(AUTH_HEADER_QUOTED, "$1$2[redacted]$1")
    .replace(AUTH_HEADER_UNQUOTED, "$1[redacted]")
    .replace(AUTH_SCHEME, "$1 [redacted]")
    .replace(URL_CREDENTIALS, "$1[redacted]@")
    .replace(USER_PASSWORD_FLAG, "$1$2$3[redacted]")
    .replace(SECRET_FLAG, "$1$2$3[redacted]")
    .replace(SECRET_ASSIGNMENT, "$1$2$3[redacted]");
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
    HarnessAuthoritySettings,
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
  waitsForApproval: boolean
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
      approvalMode: waitsForApproval ? "live" : "deferred",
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

const MAX_APPLIED_SESSIONS = 256;

export function createHarnessPermission(
  settings: HarnessAuthoritySettings
): HarnessPermissionCallback {
  validateHarnessProfile(settings.profile);
  const waitsForApproval =
    settings.profile.mode === "attended" &&
    settings.profile.unresolved === "ask" &&
    settings.approve !== undefined;
  const appliedSessions = new Map<
    string,
    { readonly pending: Promise<void>; settled: boolean }
  >();

  return async (request) => {
    request.signal.throwIfAborted();
    const authoritySessionId = settings.authoritySessionId ?? request.sessionId;
    let entry = appliedSessions.get(authoritySessionId);
    if (entry === undefined) {
      const created = {
        pending: Promise.resolve(),
        settled: false,
      };
      created.pending = applyHarnessProfile(
        settings.authorization,
        settings.profile,
        {
          agentGeneration: settings.agentGeneration,
          agentId: settings.agentId,
          includeGrants: settings.skipProfileGrants !== true,
          sessionId: authoritySessionId,
        }
      ).then(
        () => {
          created.settled = true;
          evictSettledSessions(appliedSessions, MAX_APPLIED_SESSIONS);
        },
        (error: unknown) => {
          if (appliedSessions.get(authoritySessionId) === created) {
            appliedSessions.delete(authoritySessionId);
          }
          throw error;
        }
      );
      appliedSessions.set(authoritySessionId, created);
      evictSettledSessions(appliedSessions, MAX_APPLIED_SESSIONS);
      entry = created;
    } else {
      appliedSessions.delete(authoritySessionId);
      appliedSessions.set(authoritySessionId, entry);
    }
    await entry.pending;

    const { accessRequest, capability, invocationId, requestedBy } =
      accessRequestFor(settings, request, waitsForApproval);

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
        outcome.permit.release();
        return { behavior: "allow" };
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
    const approval = await recordApprovalRequest(
      settings,
      request,
      capability,
      pendingGrant.id,
      waitsForApproval
    );
    const { approve } = settings;
    if (!(waitsForApproval && approve)) {
      return {
        behavior: "deny",
        message: `Needs approval: ${request.toolName}. The request was recorded for a future run.`,
      };
    }

    return await resolveLiveHarnessApproval(
      settings,
      approve,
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

async function resolveLiveHarnessApproval(
  settings: HarnessAuthoritySettings,
  approve: NonNullable<HarnessAuthoritySettings["approve"]>,
  request: HarnessPermissionRequest,
  pendingGrant: Grant,
  approval: AgentApprovalRequest,
  capability: Capability,
  authoritySessionId: string,
  accessRequest: AccessRequest,
  invocationId: string
): Promise<{ behavior: "allow" } | { behavior: "deny"; message: string }> {
  let resolution: ApprovalResolution;
  try {
    resolution = await withAbort(
      approve({
        ...approval,
        input: request.input,
        inputSummary: summarizeHarnessInput(request.input),
        sessionId: request.sessionId,
        signal: request.signal,
        ...(request.title
          ? { title: redactHarnessSummary(request.title) }
          : {}),
        suggestions: request.suggestions,
      }),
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
    throw error;
  }

  await applyGrantResolution(
    settings,
    pendingGrant,
    capability,
    request.sessionId,
    authoritySessionId,
    resolution
  );

  if (!resolution.approved) {
    return {
      behavior: "deny",
      message: resolution.reason ?? "Denied by approver.",
    };
  }

  request.signal.throwIfAborted();
  const retry = await settings.authorization.authorize(
    accessRequest,
    invocationId,
    { idempotent: true, openPending: false, signal: request.signal }
  );
  if (retry.kind === "permitted") {
    retry.permit.release();
    return { behavior: "allow" };
  }
  return {
    behavior: "deny",
    message:
      retry.kind === "denied"
        ? retry.reason
        : "Approval required but not yet resolved.",
  };
}

async function recordApprovalRequest(
  settings: HarnessAuthoritySettings,
  request: HarnessPermissionRequest,
  capability: Capability,
  approvalId: string,
  waitsForApproval: boolean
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
  await new Sessions({ store: settings.store }).appendMessage({
    parts: [
      {
        activityId: approval.activityId,
        agentGeneration: settings.agentGeneration,
        agentId: settings.agentId,
        approvalId: approval.approvalId,
        approvalMode: waitsForApproval ? "live" : "deferred",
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
  await settings.onApprovalRequest?.({
    ...approval,
    approvalMode: waitsForApproval ? "live" : "deferred",
    sessionId: request.sessionId,
  });
  return approval;
}

async function applyGrantResolution(
  settings: Pick<HarnessAuthoritySettings, "authorization" | "store">,
  grant: Grant,
  capability: Capability,
  sessionId: string,
  authoritySessionId: string,
  resolution: ApprovalResolution
): Promise<void> {
  const approver = resolution.approver ?? HOST_APPROVER;
  const lifetime = resolution.lifetime ?? "once";
  if (resolution.approved) {
    await settings.authorization.approve(grant.id, {
      approver,
      ...(resolution.reason === undefined ? {} : { reason: resolution.reason }),
      rootAuthority: true,
      usesRemaining: 1,
    });
    if (lifetime === "session" || lifetime === "persistent") {
      await settings.authorization.grant({
        canDelegate: true,
        holder: grant.holder,
        issuanceKey: `approval:${grant.id}:${lifetime}`,
        issuer: approver,
        ...(resolution.reason === undefined
          ? {}
          : { reason: resolution.reason }),
        requestedBy: grant.requestedBy,
        scope: capabilityToScope(capability),
        ...(lifetime === "session" ? { sessionId: authoritySessionId } : {}),
      });
    }
  } else {
    await settings.authorization.deny(grant.id, {
      approver,
      reason: resolution.reason ?? "Denied by approver.",
    });
  }

  await new Sessions({ store: settings.store }).appendMessage({
    parts: [
      {
        approvalId: grant.id,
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

function capabilityFromGrantOrHistory(
  grant: Grant,
  part?: Extract<SessionPart, { type: "tool_approval_request" }>
): Capability {
  if (part !== undefined) {
    return part.capability;
  }
  const fallbackTool =
    grant.scope.target.kind === "exact" ? grant.scope.target.value : "unknown";
  const toolName =
    typeof grant.requestedBy.attributes?.toolName === "string"
      ? grant.requestedBy.attributes.toolName
      : fallbackTool;
  const toolSource =
    typeof grant.requestedBy.attributes?.toolSource === "string"
      ? (grant.requestedBy.attributes.toolSource as
          | "harness"
          | "builtin"
          | "declared"
          | "skill"
          | "mcp"
          | "mesh"
          | "module")
      : "harness";
  return {
    kind: "tool.call",
    source: toolSource,
    tool: toolName,
  };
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
  const history = await listActiveRoleMessages(
    settings.store,
    sessionId,
    "system"
  );
  const part = history
    .flatMap((message) => message.parts)
    .find(
      (
        value
      ): value is Extract<SessionPart, { type: "tool_approval_request" }> =>
        value.type === "tool_approval_request" &&
        value.approvalId === approvalId
    );
  const capability = capabilityFromGrantOrHistory(grant, part);
  if (
    capability.kind !== "tool.call" ||
    (capability.source !== "harness" && capability.source !== "builtin")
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
      capability,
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

function evictSettledSessions(
  cache: Map<string, { readonly pending: Promise<void>; settled: boolean }>,
  limit: number
): void {
  if (cache.size <= limit) {
    return;
  }
  for (const [key, value] of cache) {
    if (cache.size <= limit) {
      break;
    }
    if (value.settled) {
      cache.delete(key);
    }
  }
}
