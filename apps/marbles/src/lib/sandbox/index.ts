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
  createHarnessQuestionTool,
  DEFAULT_ALLOWED_SKILL_TOOLS,
} from "@foundry/agents/harness";
import { NativeSessionBindings } from "@foundry/agents/session";
import type { SessionStore } from "@foundry/agents/store";
import type { Container } from "@foundry/sandbox";
import type { ToolSet } from "ai";
import type { SandboxAgentOptions } from "~/lib/definitions/types";
import type { RecordObservation } from "~/lib/executions/observations";
import {
  assertSafeContainerEnvironment,
  CLI_HARNESSES,
  type GuestDescriptor,
  type GuestProvisioningMode,
  isCliHarness,
} from "~/lib/managers/cli-harnesses";
import {
  requestedRuntimeModeOf,
  resolvePermissionProfile,
} from "~/lib/managers/permission-profiles";
import {
  openDriverSession,
  PLAIN_API_SUPPORTED_RUNTIME_MODES,
  resolveSessionControls,
  withDefaultSkillTools,
} from "~/lib/managers/session-controls";
import { resolveCompaction } from "~/lib/managers/session-options";
import type { Execution } from "~/lib/providers/plugins";
import { createCodingTools } from "~/lib/sandbox/coding-tools";
import { type DelegationScope, delegationTool } from "~/lib/sandbox/delegate";
import { assertGuestSessionState } from "~/lib/sandbox/session-state";

export interface PreparedGuest {
  readonly environment: Readonly<Record<string, string>>;
  readonly executable: string;
}

export interface GuestDriverInput<Auth = unknown> {
  readonly auth: Auth;
  readonly guest: PreparedGuest;
  readonly settings: SandboxSessionSettings;
}

export type GuestDriver<Auth = unknown> = {
  handle(
    input: GuestDriverInput<Auth>
  ): HarnessTurnDriver | Promise<HarnessTurnDriver>;
}["handle"];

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
  readonly guests?: Partial<Readonly<Record<string, GuestDescriptor<unknown>>>>;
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
  "approvalHook" | "authorization" | "onApprovalRequest" | "principalAttributes"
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
  ensureSession?: () => Promise<void>;
  execution?: Execution;
  explicitSkills?: boolean;
  guests?: Partial<Readonly<Record<string, GuestDescriptor<unknown>>>>;
  harness: string;
  hostCwd: string;
  hostToolsForSession?: (sessionId: string) => ToolSet;
  instructions: string;
  interactiveApprovalHook?: ApprovalHook;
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
  resolvedProfile?:
    | HarnessPermissionProfile
    | (() => HarnessPermissionProfile | undefined);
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
    "approvalHook" | "onApprovalRequest"
  >;
  readonly hostTools: ToolSet;
}

function resolveGuestDescriptor(
  harness: string,
  settings: Pick<SandboxSessionSettings, "execution" | "guests">
): GuestDescriptor<unknown> | undefined {
  return (
    settings.guests?.[harness] ??
    (isCliHarness(harness)
      ? (CLI_HARNESSES[harness] as GuestDescriptor<unknown>)
      : settings.execution?.guest)
  );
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
      async onApprovalRequest(request) {
        settings.write({ request, type: "harness-approval" });
        await authority.onApprovalRequest?.(request);
      },
    },
    hostTools: {
      ...settings.hostToolsForSession?.(settings.sessionId),
    },
  };
  const guestDriver = settings.execution?.driver ?? settings.drivers?.[harness];
  const descriptor = resolveGuestDescriptor(harness, settings);
  if (guestDriver !== undefined || descriptor !== undefined) {
    return await cliSession(settings, harness, guestDriver, descriptor, shared);
  }
  return builtinSession(settings, shared);
}

