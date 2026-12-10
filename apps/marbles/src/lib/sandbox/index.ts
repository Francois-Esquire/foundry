import type { ObserveTurn } from "@foundry/agents";
import type {
  AgentModel,
  HarnessActivityEvent,
  HarnessAuthoritySettings,
  HarnessPermissionProfile,
  HarnessSession,
  HarnessTurnDriver,
} from "@foundry/agents/harness";
import {
  createBuiltinCodingHarness,
  createDriverSession,
  createHarnessPermission,
  createHarnessQuestionTool,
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
  readonly drivers?: Partial<Readonly<Record<CliHarness, GuestDriver>>>;
  readonly guestAuth?: SandboxGuestAuth;
  readonly prepareGuest?: SandboxPrepareGuest;
}

const SCHEDULED_PROFILE: HarnessPermissionProfile = {
  allowedTools: ["Read", "Glob", "Grep"],
  disallowedTools: [],
  maxSteps: 20,
  mode: "scheduled",
  unresolved: "deny",
};

const BUILTIN_SCHEDULED_PROFILE: HarnessPermissionProfile = {
  allowedTools: ["read", "glob", "grep"],
  disallowedTools: [],
  maxSteps: 30,
  mode: "scheduled",
  unresolved: "deny",
};

export type SandboxAuthority = Pick<
  HarnessAuthoritySettings,
  "approve" | "authorization" | "onApprovalRequest" | "principalAttributes"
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
  container: Container;
  delegation?: DelegationScope;
  drivers?: Partial<Readonly<Record<CliHarness, GuestDriver>>>;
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
  sessionId: string;
  signal: AbortSignal;
  store: SessionStore;
  wireModelId?: string;
  write: (value: unknown) => void;
}

interface SessionShared {
  readonly approvals: Pick<SandboxAuthority, "approve" | "onApprovalRequest">;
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
  if (isCliHarness(harness)) {
    const session = await cliSession(settings, harness, shared);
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
  const profile = options.profile ?? BUILTIN_SCHEDULED_PROFILE;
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
  resolveAuth: SandboxGuestAuth | undefined
): Promise<GuestAuth<H>> {
  const overridesAccount = Boolean(
    options.apiKey || (harness === "claude-code" && options.oauthToken)
  );
  if (!overridesAccount) {
    execution?.assertAccount?.(modelId);
  }
  const apiKey = overridesAccount ? options.apiKey : execution?.apiKey;
  const authOptions: GuestAuthOptions = {
    ...options,
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(execution ? { env: execution.env } : {}),
    ...(execution?.bin ? { bin: execution.bin } : {}),
    modelId,
  };
  if (resolveAuth !== undefined) {
    return await resolveAuth(harness, authOptions);
  }
  const descriptorAuthenticate = execution?.guest.authenticate;
  if (descriptorAuthenticate !== undefined) {
    return (await descriptorAuthenticate(authOptions)) as GuestAuth<H>;
  }
  throw new Error(
    `CLI harness "${harness}" requires guestAuth to be configured.`
  );
}

async function cliSession(
  settings: SandboxSessionSettings,
  harness: CliHarness,
  { approvals, askUser, hostTools }: SessionShared
): Promise<HarnessSession> {
  const { container, execution, options } = settings;
  if (options.compaction !== undefined) {
    throw new Error(
      "Native CLI sessions manage their own compaction; compaction settings require a network model."
    );
  }
  const profile = options.profile ?? SCHEDULED_PROFILE;
  const descriptor = execution?.guest ?? CLI_HARNESSES[harness];
  assertSafeContainerEnvironment(
    harness,
    container.env,
    descriptor.accountRouting
  );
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
  const modelId = settings.wireModelId ?? settings.modelId;
  const resolveAuth = settings.guestAuth;
  if (
    resolveAuth === undefined &&
    execution?.guest.authenticate === undefined
  ) {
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
  const createDriver = execution?.driver ?? settings.drivers?.[harness];
  if (createDriver === undefined) {
    throw new Error(
      `CLI harness "${harness}" requires a guest driver to be configured.`
    );
  }
  const auth = await resolveGuestSessionAuth(
    harness,
    modelId,
    options,
    execution,
    resolveAuth
  );
  const guest = await prepare(container, {
    auth,
    harness,
    sessionId: settings.sessionId,
    signal: settings.signal,
  });
  const driver = await createDriver({
    auth,
    guest,
    settings: { ...settings, modelId },
  });
  const delegated = (settings.delegation?.depth ?? 0) > 0;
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
      onActivity: async (event) => {
        settings.write({ event, type: "harness-activity" });
        await settings.onActivity?.(event);
      },
      onToolEvent: (event) => settings.write({ event, type: "harness-tool" }),
      question: options.question,
      tools: {
        ...hostTools,
        ...((execution?.guest ?? CLI_HARNESSES[harness]).usesHostCodingTools
          ? createCodingTools(container)
          : {}),
        ask_user: askUser,
      },
    },
    driver
  );
}
