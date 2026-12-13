import type { Authorization } from "@foundry/agents/authorization";
import {
  type ApprovalHook,
  assertDriverEnforceable,
  composeApprovalHooks,
  composeTools,
  createDriverSession,
  createHarnessQuestionTool,
  DEFAULT_ALLOWED_SKILL_TOOLS,
  type HarnessActivityEvent,
  type HarnessAuthoritySettings,
  type HarnessPermissionProfile,
  type HarnessQuestionCallback,
  type HarnessSession,
  type HarnessToolEvent,
  type HarnessTurnDriver,
  type ModelRoute,
  type RuntimeMode,
  resolveRuntimeMode,
} from "@foundry/agents/harness";
import type { SessionStore } from "@foundry/agents/store";
import type { ToolSet } from "ai";
import type { RecordObservation } from "~/lib/executions/observations";
import { observedSession } from "~/lib/sandbox/wrapped-session";

export const PLAIN_API_SUPPORTED_RUNTIME_MODES: readonly RuntimeMode[] = [
  "approval-required",
  "auto-accept-edits",
  "full-access",
];

const DEFER_AUTO_APPROVAL_HOOK: ApprovalHook = () => ({ decision: "defer" });

function resolveSessionRuntimeMode(
  requested: RuntimeMode | undefined,
  ceiling: RuntimeMode | undefined,
  supported?: readonly RuntimeMode[]
): RuntimeMode | undefined {
  if (requested === undefined && ceiling === undefined) {
    return undefined;
  }
  return resolveRuntimeMode({
    ...(ceiling === undefined ? {} : { ceiling }),
    ...(requested === undefined ? {} : { requested }),
    ...(supported === undefined ? {} : { supported }),
  });
}

export function withDefaultSkillTools(
  base: HarnessPermissionProfile,
  resolvedRuntimeMode: RuntimeMode | undefined
): HarnessPermissionProfile {
  const disallowed = new Set(base.disallowedTools);
  const allowed = new Set(base.allowedTools);
  let changed = false;
  for (const toolName of DEFAULT_ALLOWED_SKILL_TOOLS) {
    if (!(disallowed.has(toolName) || allowed.has(toolName))) {
      allowed.add(toolName);
      changed = true;
    }
  }
  return {
    ...base,
    ...(changed ? { allowedTools: [...allowed] } : {}),
    ...(resolvedRuntimeMode === undefined
      ? {}
      : { runtimeMode: resolvedRuntimeMode }),
  };
}

function composeSessionApprovalHook(options: {
  readonly autoApprovalHook?: ApprovalHook;
  readonly callerHook?: ApprovalHook;
  readonly nativeAutoReview: boolean;
  readonly requestedRuntimeMode?: RuntimeMode;
}): ApprovalHook | undefined {
  const needsAutoGapFiller =
    options.requestedRuntimeMode === "auto" && !options.nativeAutoReview;
  if (!needsAutoGapFiller) {
    return options.callerHook;
  }
  const autoHook = options.autoApprovalHook ?? DEFER_AUTO_APPROVAL_HOOK;
  return options.callerHook
    ? composeApprovalHooks(options.callerHook, autoHook)
    : autoHook;
}

export function resolveSessionControls(options: {
  readonly autoApprovalHook?: ApprovalHook;
  readonly callerHook?: ApprovalHook;
  readonly ceiling?: RuntimeMode;
  readonly nativeAutoReview: boolean;
  readonly profileForMode: (
    resolvedRuntimeMode: RuntimeMode | undefined
  ) => HarnessPermissionProfile;
  readonly requestedRuntimeMode?: RuntimeMode;
  readonly supportedRuntimeModes?: readonly RuntimeMode[];
}): {
  readonly approvalHook?: ApprovalHook;
  readonly profile: HarnessPermissionProfile;
} {
  const resolvedRuntimeMode = resolveSessionRuntimeMode(
    options.requestedRuntimeMode,
    options.ceiling,
    options.supportedRuntimeModes
  );
  const approvalHook = composeSessionApprovalHook({
    autoApprovalHook: options.autoApprovalHook,
    callerHook: options.callerHook,
    nativeAutoReview: options.nativeAutoReview,
    requestedRuntimeMode: options.requestedRuntimeMode,
  });
  return {
    ...(approvalHook === undefined ? {} : { approvalHook }),
    profile: options.profileForMode(resolvedRuntimeMode),
  };
}