function builtinSession(
  settings: SandboxSessionSettings,
  { approvals, hostTools }: SessionShared
): HarnessSession {
  const { container, model, options } = settings;
  if (!model) {
    throw new Error(
      "A registered network model is required for built-in coding."
    );
  }
  const requestedRuntimeMode =
    options.runtimeMode ?? requestedRuntimeModeOf(options.profile);
  const { approvalHook, profile } = resolveSessionControls({
    autoApprovalHook: settings.autoApprovalHook,
    callerHook: approvals.approvalHook,
    ceiling: settings.runtimeModeCeiling,
    interactiveHook: settings.interactiveApprovalHook,
    nativeAutoReview: false,
    profileForMode: (mode) =>
      withDefaultSkillTools(
        options.profile === undefined
          ? BUILTIN_SCHEDULED_PROFILE
          : resolvePermissionProfile(options.profile, {
              base: BUILTIN_SCHEDULED_PROFILE,
              harness: "builtin",
              ...(requestedRuntimeMode === undefined
                ? {}
                : { requestedRuntimeMode }),
              ...(mode === undefined ? {} : { runtimeMode: mode }),
            }),
        mode
      ),
    requestedRuntimeMode,
    supportedRuntimeModes: PLAIN_API_SUPPORTED_RUNTIME_MODES,
  });
  const { authorization, principalAttributes } = options.authority;
  const delegated = (settings.delegation?.depth ?? 0) > 0;
  return createBuiltinCodingHarness(
    {
      agentId: settings.agentId,
      ...(approvalHook === undefined ? {} : { approvalHook }),
      ...(settings.authoritySessionId === undefined
        ? {}
        : { authoritySessionId: settings.authoritySessionId }),
      authorization,
      compaction: resolveCompaction(options.compaction ?? true, model),
      instructions: settings.instructions,
      maxSteps: profile.maxSteps,
      model,
      ...(settings.observe ? { observe: settings.observe } : {}),
      ...(approvals.onApprovalRequest === undefined
        ? {}
        : { onApprovalRequest: approvals.onApprovalRequest }),
      ...(settings.parentActivityId === undefined
        ? {}
        : { parentActivityId: settings.parentActivityId }),
      ...(principalAttributes === undefined ? {} : { principalAttributes }),
      profile,
      sessionId: settings.sessionId,
      ...(delegated ? { skipProfileGrants: true } : {}),
      store: settings.store,
      tools: {
        ...hostTools,
        ...createCodingTools(container),
        ask_user: createHarnessQuestionTool({
          question: options.question,
          sessionId: settings.sessionId,
        }),
        delegate: delegationTool(
          { ...settings, resolvedProfile: profile },
          createSandboxSession
        ),
      },
    },
    { sessionId: settings.sessionId }
  );
}

