import type { SharedV4ProviderMetadata } from "@ai-sdk/provider";
import type { AgentSpec } from "@foundry/agents";
import { composeTools, createAgentPreset } from "@foundry/agents";
import type {
  ApprovalHook,
  HarnessPermissionProfile,
  HarnessSession,
  RuntimeMode,
  SessionHarness,
} from "@foundry/agents/harness";
import {
  createDefaultHarnessProfile,
  createHarnessQuestionTool,
} from "@foundry/agents/harness";
import {
  McpClient,
  type McpClientOptions,
  type McpServerDefinition,
} from "@foundry/agents/mcp";
import type {
  SessionMessage,
  SessionStream,
  SessionUsage,
} from "@foundry/agents/session";
import { NativeSessionBindings, Sessions } from "@foundry/agents/session";
import {
  createSkillRegistry,
  parseFrontmatter,
  SKILL_PROMPT,
  type Skill,
  skillPromptOf,
} from "@foundry/agents/skills";
import type { SessionStore } from "@foundry/agents/store";
import type { Authorization } from "@foundry/authorization";
import { withReference } from "@foundry/core/agents";
import { canonicalizeJson } from "@foundry/lib/json";
import type {
  ModelSelection,
  Models,
  Provider,
  Resolution,
} from "@foundry/models";
import type { Dialect, Prompt, PromptSource } from "@foundry/prompts";
import { direct, isPrompt, PromptError } from "@foundry/prompts";
import type { Container } from "@foundry/sandbox";
import { DEFAULT_SANDBOX_WORKING_DIRECTORY } from "@foundry/sandbox";
import type { BillingModel } from "@foundry/usage";
import type { ModelsDevCatalogSource } from "@foundry/usage/pricing";
import type { Output } from "ai";
import { ambient } from "~/lib/async-context";
import type { AutomationService } from "~/lib/automation";
import type { ManagerArgs } from "~/lib/definitions/bindings";
import {
  AGENT_DEFINITION,
  AGENT_META,
  AGENT_PROMPT,
  SANDBOX_HANDLE,
} from "~/lib/definitions/handles";
import type {
  AgentDefinition,
  AgentLike,
  AgentRoute,
  Agents,
  OutputSpec,
  ResolvedOutput,
  SandboxAgentOptions,
  SandboxHandle,
  SandboxInstance,
  Session,
  SessionOptions,
  SessionRef,
  SessionReply,
  SkillSet,
  TurnInput,
  TurnOptions,
} from "~/lib/definitions/types";
import { withinDurableContext } from "~/lib/durable";
import { executionArgs } from "~/lib/durable/execution";
import type { ExecutionObservation } from "~/lib/executions";
import type { RecordObservation } from "~/lib/executions/observations";
import {
  composeObservers,
  runTurnObserver,
} from "~/lib/executions/observations";
import type { TurnExecutorRef } from "~/lib/managers/cli-harnesses";
import { harnessOf, isCliHarness } from "~/lib/managers/cli-harnesses";
import {
  profileModeOf,
  requestedRuntimeModeOf,
  resolvePermissionProfile,
} from "~/lib/managers/permission-profiles";
import {
  openDriverSession,
  PLAIN_API_SUPPORTED_RUNTIME_MODES,
  resolveSessionControls,
  withDefaultSkillTools,
} from "~/lib/managers/session-controls";
import type { Execution } from "~/lib/providers/plugins";
import type { ExecutionContext } from "~/lib/runs/context";
import { withinContext } from "~/lib/runs/context";
import type { RunEnvironment } from "~/lib/runs/environment";
import { workingDirectory } from "~/lib/runs/scope";
import type {
  SessionTracker,
  TrackedSessionKind,
} from "~/lib/runs/session-tracker";
import { turnDeltaOf } from "~/lib/runs/session-tracker";
import type { SandboxGuestSetup, SandboxSessionOptions } from "~/lib/sandbox";
import { createSandboxSession } from "~/lib/sandbox";
import type { HarnessActivities } from "~/lib/sandbox/activities";
import type { HarnessInteractions } from "~/lib/sandbox/interactions";
import { wrapSession } from "~/lib/sandbox/wrapped-session";
import { inputSnapshot } from "~/lib/shared/json-data";
import type {
  CostMeter,
  RecordedUsageFact,
  ReportedCost,
  TurnSource,
  UsageLedger,
} from "~/lib/usage";
import { catalogPrices, costMeter, lostFact, usageFact } from "~/lib/usage";
import {
  type LiveSession,
  replayedStream,
  replyOf,
  type SessionTurnSite,
  wrapAgentSession,
} from "./agent-turns";
import { deferredStream } from "./deferred-stream";
import {
  resolveCompaction,
  resolveTurnLimit,
  type TurnLimit,
  TurnLimitUnsupportedError,
} from "./session-options";

interface WorkspacePromptContext {
  readonly cwd: string;
  readonly dialect?: Dialect;
  readonly sandbox?: boolean;
}

export type PromptSourcesResolver = (
  context: WorkspacePromptContext
) => Promise<PromptSource | undefined> | PromptSource | undefined;

export interface AgentsDeps {
  readonly activities: HarnessActivities;
  readonly agentIdOf?: (agent: AgentLike<Output.Output>) => string | undefined;
  readonly authorization: Authorization;
  readonly autoApprovalHook?: ApprovalHook;
  readonly automations: AutomationService;
  readonly billingOf?: (provider: string) => BillingModel | undefined;
  readonly catalog?: ModelsDevCatalogSource;
  readonly containerOf: (sandbox: SandboxHandle) => Container;
  readonly context?: ExecutionContext;
  readonly createMcpClient?: (
    definition: McpServerDefinition,
    options?: McpClientOptions
  ) => McpClient;
  readonly cwd: string;
  readonly declaredAgents?: () => ReadonlySet<string> | undefined;
  readonly defaultExecutor: () => TurnExecutorRef;
  readonly dialectOf?: (provider: string) => Dialect | undefined;
  readonly dialects?: () => readonly Dialect[];
  readonly executionOf?: (provider: string) => Execution | null | undefined;
  readonly implementationOf?: (provider: string) => string | undefined;
  readonly instanceOf?: (provider: string) => string | undefined;
  readonly interactions: HarnessInteractions;
  readonly models: Models;
  readonly observe?: (runId: string, observation: ExecutionObservation) => void;
  readonly promptSources?: PromptSourcesResolver;
  readonly requireProviders?: () => void;
  readonly runtimeModeCeiling?: RuntimeMode;
  readonly sandboxGuest?: SandboxGuestSetup;
  readonly sessions: SessionStore;
  readonly skills: (set?: SkillSet, workspace?: string) => Promise<Skill[]>;
  readonly undefinedProvider?: (id: string) => string | undefined;
  readonly usage?: {
    readonly ledger: UsageLedger;
    readonly workspaceId: string;
  };
  readonly warn: (message: string) => void;
}

const KIND = "agents.session";
const TURN_KIND = "agent.turn";

interface RecordedTurn {
  readonly agent?: string;
  readonly message: string;
  readonly path?: readonly string[];
  readonly session: string;
}

export interface AgentTurns {
  generate<OUTPUT extends OutputSpec>(
    definition: AgentLike<Output.Output>,
    input: TurnInput,
    options?: TurnOptions<OUTPUT>
  ): Promise<SessionReply<ResolvedOutput<OUTPUT>>>;
  stream<OUTPUT extends OutputSpec>(
    definition: AgentLike<Output.Output>,
    input: TurnInput,
    options?: TurnOptions<OUTPUT>
  ): SessionStream<ResolvedOutput<OUTPUT>>;
}

function dialectFor(deps: AgentsDeps, providerId: string): Dialect {
  return deps.dialectOf?.(providerId) ?? direct;
}

