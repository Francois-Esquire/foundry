import type { ObserveTurn } from "@foundry/agents";
import type {
  AgentModel,
  ApprovalHook,
  HarnessActivityEvent,
  HarnessAuthoritySettings,
  HarnessPermissionProfile,
  HarnessSession,
  HarnessTurnDriver,
  RuntimeMode,
} from "@foundry/agents/harness";
import {
  composeApprovalHooks,
  createBuiltinCodingHarness,
  createDriverSession,
  createHarnessPermission,
  createHarnessQuestionTool,
  DEFAULT_ALLOWED_SKILL_TOOLS,
  resolveRuntimeMode,
} from "@foundry/agents/harness";
import type { SessionStore } from "@foundry/agents/store";
import type { Container } from "@foundry/sandbox";
import type { Tool, ToolSet } from "ai";
import type { SandboxAgentOptions } from "~/lib/definitions/types";
import type { RecordObservation } from "~/lib/executions/observations";
import {
  assertSafeContainerEnvironment,
  CLI_HARNESSES,
  type CliHarness,
  type GuestAuth,
  type GuestAuthOptions,
  isCliHarness,
} from "~/lib/managers/cli-harnesses";
import { resolveCompaction } from "~/lib/managers/session-options";
import type { Execution } from "~/lib/providers/plugins";
import { createCodingTools } from "~/lib/sandbox/coding-tools";
import { type DelegationScope, delegationTool } from "~/lib/sandbox/delegate";
import { assertGuestSessionState } from "~/lib/sandbox/session-state";
import { observedSession } from "~/lib/sandbox/wrapped-session";

interface PreparedGuest {
  readonly environment: Readonly<Record<string, string>>;
  readonly executable: string;
}

interface GuestDriverInput {
  readonly auth: GuestAuth;
  readonly guest: PreparedGuest;
  readonly settings: SandboxSessionSettings;
}

export type GuestDriver = (
  input: GuestDriverInput
) => HarnessTurnDriver | Promise<HarnessTurnDriver>;

type SandboxGuestAuth = <H extends CliHarness>(
  harness: H,
  options: GuestAuthOptions
) => Promise<GuestAuth<H>>;

type SandboxPrepareGuest = (
  container: Container,
  options: {
    readonly auth: GuestAuth;
    readonly harness: CliHarness;
    readonly sessionId: string;
    readonly signal: AbortSignal;
  }
) => Promise<PreparedGuest>;

export interface SandboxGuestSetup {
  readonly drivers?: Partial<Readonly<Record<string, GuestDriver>>>;
  readonly guestAuth?: SandboxGuestAuth;
  readonly prepareGuest?: SandboxPrepareGuest;
}

const PLAIN_API_SUPPORTED_RUNTIME_MODES: readonly RuntimeMode[] = [
  "approval-required",
  "auto-accept-edits",
  "full-access",
];

const DEFER_AUTO_APPROVAL_HOOK: ApprovalHook = () => ({ decision: "defer" });

const SCHEDULED_PROFILE: HarnessPermissionProfile = {
  allowedTools: ["Read", "Glob", "Grep", ...DEFAULT_ALLOWED_SKILL_TOOLS],
  disallowedTools: [],
  maxSteps: 20,
  mode: "scheduled",
  unresolved: "deny",
};

const BUILTIN_SCHEDULED_PROFILE: HarnessPermissionProfile = {
  allowedTools: ["read", "glob", "grep", ...DEFAULT_ALLOWED_SKILL_TOOLS],
  disallowedTools: [],
  maxSteps: 30,
  mode: "scheduled",
  unresolved: "deny",
};

export type SandboxAuthority = Pick<
  HarnessAuthoritySettings,
  | "approvalHook"
  | "approve"
  | "authorization"
  | "onApprovalRequest"
  | "principalAttributes"
>;

export interface SandboxSessionOptions extends SandboxAgentOptions {
  readonly authority: SandboxAuthority;
}

interface ChildSessionInfo {
  readonly agentId: string;
  readonly parentSessionId: string;
}