async function resolveGuestAuth(
  descriptor: GuestDescriptor<unknown>,
  modelId: string,
  options: SandboxSessionOptions,
  execution: Execution | undefined,
  signal: AbortSignal
): Promise<unknown> {
  if (descriptor.authenticate === undefined) {
    throw new Error(
      "Guest harness requires guest.authenticate to be configured."
    );
  }
  const overridesAccount = Boolean(
    options.apiKey || (!descriptor.ignoresOauthToken && options.oauthToken)
  );
  if (!overridesAccount) {
    await execution?.assertAccount?.(modelId, { signal });
  }
  const apiKey = overridesAccount ? options.apiKey : execution?.apiKey;
  return await descriptor.authenticate({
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
  descriptor: GuestDescriptor<unknown> | undefined,
  modelId: string
): Promise<{ auth: unknown; guest: PreparedGuest }> {
  const { container, execution, options } = settings;
  if (descriptor === undefined) {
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
  if (descriptor.authenticate === undefined) {
    throw new Error(
      `Guest harness "${harness}" requires guest.authenticate to be configured.`
    );
  }
  const auth = await resolveGuestAuth(
    descriptor,
    modelId,
    options,
    execution,
    settings.signal
  );
  const guest = await prepare(container, {
    auth,
    ...(isCliHarness(harness) ? {} : { guest: descriptor }),
    harness,
    sessionId: settings.sessionId,
    signal: settings.signal,
  });
  return { auth, guest };
}

async function cliSession(
  settings: SandboxSessionSettings,
  harness: string,
  createDriver: GuestDriver | undefined,
  descriptor: GuestDescriptor<unknown> | undefined,
  { approvals, hostTools }: SessionShared
): Promise<HarnessSession> {
  const { container, options } = settings;
  const requestedRuntimeMode =
    options.runtimeMode ?? requestedRuntimeModeOf(options.profile);
  const usesHostCodingTools =
    (isCliHarness(harness)
      ? CLI_HARNESSES[harness].usesHostCodingTools
      : descriptor?.usesHostCodingTools) ?? false;
  const nativeId = container.row?.nativeId;
  let resolvedProfile: HarnessPermissionProfile | undefined;

  const session = await openDriverSession({
    agentId: settings.agentId,
    ...(settings.authoritySessionId === undefined
      ? {}
      : { authoritySessionId: settings.authoritySessionId }),
    authorization: options.authority.authorization,
    ...(settings.autoApprovalHook === undefined
      ? {}
      : { autoApprovalHook: settings.autoApprovalHook }),
    baseTools: {
      ...hostTools,
      ...(usesHostCodingTools ? createCodingTools(container) : {}),
      delegate: delegationTool(
        { ...settings, resolvedProfile: () => resolvedProfile },
        createSandboxSession
      ),
    },
    ...(approvals.approvalHook === undefined
      ? {}
      : { callerApprovalHook: approvals.approvalHook }),
    compaction: options.compaction,
    ...(settings.interactiveApprovalHook === undefined
      ? {}
      : { interactiveApprovalHook: settings.interactiveApprovalHook }),
    createDriver: async () => {
      const reserved = [
        ...(settings.execution?.guest?.reservedEnvironment ?? []),
        ...(descriptor?.reservedEnvironment ?? []),
      ];
      assertSafeContainerEnvironment(
        harness,
        container.env,
        reserved.length > 0 ? { reservedEnvironment: reserved } : undefined
      );
      if (!nativeId) {
        throw new Error("Sandbox has no active guest instance.");
      }
      await assertGuestSessionState(
        settings.store,
        settings.sessionId,
        harness,
        nativeId,
        { dryRun: true }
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
        descriptor,
        modelId
      );
      settings.signal.throwIfAborted();
      return await createDriver({
        auth,
        guest,
        settings: { ...settings, modelId },
      });
    },
    model: {
      harness,
      id: settings.modelId,
      provider: settings.provider,
    },
    onActivity: async (event) => {
      settings.write({ event, type: "harness-activity" });
      await settings.onActivity?.(event);
    },
    ...(approvals.onApprovalRequest === undefined
      ? {}
      : { onApprovalRequest: approvals.onApprovalRequest }),
    onToolEvent: (event) => settings.write({ event, type: "harness-tool" }),
    ...(settings.parentActivityId === undefined
      ? {}
      : { parentActivityId: settings.parentActivityId }),
    ...(options.authority.principalAttributes === undefined
      ? {}
      : { principalAttributes: options.authority.principalAttributes }),
    profileForMode: (resolvedRuntimeMode) => {
      const profile = withDefaultSkillTools(
        options.profile === undefined
          ? SCHEDULED_PROFILE
          : resolvePermissionProfile(options.profile, {
              base: SCHEDULED_PROFILE,
              harness,
              ...(requestedRuntimeMode === undefined
                ? {}
                : { requestedRuntimeMode }),
              ...(resolvedRuntimeMode === undefined
                ? {}
                : { runtimeMode: resolvedRuntimeMode }),
            }),
        resolvedRuntimeMode
      );
      resolvedProfile = profile;
      return profile;
    },
    ...(nativeId === undefined
      ? {}
      : {
          providerInstanceId: NativeSessionBindings.scopeOf(
            "sandbox",
            nativeId,
            settings.providerInstanceId ?? settings.provider
          ),
        }),
    questionForProfile: () => options.question,
    ...(settings.record === undefined ? {} : { record: settings.record }),
    ...(requestedRuntimeMode === undefined ? {} : { requestedRuntimeMode }),
    ...(settings.runtimeModeCeiling === undefined
      ? {}
      : { runtimeModeCeiling: settings.runtimeModeCeiling }),
    sessionId: settings.sessionId,
    signal: settings.signal,
    skipProfileGrants: (settings.delegation?.depth ?? 0) > 0,
    store: settings.store,
  });
  try {
    await settings.ensureSession?.();
    await assertGuestSessionState(
      settings.store,
      settings.sessionId,
      harness,
      nativeId as string
    );
  } catch (error) {
    await session.close?.().catch(() => undefined);
    throw error;
  }
  return session;
}