function promptSourcesOf(
  deps: AgentsDeps,
  input: {
    readonly explicitSkills: boolean;
    readonly mcp: readonly McpClient[];
    readonly skills: readonly Skill[];
    readonly workspace?: PromptSource;
  }
): PromptSource | undefined {
  const { explicitSkills, mcp, skills, workspace } = input;
  const declaredAgents = deps.declaredAgents?.();
  const skillNames = explicitSkills
    ? new Set(skills.map((skill) => skill.name))
    : undefined;
  const mcpIds =
    mcp.length > 0 ? new Set(mcp.map((client) => client.id)) : undefined;

  if (
    workspace === undefined &&
    skillNames === undefined &&
    declaredAgents === undefined &&
    mcpIds === undefined
  ) {
    return undefined;
  }

  return {
    covers(kind) {
      if (kind === "skill") {
        return (
          skillNames !== undefined || (workspace?.covers("skill") ?? false)
        );
      }
      if (kind === "agent") {
        return (
          declaredAgents !== undefined || (workspace?.covers("agent") ?? false)
        );
      }
      if (kind === "mcp") {
        return mcpIds !== undefined || (workspace?.covers("mcp") ?? false);
      }
      return workspace?.covers(kind) ?? false;
    },
    has(kind, name) {
      if (kind === "skill") {
        return skillNames === undefined
          ? (workspace?.has("skill", name) ?? false)
          : skillNames.has(name);
      }
      if (kind === "agent") {
        return (
          (declaredAgents?.has(name) ?? false) ||
          (workspace?.has("agent", name) ?? false)
        );
      }
      if (kind === "mcp") {
        return (
          (mcpIds?.has(name) ?? false) || (workspace?.has("mcp", name) ?? false)
        );
      }
      return workspace?.has(kind, name) ?? false;
    },
  };
}

function sessionCwd(site: SessionSite, options: SessionOptions): string {
  return options.sandbox
    ? workingDirectory(site.cwd)
    : (options.cwd ?? workingDirectory(site.cwd));
}

function compileSkillBody(
  skill: Skill,
  authored: Prompt,
  compile: (
    authored: Prompt,
    overrides?: {
      readonly surface?: "message" | "template";
      readonly warn?: (message: string) => void;
    }
  ) => string,
  warn: (message: string) => void
): string {
  try {
    const rendered = compile(authored, {
      surface: "template",
      warn: (message) => warn(`skill "${skill.name}": ${message}`),
    });
    if (authored.frontmatter !== undefined) {
      return rendered.slice(authored.frontmatter.length).trim();
    }
    return parseFrontmatter(rendered).body.trim();
  } catch (error) {
    if (error instanceof PromptError) {
      const wrapped = new PromptError(error.prompt);
      wrapped.message = `Skill "${skill.name}": ${error.message}`;
      throw wrapped;
    }
    throw error;
  }
}

function compileSkills(
  skills: readonly Skill[],
  compile: (
    authored: Prompt,
    overrides?: {
      readonly surface?: "message" | "template";
      readonly warn?: (message: string) => void;
    }
  ) => string,
  warn: (message: string) => void
): Skill[] {
  return skills.map((skill) => {
    const authored = skillPromptOf(skill);
    if (!isPrompt(authored)) {
      return skill;
    }
    const { instructions: _original, ...rest } = skill;
    const instructions = compileSkillBody(skill, authored, compile, warn);
    const compiled = withReference(
      {
        ...rest,
        ...(instructions ? { instructions } : {}),
      },
      () => ({ kind: "skill", name: skill.name })
    );
    Object.defineProperty(compiled, SKILL_PROMPT, { value: authored });
    return compiled;
  });
}

function promptCompiler(
  deps: AgentsDeps,
  provider: string,
  input: {
    readonly explicitSkills: boolean;
    readonly mcp: readonly McpClient[];
    readonly skills: readonly Skill[];
    readonly workspace?: PromptSource;
  }
): (
  authored: Prompt,
  overrides?: {
    readonly surface?: "message" | "template";
    readonly warn?: (message: string) => void;
  }
) => string {
  const dialect = dialectFor(deps, provider);
  const siblings = deps.dialects?.() ?? [];
  const sources = promptSourcesOf(deps, input);
  return (authored: Prompt, overrides): string =>
    compilePrompt(authored, dialect, {
      siblings,
      ...(sources === undefined ? {} : { sources }),
      ...(overrides?.surface === undefined
        ? {}
        : { surface: overrides.surface }),
      warn: overrides?.warn ?? deps.warn,
    });
}

function compilePrompt(
  authored: Prompt,
  dialect: Dialect,
  options: {
    readonly siblings: readonly Dialect[];
    readonly sources?: PromptSource;
    readonly surface?: "message" | "template";
    readonly warn: (message: string) => void;
  }
): string {
  const rendered = authored.render(dialect, {
    siblings: options.siblings,
    ...(options.sources === undefined ? {} : { sources: options.sources }),
    ...(options.surface === undefined ? {} : { surface: options.surface }),
  });
  const { diagnostics } = rendered;
  const errors = diagnostics.filter((item) => item.severity === "error");
  if (errors.length > 0) {
    throw new PromptError(rendered, diagnostics);
  }
  for (const warning of diagnostics) {
    if (warning.severity === "warning") {
      options.warn(`prompt (${dialect.label}): ${warning.message}`);
    }
  }
  return rendered.text;
}
const DIRECT = "direct";

interface Closable {
  close(): Promise<void> | void;
}

interface Source {
  readonly definition: string;
  readonly path: string[];
  readonly runId: string;
}

interface SessionSite extends Omit<SessionTurnSite, "consumed" | "track"> {
  readonly consume?: (
    message: SessionMessage,
    usage: SessionUsage | undefined,
    route: SessionRef,
    reported?: ReportedCost
  ) => Promise<RecordedUsageFact | undefined>;
  readonly cwd: string;
  readonly parent?: string;
  record(ref: SessionRef): void;
  readonly recorded?: SessionRef;
  retain(closable: Closable): void;
  readonly sessionKind?: TrackedSessionKind;
  readonly sessions?: SessionTracker;
  signal(): AbortSignal;
  readonly source: Source;
  takeResume(): string | undefined;
  write(value: unknown): void;
}

function inRun(source: Source, agentId: string): TurnSource {
  return {
    agentId,
    run: {
      definition: source.definition,
      path: source.path,
      runId: source.runId,
    },
  };
}

function consumer(
  deps: AgentsDeps,
  source: TurnSource
): SessionSite["consume"] {
  const { usage } = deps;
  if (!usage) {
    return;
  }
  const price = catalogPrices(deps.models, deps.catalog);
  return async (message, counted, route, reported) => {
    let fact: RecordedUsageFact;
    try {
      const providerName = message.metadata?.model?.provider ?? route.provider;
      const billing =
        providerName === undefined ? undefined : deps.billingOf?.(providerName);
      fact = usageFact(
        {
          ...(billing === undefined ? {} : { billing }),
          message,
          ...(reported ? { reported } : {}),
          route,
          source,
          ...(counted ? { usage: counted } : {}),
          workspaceId: usage.workspaceId,
        },
        price
      );
    } catch (error) {
      fact = lostFact(
        {
          completedAt: Date.now(),
          sessionId: message.sessionId,
          source,
          turnId: message.id,
          workspaceId: usage.workspaceId,
        },
        error instanceof Error ? error.message : String(error)
      );
    }
    const outcome = await usage.ledger.record(fact);
    if (outcome.saved === "marker") {
      deps.warn(
        `usage for turn ${message.id} was not saved (${outcome.error}); a marker records the missing turn`
      );
    }
    if (outcome.saved === "nothing") {
      deps.warn(
        `usage for turn ${message.id} was not saved (${outcome.error}); it is marked missing until Marbles restarts, and a restart cannot recover it`
      );
    }
    return fact;
  };
}