export interface SandboxSessionSettings {
  agentId: string;
  authoritySessionId?: string;
  autoApprovalHook?: ApprovalHook;
  container: Container;
  delegation?: DelegationScope;
  drivers?: Partial<Readonly<Record<string, GuestDriver>>>;
  execution?: Execution;
  guestAuth?: SandboxGuestAuth;
  harness: string;
  hostCwd: string;
  hostToolsForSession?: (sessionId: string) => ToolSet;
  instructions: string;
  model?: AgentModel;
  modelId: string;
  observe?: ObserveTurn;
  onActivity?: (event: HarnessActivityEvent) => void | Promise<void>;
  onChildSession?: (
    sessionId: string,
    session: HarnessSession,
    info: ChildSessionInfo
  ) => HarnessSession;
  options: SandboxSessionOptions;
  parentActivityId?: string;
  prepareGuest?: SandboxPrepareGuest;
  provider: string;
  record?: RecordObservation;
  runtimeModeCeiling?: RuntimeMode;
  sessionId: string;
  signal: AbortSignal;
  store: SessionStore;
  wireModelId?: string;
  write: (value: unknown) => void;
}

interface SessionShared {
  readonly approvals: Pick<
    SandboxAuthority,
    "approvalHook" | "approve" | "onApprovalRequest"
  >;
  readonly askUser: Tool;
  readonly hostTools: ToolSet;
}

function uniqueTools(tools: readonly string[]): readonly string[] {
  return [...new Set(tools)];
}

