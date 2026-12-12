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
  createBuiltinCodingHarness,
  createDriverSession,
  createHarnessPermission,
  createHarnessQuestionTool,
  DEFAULT_ALLOWED_SKILL_TOOLS,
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
  type GuestDescriptor,
  type GuestProvisioningMode,
  isCliHarness,
} from "~/lib/managers/cli-harnesses";
import {
  composeSessionApprovalHook,
  guardCodexDriverPolicy,
  PLAIN_API_SUPPORTED_RUNTIME_MODES,
  resolveSessionRuntimeMode,
  withDefaultSkillTools,
} from "~/lib/managers/session-controls";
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

interface GuestDriverInput<Auth = unknown> {
  readonly auth: Auth;
  readonly guest: PreparedGuest;
  readonly settings: SandboxSessionSettings;
}

export type GuestDriver<Auth = unknown> = (
  input: GuestDriverInput<Auth>
) => HarnessTurnDriver | Promise<HarnessTurnDriver>;

type SandboxGuestAuth = <H extends CliHarness>(
  harness: H,
  options: GuestAuthOptions
) => Promise<GuestAuth<H>>;

type SandboxPrepareGuest = (
  container: Container,
  options: {
    readonly auth: unknown;
    readonly guest?: GuestDescriptor<unknown>;
    readonly harness: string;
    readonly provisioning?: GuestProvisioningMode;
    readonly sessionId: string;
    readonly signal: AbortSignal;
  }
) => Promise<PreparedGuest>;

export interface SandboxGuestSetup {
  readonly drivers?: Partial<Readonly<Record<string, GuestDriver>>>;
  readonly guestAuth?: SandboxGuestAuth;
  readonly prepareGuest?: SandboxPrepareGuest;
}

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
  allowLegacySessionBindingFallback?: boolean;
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
  providerInstanceId?: string;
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
  if (
    guestDriver !== undefined ||
    settings.execution?.guest !== undefined ||
    isCliHarness(harness)
  ) {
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
  const resolvedRuntimeMode = resolveSessionRuntimeMode(
    requestedRuntimeMode,
    settings.runtimeModeCeiling,
    PLAIN_API_SUPPORTED_RUNTIME_MODES
  );
  const profile = withDefaultSkillTools(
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

async function resolveDescriptorGuestAuth(
  guest: GuestDescriptor<unknown> & {
    readonly authenticate: (options: GuestAuthOptions) => Promise<unknown>;
  },
  modelId: string,
  options: SandboxSessionOptions,
  execution: Execution,
  signal: AbortSignal
): Promise<unknown> {
  const overridesAccount = Boolean(options.apiKey || options.oauthToken);
  if (!overridesAccount) {
    await execution.assertAccount?.(modelId, { signal });
  }
  const apiKey = overridesAccount ? options.apiKey : execution.apiKey;
  return await guest.authenticate({
    ...options,
    ...(apiKey === undefined ? {} : { apiKey }),
    env: execution.env,
    ...(execution.bin ? { bin: execution.bin } : {}),
    modelId,
  });
}

async function prepareGuestForDriver(
  settings: SandboxSessionSettings,
  harness: string,
  modelId: string
): Promise<{ auth: unknown; guest: PreparedGuest }> {
  const { container, execution, options } = settings;
  const descriptor = execution?.guest;
  if (!isCliHarness(harness) && descriptor === undefined) {
    if (options.oauthToken !== undefined) {
      throw new Error(
        `Sandbox oauthToken override is not supported for harness "${harness}".`
      );
    }
    if (!options.apiKey) {
      await execution?.assertAccount?.(modelId, { signal: settings.signal });
    }
    return {
      auth: {
        apiKey: options.apiKey ?? execution?.apiKey ?? "",
        kind: "apiKey",
      },
      guest: {
        environment: {},
        executable: execution?.bin ?? harness,
      },
    };
  }
  const prepare = settings.prepareGuest;
  if (prepare === undefined) {
    throw new Error(
      `CLI harness "${harness}" requires prepareGuest to be configured.`
    );
  }
  let auth: unknown;
  if (descriptor?.authenticate !== undefined && execution !== undefined) {
    auth = await resolveDescriptorGuestAuth(
      { ...descriptor, authenticate: descriptor.authenticate },
      modelId,
      options,
      execution,
      settings.signal
    );
  } else if (isCliHarness(harness)) {
    const resolveAuth = settings.guestAuth;
    if (resolveAuth === undefined) {
      throw new Error(
        `CLI harness "${harness}" requires guestAuth to be configured.`
      );
    }
    auth = await resolveGuestSessionAuth(
      harness,
      modelId,
      options,
      execution,
      resolveAuth,
      settings.signal
    );
  } else {
    throw new Error(
      `Guest harness "${harness}" requires guest.authenticate to be configured.`
    );
  }
  const guest = await prepare(container, {
    auth,
    ...(descriptor === undefined ? {} : { guest: descriptor }),
    harness,
    ...(descriptor?.provisioning === undefined
      ? {}
      : { provisioning: descriptor.provisioning }),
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

function sandboxProviderInstanceId(
  providerInstanceId: string,
  containerId: string
): string {
  return `sandbox:${encodeURIComponent(containerId)}:${encodeURIComponent(providerInstanceId)}`;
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
  settings.signal.throwIfAborted();
  const driver = await createDriver({
    auth,
    guest,
    settings: { ...settings, modelId },
  });
  try {
    settings.signal.throwIfAborted();
    const resolvedRuntimeMode = resolveSessionRuntimeMode(
      requestedRuntimeMode,
      settings.runtimeModeCeiling,
      driver.capabilities?.supportedRuntimeModes
    );
    const profile = withDefaultSkillTools(
      options.profile ?? SCHEDULED_PROFILE,
      resolvedRuntimeMode
    );
    const approvalHook = composeSessionApprovalHook({
      autoApprovalHook: settings.autoApprovalHook,
      callerHook: approvals.approvalHook,
      nativeAutoReview: driver.capabilities?.nativeAutoReview === true,
      requestedRuntimeMode,
    });
    const enforcedDriver = await guardCodexDriverPolicy(harness, driver, {
      agentId: settings.agentId,
      authorization: options.authority.authorization,
      hasCallerApprovalHook: approvals.approvalHook !== undefined,
      ...(options.authority.principalAttributes === undefined
        ? {}
        : { principalAttributes: options.authority.principalAttributes }),
      profile,
      sessionId: settings.authoritySessionId ?? settings.sessionId,
    });
    const usesHostCodingTools = usesHostCodingToolsFor(harness, execution);
    const delegated = (settings.delegation?.depth ?? 0) > 0;
    return createDriverSession(
      {
        agentId: settings.agentId,
        ...(settings.allowLegacySessionBindingFallback === undefined
          ? {}
          : {
              allowLegacySessionBindingFallback:
                settings.allowLegacySessionBindingFallback,
            }),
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
        providerInstanceId: sandboxProviderInstanceId(
          settings.providerInstanceId ?? settings.provider,
          nativeId
        ),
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
          ...(driver.capabilities?.nativeQuestions
            ? {}
            : { ask_user: askUser }),
        },
      },
      enforcedDriver
    );
  } catch (error) {
    await driver.close?.().catch(() => undefined);
    throw error;
  }
}