function frameSite(
  deps: AgentsDeps,
  { frame, scope, write }: ManagerArgs,
  agentId: string,
  observe: RecordObservation | undefined
): SessionSite {
  const { key } = scope.claim(frame, KIND);
  const recorded = scope.ledger.get<SessionRef>(key);
  const source: Source = {
    definition: frame.path[0] ?? agentId,
    path: [...frame.path],
    runId: scope.id,
  };
  const sessions = ambient.currentWorkflow.get()?.sessions ?? scope.sessions;
  return {
    agent: agentId,
    consume: consumer(deps, inRun(source, agentId)),
    cwd: scope.cwd,
    ...(observe === undefined ? {} : { observe }),
    parent: scope.session.id,
    record: (ref) => scope.ledger.set(key, ref),
    ...(recorded === undefined ? {} : { recorded }),
    retain: (closable) => frame.opened.add(closable),
    sessionKind: "session",
    sessions,
    signal: () => frame.signal,
    source,
    takeResume: () => scope.takeResumePrompt(frame),
    work: frame.work,
    write,
  };
}

function hostSite(site: {
  readonly consume?: SessionSite["consume"];
  readonly cwd: string;
  readonly observe?: RecordObservation;
  retain(closable: Closable): void;
  readonly signal: AbortSignal;
  readonly source: Source;
}): SessionSite {
  return {
    ...(site.consume === undefined ? {} : { consume: site.consume }),
    cwd: site.cwd,
    ...(site.observe === undefined ? {} : { observe: site.observe }),
    record: () => undefined,
    retain: (closable) => site.retain(closable),
    signal: () => site.signal,
    source: site.source,
    takeResume: () => undefined,
    write: () => undefined,
  };
}

function refOf(session: SessionRef | Session): SessionRef {
  return "ref" in session ? session.ref : session;
}

export class SessionRouteError extends Error {
  readonly code: "SESSION_ROUTE_CONFLICT" | "SESSION_ROUTE_UNRECOVERABLE";
  override readonly name = "SessionRouteError";

  constructor(
    code: "SESSION_ROUTE_CONFLICT" | "SESSION_ROUTE_UNRECOVERABLE",
    message: string
  ) {
    super(message);
    this.code = code;
  }
}

async function pinnedRoute(
  sessions: SessionStore,
  pinned: SessionRef
): Promise<{ readonly model: string; readonly provider: string } | undefined> {
  if (pinned.provider !== undefined && pinned.model !== undefined) {
    return { model: pinned.model, provider: pinned.provider };
  }
  const messages = (await sessions.getSession(pinned.id))
    ? await sessions.listMessages(pinned.id)
    : [];
  if (messages.length === 0) {
    return undefined;
  }
  const routes = new Set<string>();
  for (const message of messages) {
    const route = message.metadata?.model;
    if (route?.provider === undefined) {
      continue;
    }
    if (
      (pinned.provider === undefined || route.provider === pinned.provider) &&
      (pinned.model === undefined || route.id === pinned.model)
    ) {
      routes.add(JSON.stringify([route.provider, route.id]));
    }
  }
  if (routes.size !== 1) {
    throw new SessionRouteError(
      "SESSION_ROUTE_UNRECOVERABLE",
      `session ${pinned.id} does not record ${routes.size === 0 ? "which model it ran on" : "a single model"}; start a new session`
    );
  }
  const [provider, model] = JSON.parse([...routes][0] as string) as [
    string,
    string,
  ];
  return { model, provider };
}

async function hasRun(sessions: SessionStore, id: string): Promise<boolean> {
  return (
    (await sessions.getSession(id)) !== null &&
    (await sessions.listMessages(id)).length > 0
  );
}

async function fileSession(
  store: SessionStore,
  parent: string | undefined,
  id: string
): Promise<void> {
  const sessions = new Sessions({ store });
  if (parent !== undefined && (await sessions.getSession(parent)) === null) {
    await sessions.createSession({ id: parent, title: "run" });
  }
  if ((await sessions.getSession(id)) === null) {
    await sessions.createSession(
      parent === undefined ? { id } : { id, parentSessionId: parent }
    );
  }
}

function startedSandbox(
  sandbox: SandboxHandle | SandboxInstance
): Promise<SandboxHandle> | SandboxHandle {
  const start = Reflect.get(sandbox, SANDBOX_HANDLE) as
    | (() => Promise<SandboxHandle>)
    | undefined;
  return start ? start() : (sandbox as SandboxHandle);
}

function heldText(
  resolution: Resolution<"text">,
  site: SessionSite,
  options?: { nativeMaxTurns?: number; workingDirectory?: string }
) {
  const model = resolution.open(options);
  site.retain({ close: () => resolution.release() });
  return model;
}

function selectionOf(route: {
  readonly model?: string;
  readonly provider?: string;
}): ModelSelection {
  if (route.provider === undefined && route.model !== undefined) {
    return route.model;
  }
  return {
    ...(route.model === undefined ? {} : { model: route.model }),
    ...(route.provider === undefined ? {} : { provider: route.provider }),
  };
}

function resolveRoute(deps: AgentsDeps, route: Route): Resolution<"text"> {
  try {
    return deps.models.resolve(
      "text",
      route.exact
        ? { exact: true, model: route.modelId, provider: route.provider }
        : selectionOf({ model: route.modelId, provider: route.provider })
    );
  } catch (error) {
    const asked = route.provider ?? route.modelId;
    const [id] = (asked ?? "").split("/");
    const problem =
      id === undefined || id === "" ? undefined : deps.undefinedProvider?.(id);
    if (problem === undefined) {
      throw error;
    }
    throw new Error(`cannot use "${asked}": ${problem}`, { cause: error });
  }
}

function activeEnvironmentOf(args?: ManagerArgs): RunEnvironment | undefined {
  return (
    ambient.currentRun.get()?.environment ??
    ambient.currentWorkflow.get()?.environment ??
    args?.scope.environment
  );
}

async function drillSessionOptions(
  options: SessionOptions,
  args?: ManagerArgs
): Promise<SessionOptions> {
  const env = activeEnvironmentOf(args);
  const withProfile =
    options.profile === undefined && env?.profile !== undefined
      ? ({ ...options, profile: env.profile } as SessionOptions)
      : options;
  if (withProfile.sandbox === false) {
    const { sandbox: _optedOut, ...rest } = withProfile;
    return rest;
  }
  if (withProfile.sandbox) {
    return withProfile;
  }
  if (env === undefined || !env.sandboxConfigured) {
    return withProfile;
  }
  const box = await env.sandbox();
  if (box === null) {
    return withProfile;
  }
  return {
    ...withProfile,
    sandbox: box,
  } as SessionOptions;
}

function validateSessionOptions(options: SessionOptions): void {
  if (options.sandbox && options.cwd !== undefined) {
    throw new Error(
      `Sandbox sessions run in ${DEFAULT_SANDBOX_WORKING_DIRECTORY}. Select the workspace through the sandbox mount.`
    );
  }
  if (options.sandbox && options.maxTurns !== undefined) {
    throw new TurnLimitUnsupportedError(
      "maxTurns is not supported for sandbox sessions"
    );
  }
  if (
    !options.sandbox &&
    (options.apiKey !== undefined || options.oauthToken !== undefined)
  ) {
    throw new Error("Explicit credentials require a sandbox session.");
  }
}

async function trackWaiting<T>(
  site: SessionSite,
  id: string,
  run: () => Promise<T>
): Promise<T> {
  site.sessions?.setStatus(id, "waiting");
  try {
    return await run();
  } finally {
    site.sessions?.setStatus(id, "running");
  }
}

function wrapWaitingApprovalHook(
  site: SessionSite,
  id: string,
  hook: ApprovalHook | undefined
): ApprovalHook | undefined {
  if (hook === undefined) {
    return undefined;
  }
  return (context) =>
    trackWaiting(site, id, () => Promise.resolve(hook(context)));
}