function effectiveSandboxProfile(
  base: HarnessPermissionProfile,
  resolvedRuntimeMode: RuntimeMode | undefined
): HarnessPermissionProfile {
  return {
    ...base,
    allowedTools: uniqueTools([
      ...DEFAULT_ALLOWED_SKILL_TOOLS,
      ...base.allowedTools,
    ]),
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
  const gapFiller =
    options.requestedRuntimeMode === "auto" && !options.nativeAutoReview
      ? (options.autoApprovalHook ?? DEFER_AUTO_APPROVAL_HOOK)
      : undefined;
  if (gapFiller === undefined) {
    return options.callerHook;
  }
  return options.callerHook === undefined
    ? gapFiller
    : composeApprovalHooks(gapFiller, options.callerHook);
}

export async function createSandboxSession(
  settings: SandboxSessionSettings
): Promise<HarnessSession> {
  const { harness, options } = settings;
  if (!options.sandbox) {
    throw new Error("A sandbox is required.");
  }
  const { authority } = options;
  const shared: SessionShared = {
    approvals: {
      ...(authority.approvalHook
        ? { approvalHook: authority.approvalHook }
        : {}),
      ...(authority.approve ? { approve: authority.approve } : {}),
      async onApprovalRequest(request) {
        settings.write({ request, type: "harness-approval" });
        await authority.onApprovalRequest?.(request);
      },
    },
    askUser: createHarnessQuestionTool({
      question: options.question,
      sessionId: settings.sessionId,
    }),
    hostTools: {
      ...settings.hostToolsForSession?.(settings.sessionId),
      delegate: delegationTool(settings, createSandboxSession),
    },
  };
  const guestDriver = settings.execution?.driver ?? settings.drivers?.[harness];
  if (guestDriver !== undefined || isCliHarness(harness)) {
    const session = await cliSession(settings, harness, guestDriver, shared);
    return settings.record
      ? observedSession(session, settings.record, { tools: false, turns: true })
      : session;
  }
  return builtinSession(settings, shared);
}

function builtinSession(
  settings: SandboxSessionSettings,
  { approvals, askUser, hostTools }: SessionShared
): HarnessSession {
  const { container, model, options } = settings;
  if (!model) {
    throw new Error(
      "A registered network model is required for built-in coding."
    );
  }
  const requestedRuntimeMode =
    options.runtimeMode ?? options.profile?.runtimeMode;
  const resolvedRuntimeMode =
    requestedRuntimeMode === undefined
      ? undefined
      : resolveRuntimeMode({
          ...(settings.runtimeModeCeiling === undefined
            ? {}
            : { ceiling: settings.runtimeModeCeiling }),
          requested: requestedRuntimeMode,
          supported: PLAIN_API_SUPPORTED_RUNTIME_MODES,
        });
  const profile = effectiveSandboxProfile(
    options.profile ?? BUILTIN_SCHEDULED_PROFILE,
    resolvedRuntimeMode
  );
  const approvalHook = composeSessionApprovalHook({
    autoApprovalHook: settings.autoApprovalHook,
    callerHook: approvals.approvalHook,
    nativeAutoReview: false,
    requestedRuntimeMode,
  });
  const { authorization, principalAttributes } = options.authority;
  const delegated = (settings.delegation?.depth ?? 0) > 0;
  const permission = createHarnessPermission({
    agentId: settings.agentId,
    ...(settings.authoritySessionId === undefined
      ? {}
      : { authoritySessionId: settings.authoritySessionId }),
    authorization,
    ...(principalAttributes === undefined ? {} : { principalAttributes }),
    profile,
    ...(delegated ? { skipProfileGrants: true } : {}),
    store: settings.store,
    ...approvals,
    ...(approvalHook === undefined ? {} : { approvalHook }),
  });
  return createBuiltinCodingHarness(
    {
      agentId: settings.agentId,
      ...(settings.authoritySessionId === undefined
        ? {}
        : { authoritySessionId: settings.authoritySessionId }),
      authorization,
      compaction: resolveCompaction(options.compaction ?? true, model),
      instructions: settings.instructions,
      maxSteps: profile.maxSteps,
      model,
      ...(settings.observe ? { observe: settings.observe } : {}),
      permission: (request) =>
        permission({
          ...request,
          activityId: request.activityId ?? settings.parentActivityId,
        }),
      sessionId: settings.sessionId,
      store: settings.store,
      tools: {
        ...hostTools,
        ...createCodingTools(container),
        ask_user: askUser,
      },
    },
    { sessionId: settings.sessionId }
  );
}

async function resolveGuestSessionAuth<H extends CliHarness>(
  harness: H,
  modelId: string,
  options: SandboxSessionOptions,
  execution: Execution | undefined,
  resolveAuth: SandboxGuestAuth,
  signal: AbortSignal
): Promise<GuestAuth<H>> {
  const overridesAccount = Boolean(
    options.apiKey || (harness === "claude-code" && options.oauthToken)
  );
  if (!overridesAccount) {
    await execution?.assertAccount?.(modelId, { signal });
  }
  const apiKey = overridesAccount ? options.apiKey : execution?.apiKey;
  return await resolveAuth(harness, {
    ...options,
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(execution ? { env: execution.env } : {}),
    ...(execution?.bin ? { bin: execution.bin } : {}),
    modelId,
  });
}

async function prepareGuestForDriver(
  settings: SandboxSessionSettings,
  harness: string,
  modelId: string
): Promise<{ auth: GuestAuth; guest: PreparedGuest }> {
  const { container, execution, options } = settings;
  if (!isCliHarness(harness)) {
    if (!options.apiKey) {
      await execution?.assertAccount?.(modelId, { signal: settings.signal });
    }
    return {
      auth: {
        apiKey: options.apiKey ?? execution?.apiKey ?? "",
        kind: "apiKey",
      },
      guest: {
        environment: execution?.env ?? {},
        executable: execution?.bin ?? harness,
      },
    };
  }
  const resolveAuth = settings.guestAuth;
  if (resolveAuth === undefined) {
    throw new Error(
      `CLI harness "${harness}" requires guestAuth to be configured.`
    );
  }
  const prepare = settings.prepareGuest;
  if (prepare === undefined) {
    throw new Error(
      `CLI harness "${harness}" requires prepareGuest to be configured.`
    );
  }
  const auth = await resolveGuestSessionAuth(
    harness,
    modelId,
    options,
    execution,
    resolveAuth,
    settings.signal
  );
  const guest = await prepare(container, {
    auth,
    harness,
    sessionId: settings.sessionId,
    signal: settings.signal,
  });
  return { auth, guest };
}

function usesHostCodingToolsFor(
  harness: string,
  execution: Execution | undefined
): boolean {
  if (execution?.guest?.usesHostCodingTools !== undefined) {
    return execution.guest.usesHostCodingTools;
  }
  return isCliHarness(harness)
    ? (CLI_HARNESSES[harness].usesHostCodingTools ?? false)
    : false;
}

function resolveSessionRuntimeMode(
  requested: RuntimeMode | undefined,
  ceiling: RuntimeMode | undefined,
  supported?: readonly RuntimeMode[]
): RuntimeMode | undefined {
  if (requested === undefined) {
    return undefined;
  }
  return resolveRuntimeMode({
    ...(ceiling === undefined ? {} : { ceiling }),
    requested,
    ...(supported === undefined ? {} : { supported }),
  });
}

async function cliSession(
  settings: SandboxSessionSettings,
  harness: string,
  createDriver: GuestDriver | undefined,
  { approvals, askUser, hostTools }: SessionShared
): Promise<HarnessSession> {
  const { container, execution, options } = settings;
  if (options.compaction !== undefined) {
    throw new Error(
      "Native CLI sessions manage their own compaction; compaction settings require a network model."
    );
  }
  const requestedRuntimeMode =
    options.runtimeMode ?? options.profile?.runtimeMode;
  if (settings.runtimeModeCeiling !== undefined) {
    resolveSessionRuntimeMode(
      requestedRuntimeMode,
      settings.runtimeModeCeiling
    );
  }
  assertSafeContainerEnvironment(harness, container.env, execution?.guest);
  const { nativeId } = container.row;
  if (!nativeId) {
    throw new Error("Sandbox has no active guest instance.");
  }
  await assertGuestSessionState(
    settings.store,
    settings.sessionId,
    harness,
    nativeId
  );
  if (createDriver === undefined) {
    throw new Error(
      `CLI harness "${harness}" requires a guest driver to be configured.`
    );
  }
  const modelId = settings.wireModelId ?? settings.modelId;
  const { auth, guest } = await prepareGuestForDriver(
    settings,
    harness,
    modelId
  );
  const driver = await createDriver({
    auth,
    guest,
    settings: { ...settings, modelId },
  });
  const resolvedRuntimeMode = resolveSessionRuntimeMode(
    requestedRuntimeMode,
    settings.runtimeModeCeiling,
    driver.capabilities?.supportedRuntimeModes
  );
  const profile = effectiveSandboxProfile(
    options.profile ?? SCHEDULED_PROFILE,
    resolvedRuntimeMode
  );
  const approvalHook = composeSessionApprovalHook({
    autoApprovalHook: settings.autoApprovalHook,
    callerHook: approvals.approvalHook,
    nativeAutoReview: driver.capabilities?.nativeAutoReview === true,
    requestedRuntimeMode,
  });
  const usesHostCodingTools = usesHostCodingToolsFor(harness, execution);
  const delegated = (settings.delegation?.depth ?? 0) > 0;
  try {
    return createDriverSession(
      {
        agentId: settings.agentId,
        ...(settings.authoritySessionId === undefined
          ? {}
          : { authoritySessionId: settings.authoritySessionId }),
        authorization: options.authority.authorization,
        model: {
          harness,
          id: settings.modelId,
          provider: settings.provider,
        },
        parentActivityId: settings.parentActivityId,
        ...(options.authority.principalAttributes === undefined
          ? {}
          : { principalAttributes: options.authority.principalAttributes }),
        profile,
        sessionId: settings.sessionId,
        ...(delegated ? { skipProfileGrants: true } : {}),
        store: settings.store,
        ...approvals,
        ...(approvalHook === undefined ? {} : { approvalHook }),
        onActivity: async (event) => {
          settings.write({ event, type: "harness-activity" });
          await settings.onActivity?.(event);
        },
        onToolEvent: (event) => settings.write({ event, type: "harness-tool" }),
        question: options.question,
        tools: {
          ...hostTools,
          ...(usesHostCodingTools ? createCodingTools(container) : {}),
          ask_user: askUser,
        },
      },
      driver
    );
  } catch (error) {
    await driver.close?.().catch(() => undefined);
    throw error;
  }
}