export interface OpenDriverSessionOptions {
  readonly agentId: string;
  readonly approve?: HarnessAuthoritySettings["approve"];
  readonly authoritySessionId?: string;
  readonly authorization: Authorization;
  readonly autoApprovalHook?: ApprovalHook;
  readonly baseTools?: ToolSet;
  readonly callerApprovalHook?: ApprovalHook;
  readonly compaction?: unknown;
  readonly createDriver: () => Promise<HarnessTurnDriver>;
  readonly model: ModelRoute;
  readonly onActivity: (event: HarnessActivityEvent) => void | Promise<void>;
  readonly onApprovalRequest?: HarnessAuthoritySettings["onApprovalRequest"];
  readonly onToolEvent?: (event: HarnessToolEvent) => void;
  readonly parentActivityId?: string;
  readonly principalAttributes?: HarnessAuthoritySettings["principalAttributes"];
  readonly profileForMode: (
    resolvedRuntimeMode: RuntimeMode | undefined
  ) => HarnessPermissionProfile;
  readonly providerInstanceId?: string;
  readonly questionForProfile?: (
    profile: HarnessPermissionProfile
  ) => HarnessQuestionCallback | undefined;
  readonly record?: RecordObservation;
  readonly requestedRuntimeMode?: RuntimeMode;
  readonly runtimeModeCeiling?: RuntimeMode;
  readonly sessionId: string;
  readonly signal: AbortSignal;
  readonly skipProfileGrants?: boolean;
  readonly store: SessionStore;
}

export async function openDriverSession(
  options: OpenDriverSessionOptions
): Promise<HarnessSession> {
  if (options.compaction !== undefined) {
    throw new Error(
      "Native CLI sessions manage their own compaction; compaction settings require a network model."
    );
  }
  if (options.runtimeModeCeiling !== undefined) {
    resolveSessionRuntimeMode(
      options.requestedRuntimeMode,
      options.runtimeModeCeiling
    );
  }
  options.signal.throwIfAborted();
  const driver = await options.createDriver();
  try {
    options.signal.throwIfAborted();
    const capabilities = driver.capabilities as
      | HarnessTurnDriver["capabilities"]
      | undefined;
    const { approvalHook, profile } = resolveSessionControls({
      autoApprovalHook: options.autoApprovalHook,
      callerHook: options.callerApprovalHook,
      ceiling: options.runtimeModeCeiling,
      nativeAutoReview: capabilities?.nativeAutoReview === true,
      profileForMode: options.profileForMode,
      requestedRuntimeMode: options.requestedRuntimeMode,
      supportedRuntimeModes: capabilities?.supportedRuntimeModes,
    });
    const question = options.questionForProfile?.(profile);
    const sessionTools = composeTools(
      options.baseTools,
      capabilities?.nativeQuestions
        ? undefined
        : {
            ask_user: createHarnessQuestionTool({
              ...(question === undefined ? {} : { question }),
              sessionId: options.sessionId,
            }),
          }
    );
    const attachedHostTools = Object.keys(sessionTools);
    const hasCallerApprovalHook = options.callerApprovalHook !== undefined;
    await assertDriverEnforceable(driver, {
      agentId: options.agentId,
      attachedHostTools,
      ...(options.authoritySessionId === undefined
        ? {}
        : { authoritySessionId: options.authoritySessionId }),
      authorization: options.authorization,
      hasCallerApprovalHook,
      ...(options.principalAttributes === undefined
        ? {}
        : { principalAttributes: options.principalAttributes }),
      profile,
      sessionId: options.sessionId,
    });
    const session = createDriverSession(
      {
        agentId: options.agentId,
        ...(approvalHook === undefined ? {} : { approvalHook }),
        ...(options.approve === undefined ? {} : { approve: options.approve }),
        ...(options.authoritySessionId === undefined
          ? {}
          : { authoritySessionId: options.authoritySessionId }),
        authorization: options.authorization,
        hasCallerApprovalHook,
        model: options.model,
        onActivity: options.onActivity,
        ...(options.onApprovalRequest === undefined
          ? {}
          : { onApprovalRequest: options.onApprovalRequest }),
        ...(options.onToolEvent === undefined
          ? {}
          : { onToolEvent: options.onToolEvent }),
        ...(options.parentActivityId === undefined
          ? {}
          : { parentActivityId: options.parentActivityId }),
        ...(options.principalAttributes === undefined
          ? {}
          : { principalAttributes: options.principalAttributes }),
        profile,
        ...(options.providerInstanceId === undefined
          ? {}
          : { providerInstanceId: options.providerInstanceId }),
        ...(question === undefined ? {} : { question }),
        sessionId: options.sessionId,
        ...(options.skipProfileGrants ? { skipProfileGrants: true } : {}),
        store: options.store,
        ...(attachedHostTools.length > 0 ? { tools: sessionTools } : {}),
      },
      driver
    );
    return options.record
      ? observedSession(session, options.record, { tools: false, turns: true })
      : session;
  } catch (error) {
    await driver.close?.().catch(() => undefined);
    throw error;
  }
}