function interactionOptions(
  interactions: HarnessInteractions,
  source: Source,
  options: SandboxAgentOptions
): SandboxSessionOptions {
  const authority = interactions.authority(source, options.authority, {
    interactive: false,
  });
  return {
    ...options,
    authority,
    question:
      options.question ??
      ((request) =>
        interactions.question(
          source,
          request,
          profileModeOf(options.profile, "scheduled") === "attended"
        )),
  };
}

type DefinitionBuilder = (
  route: AgentRoute,
  input: unknown,
  resolvedId?: string
) => Promise<AgentDefinition<Output.Output>>;

export async function buildDefinition<OUTPUT extends Output.Output>(
  agent: AgentLike<OUTPUT>,
  route: AgentRoute = {},
  input: unknown = (agent as { readonly input?: unknown }).input,
  resolvedId?: string
): Promise<AgentDefinition<OUTPUT>> {
  const build = Reflect.get(agent, AGENT_DEFINITION) as
    | DefinitionBuilder
    | undefined;
  if (build) {
    return (await withinDurableContext(["agent", resolvedId ?? agent.id], () =>
      build(route, input, resolvedId)
    )) as AgentDefinition<OUTPUT>;
  }
  const id = resolvedId ?? agent.id;
  if (typeof agent.prompt !== "string") {
    throw new Error(`agent "${id}" has no prompt`);
  }
  if (id === agent.id) {
    return agent as AgentDefinition<OUTPUT>;
  }
  const promptRender = (agent as AgentDefinition<Output.Output>)[AGENT_PROMPT];
  return {
    ...(agent as AgentDefinition<OUTPUT>),
    ...(promptRender === undefined ? {} : { [AGENT_PROMPT]: promptRender }),
    id,
  };
}

type KeptInput = Pick<SessionRef, "input" | "noInput">;

function keptInput(kept: SessionRef | undefined): KeptInput {
  if (kept === undefined) {
    return {};
  }
  const hasInput = kept.input !== undefined;
  if (hasInput && kept.noInput === true) {
    throw new Error(
      `session ${kept.id} keeps both an input and noInput; pass back the session ref unchanged`
    );
  }
  if (hasInput) {
    return { input: inputSnapshot(kept.input) };
  }
  return kept.noInput === true ? { noInput: true } : {};
}

function sessionInput(
  agent: AgentLike<Output.Output>,
  kept: SessionRef | undefined,
  agentId: string
): KeptInput {
  const held = keptInput(kept);
  if (!Reflect.has(agent, AGENT_DEFINITION)) {
    return held;
  }
  const given = (agent as { readonly input?: unknown }).input;
  if (given === undefined) {
    return "input" in held ? held : { noInput: true };
  }
  if (
    kept?.noInput === true ||
    (kept?.input !== undefined &&
      canonicalizeJson(kept.input) !== canonicalizeJson(given))
  ) {
    throw new Error(
      `agent "${agentId}": session ${kept.id} was opened with another input; open a new session for this one`
    );
  }
  return { input: inputSnapshot(given) };
}

async function connectServers(
  deps: AgentsDeps,
  definition: AgentDefinition<Output.Output>,
  site: SessionSite
): Promise<McpClient[]> {
  const servers = definition.mcp ?? [];
  const ids = new Set(servers.map((server) => server.id));
  if (ids.size !== servers.length) {
    throw new Error(
      `agent "${definition.id}" names one MCP server id more than once`
    );
  }
  if (servers.length === 0) {
    return [];
  }
  const createClient =
    deps.createMcpClient ??
    ((serverConfig: McpServerDefinition) => new McpClient(serverConfig));
  const clients = servers.map((server) =>
    createClient({ ...server, enabled: true })
  );
  for (const client of clients) {
    site.retain(client);
  }
  try {
    await Promise.all(clients.map((client) => client.connect()));
    const failed = clients.find((client) => client.status !== "connected");
    if (failed) {
      throw new Error(
        `agent "${definition.id}": MCP server "${failed.id}" did not connect${failed.error ? `: ${failed.error}` : ""}`
      );
    }
  } catch (error) {
    await Promise.allSettled(clients.map((client) => client.close()));
    throw error;
  }
  return clients;
}

function freshRoute(
  deps: AgentsDeps,
  definition: AgentDefinition<Output.Output>
): Route {
  const fallback =
    definition.provider === undefined && definition.model === undefined
      ? deps.defaultExecutor()
      : undefined;
  return {
    exact: fallback !== undefined,
    modelId: definition.model ?? fallback?.model,
    provider: definition.provider ?? fallback?.provider,
  };
}

async function keptRoute(
  deps: AgentsDeps,
  definition: AgentDefinition<Output.Output>,
  pinned: SessionRef
): Promise<Route> {
  const kept = await pinnedRoute(deps.sessions, pinned);
  if (
    kept !== undefined &&
    deps.instanceOf &&
    pinned.instance === undefined &&
    (await hasRun(deps.sessions, pinned.id))
  ) {
    throw new SessionRouteError(
      "SESSION_ROUTE_UNRECOVERABLE",
      `session ${pinned.id} was recorded before provider instances were identified, so the account it ran on cannot be confirmed; start a new session`
    );
  }
  if (
    kept === undefined ||
    (deps.instanceOf && pinned.instance === undefined)
  ) {
    const fresh = freshRoute(deps, definition);
    return {
      modelId: pinned.model ?? fresh.modelId,
      provider: pinned.provider ?? fresh.provider,
    };
  }
  const { model, provider } = kept;
  const now = deps.implementationOf?.(provider);
  const names =
    now === undefined ? [provider] : [provider, now, `${now}:${provider}`];
  if (
    !names.some((name) => namesRoute(definition, { model, provider: name }))
  ) {
    throw new SessionRouteError(
      "SESSION_ROUTE_CONFLICT",
      `session ${pinned.id} runs on ${provider}/${model}, but its agent now names ${describeRoute(definition)}; start a new session`
    );
  }
  if (
    pinned.implementation !== undefined &&
    now !== undefined &&
    now !== pinned.implementation
  ) {
    throw new SessionRouteError(
      "SESSION_ROUTE_CONFLICT",
      `session ${pinned.id} ran on ${provider} as ${pinned.implementation}, which is now ${now}; start a new session`
    );
  }
  return { exact: true, modelId: model, provider };
}

function namesRoute(
  definition: { readonly model?: string; readonly provider?: string },
  kept: { readonly model: string; readonly provider: string }
): boolean {
  if (
    definition.provider !== undefined &&
    definition.provider !== kept.provider
  ) {
    return false;
  }
  return (
    definition.model === undefined ||
    definition.model === kept.model ||
    definition.model === `${kept.provider}/${kept.model}`
  );
}

function describeRoute(definition: {
  readonly model?: string;
  readonly provider?: string;
}): string {
  if (definition.provider === undefined) {
    return definition.model === undefined
      ? "the default"
      : `"${definition.model}"`;
  }
  return definition.model === undefined
    ? definition.provider
    : `${definition.provider}/${definition.model}`;
}

interface Route {
  readonly exact?: boolean;
  readonly modelId: string | undefined;
  readonly provider: string | undefined;
}

function turnLimitMode(resolution: Resolution<"text">): TurnLimit["kind"] {
  if (resolution.turnLimit === "unsupported") {
    throw new TurnLimitUnsupportedError(
      `maxTurns is not supported by the ${resolution.provider} model provider`
    );
  }
  return resolution.turnLimit;
}

interface Opening {
  readonly definition: AgentDefinition<Output.Output>;
  readonly execution: Execution | null | undefined;
  readonly executor: TurnExecutorRef;
  readonly id: string;
  readonly limit: TurnLimit | undefined;
  readonly mcp: readonly McpClient[];
  readonly options: SessionOptions;
  readonly prompt: string;
  readonly providerInstanceId: string | undefined;
  readonly resolution: Resolution<"text">;
  readonly site: SessionSite;
  readonly skills: Skill[];
}

