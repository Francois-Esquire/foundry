import type { SessionStore } from "@foundry/agents/store";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { Authorization } from "@foundry/authorization";
import { MemoryAuthorizationStore } from "@foundry/authorization/store/memory";
import type { Models } from "@foundry/models";
import type { Usage } from "@foundry/usage";
import type { ModelsDevCatalogSource } from "@foundry/usage/pricing";
import type { Output } from "ai";
import type { AutomationService } from "~/lib/automation";
import type { AutomationStore } from "~/lib/automation/store";
import { MemoryAutomationStore } from "~/lib/automation/store";
import type { Exec } from "~/lib/commands";
import type { Bindings, HostBindings } from "~/lib/definitions/bindings";
import type { AgentLike } from "~/lib/definitions/types";
import type { EngineOptions } from "~/lib/engine";
import type { WorktreeEvent } from "~/lib/events/source";
import type { Executions } from "~/lib/executions";
import type { ExecutionStore } from "~/lib/executions/store";
import { MemoryExecutionStore } from "~/lib/executions/store";
import type { FeedPublisher } from "~/lib/feed";
import { AgentsManager } from "~/lib/managers/agents";
import type { ArtifactsManager } from "~/lib/managers/artifacts";
import { selectExecutor } from "~/lib/managers/executor";
import type { RunsSource } from "~/lib/managers/runs";
import { engineRuns, scopedRuns } from "~/lib/managers/runs";
import type { SandboxesManager } from "~/lib/managers/sandboxes";
import type { WorkspacesManager } from "~/lib/managers/workspaces";
import type { ExecutionContext } from "~/lib/runs/context";
import { createRunEnvironment } from "~/lib/runs/environment";
import type { ReadonlyRunScopes, RecordedScope } from "~/lib/runs/scope";
import { workingDirectory } from "~/lib/runs/scope";
import type { RunStore } from "~/lib/runs/store";
import { MemoryRunStore } from "~/lib/runs/store";
import type { HarnessActivities } from "~/lib/sandbox/activities";
import { HarnessInteractions } from "~/lib/sandbox/interactions";
import type { TriggerStore } from "~/lib/schedule/store";
import { MemoryTriggerStore } from "~/lib/schedule/store";
import { createLog } from "~/lib/shared/log";
import type { UsageLedger } from "~/lib/usage";
import type { RunRecorded, SessionListing } from "~/lib/usage/evidence";
import { listsSessions } from "~/lib/usage/evidence";
import type { UsageStore } from "~/lib/usage/store";
import { MemoryUsageStore } from "~/lib/usage/store";

export function contextOf(
  options: EngineOptions,
  spawned: string | undefined,
  currentModels: () => Models | undefined,
  currentUsage: () => Usage | undefined,
  agentIdOf?: (agent: AgentLike<Output.Output>) => string | undefined
): ExecutionContext {
  return {
    ...(agentIdOf === undefined ? {} : { agentIdOf }),
    cwd: options.cwd ?? options.root,
    environment: options.environment ?? {},
    get models() {
      return currentModels();
    },
    get providerUsage() {
      return currentUsage();
    },
    ...(spawned === undefined ? {} : { spawned }),
    workspaceId: options.workspaceId,
  };
}

export function sessionListing(
  sessions: SessionStore,
  usage: UsageStore
): { readonly stamps?: SessionListing } {
  if (listsSessions(sessions)) {
    return { stamps: () => sessions.stamps() };
  }
  const outlives = !(
    sessions instanceof MemorySessionStore || usage instanceof MemoryUsageStore
  );
  return outlives ? { stamps: "unavailable" } : {};
}

export function storesOf(options: EngineOptions): {
  readonly automations: AutomationStore;
  readonly executions: ExecutionStore;
  readonly runs: RunStore;
  readonly triggers: TriggerStore;
  readonly usage: UsageStore;
} {
  return {
    automations: options.automationStore ?? new MemoryAutomationStore(),
    executions: options.executionStore ?? new MemoryExecutionStore(),
    runs: options.runs ?? new MemoryRunStore(),
    triggers: options.triggers ?? new MemoryTriggerStore(),
    usage: options.usageStore ?? new MemoryUsageStore(),
  };
}