async function openSession<OUTPUT extends Output.Output>(
  deps: AgentsDeps,
  site: SessionSite,
  agent: AgentLike<OUTPUT>,
  options: SessionOptions,
  agentId: string
): Promise<Session<OUTPUT>> {
  const { context } = deps;
  const session = await withinContext(context, () =>
    openUnentered(deps, site, agent, options, agentId)
  );
  if (context === undefined) {
    return session;
  }
  return {
    agentId: session.agentId,
    generate: (input, turn) =>
      withinContext(context, () => session.generate(input, turn)),
    harness: session.harness,
    ref: session.ref,
    get stats() {
      return session.stats;
    },
    get status() {
      return session.status;
    },
    stream: (input, turn) =>
      withinContext(context, () => session.stream(input, turn)),
  };
}

async function openUnentered<OUTPUT extends Output.Output>(
  deps: AgentsDeps,
  site: SessionSite,
  agent: AgentLike<OUTPUT>,
  options: SessionOptions,
  agentId: string
): Promise<Session<OUTPUT>> {
  const recordedOn = options.allowHandoff ? undefined : site.recorded?.provider;
  const input = sessionInput(
    agent,
    site.recorded ?? (options.session ? refOf(options.session) : undefined),
    agentId
  );
  const definition = await buildDefinition(
    agent,
    recordedOn === undefined ? {} : { provider: recordedOn },
    input.input,
    agentId
  );
  site.signal().throwIfAborted();
  const mcp = await connectServers(
    deps,
    definition as AgentDefinition<Output.Output>,
    site
  );
  try {
    site.signal().throwIfAborted();
    return await openBuilt(deps, site, definition, options, mcp, input);
  } catch (error) {
    await Promise.allSettled(mcp.map((client) => client.close()));
    throw error;
  }
}

async function openSessionHarness(
  deps: AgentsDeps,
  opening: Opening,
  meter: CostMeter | undefined,
  ensureSession: (() => Promise<void>) | undefined
): Promise<SessionHarness | HarnessSession> {
  const harness = opening.options.sandbox
    ? await openSandboxSession(
        deps,
        {
          ...opening,
          ...(ensureSession === undefined ? {} : { ensureSession }),
          options: opening.options,
        },
        await startedSandbox(opening.options.sandbox)
      )
    : await openLocalSession(deps, opening, meter);
  if (ensureSession !== undefined) {
    try {
      await ensureSession();
    } catch (error) {
      await harness.close?.().catch(() => undefined);
      throw error;
    }
  }
  return harness;
}

async function openBuilt<OUTPUT extends Output.Output>(
  deps: AgentsDeps,
  site: SessionSite,
  definition: AgentDefinition<OUTPUT>,
  options: SessionOptions,
  mcp: readonly McpClient[],
  input: KeptInput
): Promise<Session<OUTPUT>> {
  deps.requireProviders?.();
  const pinned =
    site.recorded ?? (options.session ? refOf(options.session) : undefined);
  const route =
    pinned && !options.allowHandoff
      ? await keptRoute(deps, definition, pinned)
      : freshRoute(deps, definition);
  const id = pinned?.id ?? crypto.randomUUID();
  const ran =
    pinned?.instance !== undefined && (await hasRun(deps.sessions, pinned.id));
  const resolution = resolveRoute(deps, route);
  const stamp = {
    implementation: deps.implementationOf?.(resolution.provider),
    instance: deps.instanceOf?.(resolution.provider),
  };
  if (!options.allowHandoff && ran && stamp.instance !== pinned?.instance) {
    throw new SessionRouteError(
      "SESSION_ROUTE_CONFLICT",
      `session ${pinned.id} ran on another configuration of provider ${resolution.provider} (its scope, settings, or account environment differ, or the instance it ran on is gone); start a new session`
    );
  }
  const execution = deps.executionOf?.(resolution.provider);
  const executor: TurnExecutorRef = {
    harness: harnessOf(resolution.provider, execution),
    model: resolution.model,
    provider: resolution.provider,
  };
  const limit =
    options.sandbox || options.maxTurns === undefined
      ? undefined
      : resolveTurnLimit(options.maxTurns, turnLimitMode(resolution));
  const cwd = sessionCwd(site, options);
  const dialect = dialectFor(deps, resolution.provider);
  const [resolvedSkills, workspaceSources] = await Promise.all([
    deps.skills(definition.skills, cwd),
    deps.promptSources?.({ cwd, dialect, sandbox: Boolean(options.sandbox) }),
  ]);
  const compile = promptCompiler(deps, resolution.provider, {
    explicitSkills: definition.skills !== undefined,
    mcp,
    skills: resolvedSkills,
    ...(workspaceSources === undefined ? {} : { workspace: workspaceSources }),
  });
  const compiledSkills = compileSkills(resolvedSkills, compile, deps.warn);
  const opening: Opening = {
    definition,
    execution,
    executor,
    id,
    limit,
    mcp,
    options,
    prompt: definition[AGENT_PROMPT]
      ? compile(definition[AGENT_PROMPT])
      : definition.prompt,
    providerInstanceId: stamp.instance ?? resolution.provider,
    resolution,
    site,
    skills: compiledSkills,
  };
  const meter =
    site.consume &&
    !options.sandbox &&
    !execution?.localDriver &&
    resolution.reportedCallCost
      ? costMeter(resolution.reportedCallCost)
      : undefined;
  const ensureSession =
    pinned === undefined
      ? () => fileSession(deps.sessions, site.parent, id)
      : undefined;
  const harness = await openSessionHarness(deps, opening, meter, ensureSession);
  if (options.allowHandoff === true && pinned !== undefined) {
    await NativeSessionBindings.quarantineUnscoped(deps.sessions, {
      harness: executor.harness,
      reasonId: pinned.id,
      sessionId: id,
    });
  }
  return retainSession(
    harness,
    id,
    { ...site, compileInput: compile },
    {
      ...definition.settings,
      ...(limit?.kind === "steps" ? { stopWhen: limit.stopWhen } : {}),
    },
    {
      ...stamp,
      input,
      meter,
      reportedCallCost: resolution.reportedCallCost,
    }
  );
}

function turnObserver(models: Models, site: SessionSite) {
  return site.observe
    ? composeObservers(models.observeAgentTurn, runTurnObserver(site.observe))
    : models.observeAgentTurn;
}

function trackDelegatedChild(
  site: SessionSite,
  sessionId: string,
  session: HarnessSession,
  info: { readonly agentId: string; readonly parentSessionId: string }
): HarnessSession {
  const tracker = site.sessions;
  const routeRef: SessionRef = {
    id: sessionId,
    model: session.route.id,
    ...(session.route.provider === undefined
      ? {}
      : { provider: session.route.provider }),
  };
  tracker?.register({
    agentId: info.agentId,
    id: sessionId,
    kind: "delegated",
    model: session.route.id,
    parentSessionId: info.parentSessionId,
    ...(session.route.provider === undefined
      ? {}
      : { provider: session.route.provider }),
    ref: routeRef,
    stepPath: site.source.path,
  });
  let closed = false;
  return wrapSession(session, {
    close: async () => {
      closed = true;
      try {
        await session.close?.();
      } finally {
        tracker?.setStatus(sessionId, "closed");
      }
    },
    stream: (input, options) => {
      tracker?.setStatus(sessionId, "running");
      const turn = session.stream(input, options);
      Promise.all([turn.message, turn.usage])
        .then(async ([message, usage]) => {
          const fact = await site.consume?.(message, usage, routeRef);
          tracker?.recordTurn(sessionId, turnDeltaOf(message, usage, fact));
        })
        .catch(() => undefined)
        .finally(() => {
          if (!closed) {
            tracker?.setStatus(sessionId, "idle");
          }
        });
      return turn;
    },
  });
}