export function recordedIn(
  scopes: ReadonlyRunScopes,
  runs: RunStore
): (runId: string) => Promise<RunRecorded> {
  return async (runId) => {
    const scope = scopes.get(runId);
    if (scope) {
      return { ledger: scope.ledger.toJSON(), session: scope.session.id };
    }
    try {
      return await runs.recorded(runId);
    } catch {
      return "unreadable";
    }
  };
}

export function storedScopes(
  runs: RunStore
): (runId: string) => Promise<RecordedScope | undefined> {
  return async (runId) => {
    const stored = await runs.recorded(runId);
    if (stored.session === undefined) {
      return;
    }
    return {
      ledger: stored.ledger,
      ...(stored.literals === undefined ? {} : { literals: stored.literals }),
      session: { id: stored.session },
    };
  };
}

export function authorizationOf(options: EngineOptions): Authorization {
  return (
    options.authorization ??
    new Authorization({
      store: options.authorizationStore ?? new MemoryAuthorizationStore(),
    })
  );
}

export function interactionsOf(
  options: EngineOptions,
  feed: FeedPublisher,
  authorization: Authorization
): HarnessInteractions {
  return new HarnessInteractions({
    askable: options.askable ?? false,
    authorization,
    feed,
    sessions: options.sessions,
  });
}

export function agentsOf(
  options: EngineOptions,
  parts: {
    readonly activities: HarnessActivities;
    readonly agentIdOf?: (
      agent: AgentLike<Output.Output>
    ) => string | undefined;
    readonly declaredAgents?: () => ReadonlySet<string> | undefined;
    readonly authorization: Authorization;
    readonly automations: AutomationService;
    readonly catalog?: ModelsDevCatalogSource;
    readonly context: ExecutionContext;
    readonly executions: Executions;
    readonly interactions: HarnessInteractions;
    readonly sandboxes: SandboxesManager;
    readonly usage: UsageLedger;
  }
): AgentsManager {
  const { models, providers, sessions, workspaceId } = options;
  const print = options.print ?? (() => undefined);
  return new AgentsManager({
    activities: parts.activities,
    ...(parts.agentIdOf === undefined ? {} : { agentIdOf: parts.agentIdOf }),
    ...(parts.declaredAgents === undefined
      ? {}
      : { declaredAgents: parts.declaredAgents }),
    authorization: parts.authorization,
    ...(options.autoApprovalHook === undefined
      ? {}
      : { autoApprovalHook: options.autoApprovalHook }),
    automations: parts.automations,
    billingOf: (provider) => providers?.instance(provider)?.usage?.billing,
    ...(parts.catalog === undefined ? {} : { catalog: parts.catalog }),
    containerOf: (sandbox) => parts.sandboxes.containerOf(sandbox),
    context: parts.context,
    ...(options.createMcpClient === undefined
      ? {}
      : { createMcpClient: options.createMcpClient }),
    defaultExecutor: () =>
      selectExecutor(models, (id) => providers?.executionOf(id)),
    dialectOf: (provider) => providers?.dialectOf(provider),
    dialects: () => providers?.dialects() ?? [],
    executionOf: (provider) => providers?.executionOf(provider),
    ...(providers
      ? {
          instanceOf: (provider: string) => providers.identityOf(provider),
        }
      : {}),
    cwd: parts.context.cwd,
    implementationOf: (provider) =>
      providers
        ?.list()
        .find((entry) => entry.id === provider && entry.position !== undefined)
        ?.plugin,
    interactions: parts.interactions,
    models,
    observe: (runId, observation) =>
      parts.executions.observe(runId, observation),
    ...(options.promptSources === undefined
      ? {}
      : { promptSources: options.promptSources }),
    requireProviders: () => providers?.require(),
    ...(options.runtimeModeCeiling === undefined
      ? {}
      : { runtimeModeCeiling: options.runtimeModeCeiling }),
    ...(options.sandboxGuest === undefined
      ? {}
      : { sandboxGuest: options.sandboxGuest }),
    sessions,
    skills: options.skills ?? (() => Promise.resolve([])),
    undefinedProvider: (id) => providers?.undefinedProvider(id),
    usage: { ledger: parts.usage, workspaceId },
    warn: (message) => print(`[agents] ${message}`),
  });
}

export function bindingsOf(
  options: EngineOptions,
  parts: {
    readonly agents: AgentsManager;
    readonly artifacts: ArtifactsManager;
    readonly catalogue?: HostBindings["catalogue"];
    readonly context: ExecutionContext;
    readonly emitWorktreeEvent?: (event: WorktreeEvent) => Promise<void>;
    readonly print: (line: string) => void;
    readonly runs: RunsSource;
    readonly sandboxes: SandboxesManager;
    readonly triggers: TriggerStore;
    readonly trustWorktreeRoot?: (canonicalRoot: string) => Promise<void>;
    readonly workspaces: WorkspacesManager;
  }
): Bindings {
  const { context, print } = parts;
  return {
    agents: (args) => parts.agents.scoped(args),
    artifacts: (args) => parts.artifacts.scoped(args),
    context,
    ...(parts.emitWorktreeEvent === undefined
      ? {}
      : { emitWorktreeEvent: parts.emitWorktreeEvent }),
    environment: (request) =>
      createRunEnvironment({
        ...(request.adopt === undefined ? {} : { adopt: request.adopt }),
        ...(request.config === undefined ? {} : { config: request.config }),
        ...(options.defaults === undefined
          ? {}
          : { defaults: options.defaults }),
        ...(request.input === undefined ? {} : { input: request.input }),
        ...(request.kind === undefined ? {} : { kind: request.kind }),
        ...(request.legacyPath === undefined
          ? {}
          : { legacyPath: request.legacyPath }),
        ledger: request.scope.ledger,
        name: request.name,
        ...(parts.emitWorktreeEvent === undefined
          ? {}
          : { onWorktreeEvent: parts.emitWorktreeEvent }),
        ...(request.parent === undefined ? {} : { parent: request.parent }),
        path: request.path,
        root: options.cwd ?? options.root,
        runId: request.scope.id,
        sandboxes: parts.sandboxes,
        signal: () => request.scope.signal,
        ...(parts.trustWorktreeRoot === undefined
          ? {}
          : { trustMountRoot: parts.trustWorktreeRoot }),
        workspaces: parts.workspaces,
      }),
    exec: ({ frame, scope, write }) => {
      if (options.commandRunner === undefined) {
        const unavailable: Exec = () => {
          throw new Error(
            "ctx.exec is not available: no commandRunner was configured on the engine"
          );
        };
        return unavailable;
      }
      return options.commandRunner({
        cwd: () => workingDirectory(scope.cwd),
        environment: context.environment,
        print,
        ...(context.spawned === undefined ? {} : { spawned: context.spawned }),
        signal: () => frame.signal,
        work: frame.work,
        write,
      });
    },
    host: {
      ...(parts.catalogue === undefined ? {} : { catalogue: parts.catalogue }),
      triggers: parts.triggers,
    },
    log: createLog((level, message) =>
      options.log
        ? options.log(level, message, { kind: "step" })
        : print(message)
    ),
    ...(options.resolveFeedMedia === undefined
      ? {}
      : {
          resolveFeedMedia: (path: string) =>
            options.resolveFeedMedia?.(path, options.root) ?? path,
        }),
    root: options.root,
    runs: (args) =>
      args === undefined
        ? engineRuns(parts.runs)
        : scopedRuns(parts.runs, args),
    sandboxes: (args) => parts.sandboxes.scoped(args),
    setupLog: (run) =>
      createLog((level, message) =>
        options.log
          ? options.log(level, message, {
              kind: "setup",
              runId: run.id,
              workflow: run.workflow,
            })
          : print(message)
      ),
    turns: (args) => parts.agents.turns(args),
    workspaces: (args) => parts.workspaces.scoped(args),
  };
}