async function openSandboxSession(
  deps: AgentsDeps,
  {
    definition,
    ensureSession,
    execution,
    executor,
    id,
    mcp,
    options,
    prompt,
    providerInstanceId,
    resolution,
    site,
    skills,
  }: Omit<Opening, "options"> & {
    readonly ensureSession?: () => Promise<void>;
    readonly options: SandboxAgentOptions;
  },
  sandbox: SandboxHandle
): Promise<HarnessSession> {
  const { source } = site;
  const guest = Boolean(
    execution?.driver ??
      execution?.guest ??
      deps.sandboxGuest?.drivers?.[executor.harness] ??
      deps.sandboxGuest?.guests?.[executor.harness] ??
      isCliHarness(executor.harness)
  );
  if (guest) {
    resolution.hold();
    site.retain({ close: () => resolution.release() });
  }
  const skillRegistry =
    skills.length > 0 ? createSkillRegistry(skills) : undefined;
  const mcpTools =
    mcp.length > 0
      ? composeTools(...mcp.map((client) => client.tools()))
      : undefined;
  const sessionOptions = interactionOptions(deps.interactions, source, {
    ...options,
    authority: {
      ...options.authority,
      authorization: options.authority?.authorization ?? deps.authorization,
    },
  });
  const interactiveApprovalHook = deps.interactions.interactiveApprovalHook(
    source,
    (wait) => trackWaiting(site, id, wait)
  );
  const trackedCallerHook = wrapWaitingApprovalHook(
    site,
    id,
    sessionOptions.authority.approvalHook
  );
  const { question } = sessionOptions;
  const trackedOptions: SandboxSessionOptions = {
    ...sessionOptions,
    authority: {
      ...sessionOptions.authority,
      ...(trackedCallerHook === undefined
        ? {}
        : { approvalHook: trackedCallerHook }),
    },
    ...(question
      ? {
          question: (request) =>
            trackWaiting(site, id, () => question(request)),
        }
      : {}),
  };
  const harness = await createSandboxSession({
    agentId: definition.id,
    ...(deps.autoApprovalHook === undefined
      ? {}
      : { autoApprovalHook: deps.autoApprovalHook }),
    container: deps.containerOf(sandbox),
    ...(deps.sandboxGuest?.drivers
      ? { drivers: deps.sandboxGuest.drivers }
      : {}),
    ...(ensureSession === undefined ? {} : { ensureSession }),
    ...(execution ? { execution } : {}),
    ...(definition.skills === undefined ? {} : { explicitSkills: true }),
    ...(deps.sandboxGuest?.guests ? { guests: deps.sandboxGuest.guests } : {}),
    harness: executor.harness,
    hostCwd: workingDirectory(site.cwd),
    hostToolsForSession: (sessionId) =>
      composeTools(
        deps.automations.tools({ agentId: definition.id, sessionId, source }),
        skillRegistry?.tools,
        mcpTools
      ),
    ...(interactiveApprovalHook === undefined
      ? {}
      : { interactiveApprovalHook }),
    modelId: executor.model,
    observe: turnObserver(deps.models, site),
    ...(site.observe ? { record: site.observe } : {}),
    onActivity: (event) => deps.activities.record(event, source),
    onChildSession: (sessionId, session, info) =>
      deps.activities.attach(
        sessionId,
        trackDelegatedChild(site, sessionId, session, info),
        { delegated: true }
      ),
    ...(deps.sandboxGuest?.prepareGuest
      ? { prepareGuest: deps.sandboxGuest.prepareGuest }
      : {}),
    provider: executor.provider,
    ...(providerInstanceId === undefined ? {} : { providerInstanceId }),
    ...(deps.runtimeModeCeiling === undefined
      ? {}
      : { runtimeModeCeiling: deps.runtimeModeCeiling }),
    ...(guest ? {} : { model: heldText(resolution, site) }),
    instructions: [prompt, skillRegistry?.instructions]
      .filter(Boolean)
      .join("\n\n"),
    options: trackedOptions,
    sessionId: id,
    signal: site.signal(),
    store: deps.sessions,
    ...(resolution.definition.modelId === executor.model
      ? {}
      : { wireModelId: resolution.definition.modelId }),
    write: site.write,
  });
  return deps.activities.attach(id, harness);
}

function resolveLocalProfile(
  options: SessionOptions,
  limit: TurnLimit | undefined,
  resolvedRuntimeMode: RuntimeMode | undefined,
  harness?: string,
  requestedRuntimeMode?: RuntimeMode
): HarnessPermissionProfile {
  const maxSteps = limit?.kind === "native" ? limit.turns : undefined;
  if (options.profile !== undefined) {
    return withDefaultSkillTools(
      resolvePermissionProfile(options.profile, {
        ...(harness === undefined ? {} : { harness }),
        ...(maxSteps === undefined ? {} : { maxSteps }),
        ...(requestedRuntimeMode === undefined ? {} : { requestedRuntimeMode }),
        ...(resolvedRuntimeMode === undefined
          ? {}
          : { runtimeMode: resolvedRuntimeMode }),
      }),
      resolvedRuntimeMode
    );
  }
  return createDefaultHarnessProfile({
    ...(maxSteps === undefined ? {} : { maxSteps }),
    ...(resolvedRuntimeMode === undefined
      ? {}
      : { runtimeMode: resolvedRuntimeMode }),
  });
}

function resolveLocalAuthority(
  deps: AgentsDeps,
  site: SessionSite,
  id: string,
  options: SessionOptions
) {
  const legacyAuthorization = options.sandbox
    ? undefined
    : options.authorization;
  const resolvedAuthority = deps.interactions.authority(
    site.source,
    {
      ...options.authority,
      authorization:
        options.authority?.authorization ??
        legacyAuthorization ??
        deps.authorization,
    },
    { interactive: false }
  );
  const interactiveApprovalHook = deps.interactions.interactiveApprovalHook(
    site.source,
    (wait) => trackWaiting(site, id, wait)
  );
  const questionForProfile = (
    profile: HarnessPermissionProfile
  ): NonNullable<SessionOptions["question"]> => {
    const baseQuestion =
      options.question ??
      ((request) =>
        deps.interactions.question(
          site.source,
          request,
          profile.mode === "attended"
        ));
    return (request) => trackWaiting(site, id, () => baseQuestion(request));
  };
  return {
    authorization: resolvedAuthority.authorization,
    callerApprovalHook: wrapWaitingApprovalHook(
      site,
      id,
      resolvedAuthority.approvalHook
    ),
    interactiveApprovalHook,
    onApprovalRequest: resolvedAuthority.onApprovalRequest,
    principalAttributes: resolvedAuthority.principalAttributes,
    questionForProfile,
  };
}

function buildLocalControls(
  deps: AgentsDeps,
  site: SessionSite,
  id: string,
  options: SessionOptions,
  limit: TurnLimit | undefined,
  capabilities: {
    readonly nativeAutoReview: boolean;
    readonly supportedRuntimeModes?: readonly RuntimeMode[];
  }
) {
  const local = resolveLocalAuthority(deps, site, id, options);
  const requestedRuntimeMode =
    options.runtimeMode ?? requestedRuntimeModeOf(options.profile);
  const { approvalHook, profile } = resolveSessionControls({
    autoApprovalHook: deps.autoApprovalHook,
    callerHook: local.callerApprovalHook,
    ceiling: deps.runtimeModeCeiling,
    interactiveHook: local.interactiveApprovalHook,
    nativeAutoReview: capabilities.nativeAutoReview,
    profileForMode: (mode) =>
      resolveLocalProfile(
        options,
        limit,
        mode,
        undefined,
        requestedRuntimeMode
      ),
    requestedRuntimeMode,
    supportedRuntimeModes: capabilities.supportedRuntimeModes,
  });
  return {
    approvalHook,
    authorization: local.authorization,
    onApprovalRequest: local.onApprovalRequest,
    principalAttributes: local.principalAttributes,
    profile,
    question: local.questionForProfile(profile),
  };
}

async function openLocalDriverSession(
  deps: AgentsDeps,
  opening: Opening,
  execution: Execution & {
    readonly localDriver: NonNullable<Execution["localDriver"]>;
  }
): Promise<HarnessSession> {
  const {
    definition,
    executor,
    id,
    limit,
    mcp,
    options,
    prompt,
    providerInstanceId,
    resolution,
    site,
    skills,
  } = opening;
  const requestedRuntimeMode =
    options.runtimeMode ?? requestedRuntimeModeOf(options.profile);
  const signal = site.signal();
  const cwd = options.cwd ?? workingDirectory(site.cwd);
  const wireModelId = resolution.definition.modelId;
  const skillRegistry =
    skills.length > 0 ? createSkillRegistry(skills) : undefined;
  const instructions = [prompt, skillRegistry?.instructions]
    .filter(Boolean)
    .join("\n\n");
  const mcpTools =
    mcp.length > 0
      ? composeTools(...mcp.map((client) => client.tools()))
      : undefined;
  const local = resolveLocalAuthority(deps, site, id, options);

  let held = false;
  let retained = false;
  try {
    const observed = await openDriverSession({
      agentId: definition.id,
      authorization: local.authorization,
      ...(deps.autoApprovalHook === undefined
        ? {}
        : { autoApprovalHook: deps.autoApprovalHook }),
      baseTools: composeTools(skillRegistry?.tools, mcpTools),
      ...(local.callerApprovalHook === undefined
        ? {}
        : { callerApprovalHook: local.callerApprovalHook }),
      compaction: options.compaction,
      ...(local.interactiveApprovalHook === undefined
        ? {}
        : { interactiveApprovalHook: local.interactiveApprovalHook }),
      createDriver: async () => {
        await execution.assertAccount?.(wireModelId, { cwd, signal });
        signal.throwIfAborted();
        resolution.hold();
        held = true;
        return await execution.localDriver({
          agentId: definition.id,
          cwd,
          env: execution.env,
          ...(definition.skills === undefined ? {} : { explicitSkills: true }),
          instructions,
          modelId: wireModelId,
          sessionId: id,
          signal,
        });
      },
      model: {
        harness: executor.harness,
        id: executor.model,
        provider: executor.provider,
      },
      onActivity: async (event) => {
        site.write({ event, type: "harness-activity" });
        await deps.activities.record(event, site.source);
      },
      onApprovalRequest: async (request) => {
        site.write({ request, type: "harness-approval" });
        await local.onApprovalRequest?.(request);
      },
      onToolEvent: (event) => site.write({ event, type: "harness-tool" }),
      ...(local.principalAttributes === undefined
        ? {}
        : { principalAttributes: local.principalAttributes }),
      profileForMode: (resolvedRuntimeMode) =>
        resolveLocalProfile(
          options,
          limit,
          resolvedRuntimeMode,
          executor.harness,
          requestedRuntimeMode
        ),
      ...(providerInstanceId === undefined ? {} : { providerInstanceId }),
      questionForProfile: local.questionForProfile,
      ...(site.observe === undefined ? {} : { record: site.observe }),
      ...(requestedRuntimeMode === undefined ? {} : { requestedRuntimeMode }),
      ...(deps.runtimeModeCeiling === undefined
        ? {}
        : { runtimeModeCeiling: deps.runtimeModeCeiling }),
      sessionId: id,
      signal,
      store: deps.sessions,
    });
    site.retain({ close: () => resolution.release() });
    retained = true;
    return deps.activities.attach(id, observed);
  } catch (error) {
    if (held && !retained) {
      resolution.release();
    }
    throw error;
  }
}

async function openLocalSession(
  deps: AgentsDeps,
  opening: Opening,
  meter: CostMeter | undefined
): Promise<SessionHarness | HarnessSession> {
  const {
    definition,
    execution,
    id,
    limit,
    mcp,
    options,
    prompt,
    resolution,
    site,
    skills,
  } = opening;
  if (execution?.localDriver !== undefined) {
    return await openLocalDriverSession(deps, opening, {
      ...execution,
      localDriver: execution.localDriver,
    });
  }
  const controls = buildLocalControls(deps, site, id, options, limit, {
    nativeAutoReview: false,
    supportedRuntimeModes: PLAIN_API_SUPPORTED_RUNTIME_MODES,
  });
  const opened = heldText(resolution, site, {
    ...(limit?.kind === "native" ? { nativeMaxTurns: limit.turns } : {}),
    workingDirectory: options.cwd ?? workingDirectory(site.cwd),
  });
  const model = meter ? meter.wrap(opened) : opened;
  const spec: AgentSpec = {
    id: definition.id,
    ...(mcp.length === 0 ? {} : { mcp: mcp.map((client) => client.id) }),
    model: resolution.model,
    prompt,
    provider: resolution.provider,
    skills: skills.map((skill) => skill.name),
  };
  return await createAgentPreset(spec, {
    authorization: controls.authorization,
    mcp: (ids) =>
      Promise.resolve(
        composeTools(
          ...mcp
            .filter((client) => ids.includes(client.id))
            .map((client) => client.tools())
        )
      ),
    model: () => model,
    observe: turnObserver(deps.models, site),
    skills: () => Promise.resolve(skills),
    store: deps.sessions,
  }).createSession({
    authorization: controls.authorization,
    checkpointSteps: true,
    compaction: resolveCompaction(options.compaction, model),
    model,
    sessionId: id,
    settings: {
      ...(controls.approvalHook === undefined
        ? {}
        : { approvalHook: controls.approvalHook }),
      onApprovalRequest: async (request) => {
        site.write({ request, type: "harness-approval" });
        await controls.onApprovalRequest?.(request);
      },
      ...(controls.principalAttributes === undefined
        ? {}
        : { principalAttributes: controls.principalAttributes }),
      profile: controls.profile,
    },
    tools: {
      ask_user: createHarnessQuestionTool({
        question: controls.question,
        sessionId: id,
      }),
    },
  });
}

function readReportedCost(
  read: Provider["reportedCallCost"],
  metadata: SessionMessage["metadata"]
): ReportedCost | undefined {
  if (!(read && metadata?.providerOptions)) {
    return undefined;
  }
  try {
    const cost = read(metadata.providerOptions as SharedV4ProviderMetadata);
    return cost &&
      Number.isFinite(cost.amount) &&
      cost.amount >= 0 &&
      cost.reference.trim()
      ? cost
      : undefined;
  } catch {
    return undefined;
  }
}

function retainSession<OUTPUT extends Output.Output>(
  harness: SessionHarness | HarnessSession,
  id: string,
  site: SessionSite,
  settings: AgentDefinition<OUTPUT>["settings"],
  {
    implementation,
    input,
    instance,
    meter,
    reportedCallCost,
  }: {
    readonly implementation: string | undefined;
    readonly input: KeptInput;
    readonly instance: string | undefined;
    readonly meter: CostMeter | undefined;
    readonly reportedCallCost: Provider["reportedCallCost"];
  }
): Session<OUTPUT> {
  const close =
    "close" in harness && harness.close
      ? harness.close.bind(harness)
      : undefined;
  let live: LiveSession | undefined;
  site.retain({
    close: async () => {
      live?.markClosed();
      live?.turn?.abort(new Error("the session closed"));
      try {
        await close?.();
      } finally {
        await live?.running?.catch(() => undefined);
      }
    },
  });
  const ref: SessionRef = {
    id,
    ...(implementation === undefined ? {} : { implementation }),
    ...input,
    ...(instance === undefined ? {} : { instance }),
    model: harness.route.id,
    ...(harness.route.provider === undefined
      ? {}
      : { provider: harness.route.provider }),
  };
  site.record(ref);
  const tracker = site.sessions;
  const tracked = tracker?.register({
    agentId: site.agent ?? site.source.definition,
    id,
    kind: site.sessionKind ?? "session",
    model: harness.route.id,
    ...(harness.route.provider === undefined
      ? {}
      : { provider: harness.route.provider }),
    ref,
    stepPath: site.source.path,
  });
  const { consume } = site;
  return wrapAgentSession(
    harness,
    ref,
    {
      ...site,
      ...(consume
        ? {
            consumed: (message, usage) =>
              consume(
                message,
                usage,
                ref,
                meter === undefined
                  ? readReportedCost(reportedCallCost, message.metadata)
                  : meter.take()
              ),
          }
        : {}),
      ...(tracked === undefined ? {} : { initialStats: tracked.stats }),
      ...(tracker === undefined
        ? {}
        : {
            onStatus: (status) => tracker.setStatus(id, status),
            onTurnComplete: (delta) => tracker.recordTurn(id, delta),
          }),
      track: (trackedLive) => {
        live = trackedLive;
      },
    },
    settings
  );
}

export class AgentsManager implements Agents {
  readonly #deps: AgentsDeps;
  readonly #closing = new AbortController();
  readonly #held = new Set<Closable>();
  readonly #seenFunctionAgents = new Map<string, object>();

  constructor(deps: AgentsDeps) {
    this.#deps = deps;
  }

  get models(): Models {
    return this.#deps.models;
  }

  get sessions(): SessionStore {
    return this.#deps.sessions;
  }

  #agentId(definition: AgentLike<Output.Output>): string {
    const id = this.#deps.agentIdOf?.(definition) ?? definition.id;
    const meta = (
      definition as { readonly [AGENT_META]?: { readonly define?: object } }
    )[AGENT_META];
    if (meta?.define !== undefined) {
      const seen = this.#seenFunctionAgents.get(id);
      if (seen !== undefined && seen !== meta.define) {
        throw new Error(
          `agent "${id}" already declared by another function; an agent declared with a function is identified by its export or explicit name, not by the values it closes over, so these two would share approvals and triggers. Name each with agent("name", fn) or export each with its own name`
        );
      }
      this.#seenFunctionAgents.set(id, meta.define);
    }
    return id;
  }

  async session<OUTPUT extends Output.Output = never>(
    definition: AgentLike<OUTPUT>,
    options: SessionOptions = {}
  ): Promise<Session<OUTPUT>> {
    validateSessionOptions(options);
    const agentId = this.#agentId(definition);
    return await openSession(
      this.#deps,
      this.#directSite(agentId, (closable) => this.#held.add(closable)),
      definition,
      options,
      agentId
    );
  }

  forRun(run: {
    readonly id: string;
    readonly name: string;
    retain(closable: Closable): void;
    readonly signal: AbortSignal;
  }): Agents {
    return this.#agents((agentId) =>
      hostSite({
        consume: consumer(
          this.#deps,
          inRun(
            { definition: run.name, path: [run.name], runId: run.id },
            agentId
          )
        ),
        cwd: this.#deps.cwd,
        ...this.#observing(run.id),
        retain: (closable) => run.retain(closable),
        signal: run.signal,
        source: { definition: run.name, path: [run.name], runId: run.id },
      })
    );
  }

  turns(args?: ManagerArgs): AgentTurns {
    const open = (definition: AgentLike<Output.Output>) =>
      this.#turn(definition, args);
    return {
      generate: async (definition, input, options) => {
        const turn = open(definition);
        const replayed = await turn.replayed();
        if (replayed) {
          return replyOf(replayed);
        }
        try {
          const session = await turn.session();
          const reply = await session.generate(input, options);
          turn.record(reply);
          return reply;
        } finally {
          await turn.close();
        }
      },
      stream: (definition, input, options) => {
        const opening = (async () => {
          const turn = open(definition);
          const replayed = await turn.replayed();
          if (replayed) {
            return replayedStream(replyOf(replayed));
          }
          try {
            const stream = (await turn.session()).stream(input, options);
            Promise.all([stream.message, stream.output])
              .then(([message]) => turn.record(message))
              .catch(() => undefined)
              .finally(() => turn.close());
            return stream;
          } catch (error) {
            await turn.close();
            throw error;
          }
        })();
        return deferredStream(opening);
      },
    };
  }

  #turn(definition: AgentLike<Output.Output>, args?: ManagerArgs) {
    const agentId = this.#agentId(definition);
    const held = new Set<Closable>();
    const claim = args?.scope.claim(args.frame, TURN_KIND);
    const recorded = claim && args?.scope.ledger.get<RecordedTurn>(claim.key);
    const source: Source | undefined = args && {
      definition: args.frame.path[0] ?? agentId,
      path: [...args.frame.path],
      runId: args.scope.id,
    };
    const sessions =
      args === undefined
        ? undefined
        : (ambient.currentWorkflow.get()?.sessions ?? args.scope.sessions);
    const site: SessionSite =
      args && source
        ? {
            agent: agentId,
            consume: consumer(this.#deps, inRun(source, agentId)),
            ...this.#observing(args.scope.id),
            cwd: args.scope.cwd,
            parent: args.scope.session.id,
            record: () => undefined,
            retain: (closable) => held.add(closable),
            sessionKind: "turn",
            ...(sessions === undefined ? {} : { sessions }),
            signal: () => args.frame.signal,
            source,
            takeResume: () => undefined,
            work: args.frame.work,
            write: args.write,
          }
        : this.#directSite(agentId, (closable) => held.add(closable));
    return {
      close: async () => {
        await Promise.allSettled([...held].map((closable) => closable.close()));
      },
      record: (message: SessionMessage) => {
        if (claim && message.status === "complete") {
          args?.scope.ledger.set(claim.key, {
            agent: agentId,
            message: message.id,
            path: [...args.frame.path],
            session: message.sessionId,
          } satisfies RecordedTurn);
        }
      },
      replayed: async (): Promise<SessionMessage | undefined> => {
        if (!recorded) {
          return;
        }
        const messages = await this.#deps.sessions.listMessages(
          recorded.session
        );
        return messages.find((message) => message.id === recorded.message);
      },
      session: async () => {
        const drilled = await drillSessionOptions({}, args);
        validateSessionOptions(drilled);
        return openSession(this.#deps, site, definition, drilled, agentId);
      },
    };
  }

  #directSite(
    agentId: string,
    retain: (closable: Closable) => void
  ): SessionSite {
    return {
      consume: consumer(this.#deps, { agentId }),
      cwd: this.#deps.cwd,
      record: () => undefined,
      retain,
      signal: () => this.#closing.signal,
      source: { definition: agentId, path: [], runId: DIRECT },
      takeResume: () => undefined,
      write: () => undefined,
    };
  }

  scoped(args: ManagerArgs): Agents {
    return this.#agents(
      (agentId) => {
        const active = executionArgs(args);
        const { observe } = this.#observing(active.scope.id);
        return frameSite(this.#deps, active, agentId, observe);
      },
      () => executionArgs(args)
    );
  }

  #agents(
    siteFor: (agentId: string) => SessionSite,
    resolveArgs?: () => ManagerArgs
  ): Agents {
    return {
      session: async (definition, options = {}) => {
        const drilled = await drillSessionOptions(options, resolveArgs?.());
        validateSessionOptions(drilled);
        const agentId = this.#agentId(definition);
        return await openSession(
          this.#deps,
          siteFor(agentId),
          definition,
          drilled,
          agentId
        );
      },
    };
  }

  #observing(runId: string): { readonly observe?: RecordObservation } {
    const { observe } = this.#deps;
    return observe === undefined
      ? {}
      : { observe: (observation) => observe(runId, observation) };
  }

  async close(): Promise<void> {
    this.#closing.abort(new Error("the engine was disposed"));
    try {
      await Promise.allSettled([...this.#held].map((held) => held.close()));
    } finally {
      this.#held.clear();
      await this.#deps.models.dispose();
    }
  }
}
