import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeMcpClient } from "@foundry/agents/node";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { Artifacts } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { stopOrphans } from "@foundry/lib/node/orphans";
import { createContainers, stageCopyOnWrite } from "@foundry/sandbox/node";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { createFakeDriver } from "@foundry/sandbox/testing";
import { createModelsDevFeed } from "@foundry/usage/pricing";
import { workspaces } from "@foundry/workspaces/node";
import { type GitRun, git } from "@foundry/workspaces/node/git";
import { Catalog, type CollectInput } from "~/authoring/catalog";
import { declareCatalog } from "~/create";
import { Engine as DatabaseEngine } from "~/entries/engine";
import { commandRunner } from "~/host/command";
import { environmentSnapshot } from "~/host/environment";
import { readFeedMedia, resolveFeedMedia } from "~/host/feed-media";
import { NODE_OWNER_LIVENESS } from "~/host/liveness";
import { workspacePromptSources } from "~/host/prompt-sources";
import { SANDBOX_HARNESSES } from "~/host/sandbox/credentials";
import { FIRST_PARTY_DRIVERS } from "~/host/sandbox/drivers";
import { prepareSandbox } from "~/host/sandbox/prepare";
import { skillResolver } from "~/host/skills";
import { ensureWorktreeDir, nodeGitAt } from "~/host/workspaces";
import { Registry } from "~/lib/definitions/registry";
import type { EngineOptions } from "~/lib/engine";
import { Engine } from "~/lib/engine";
import { MemoryWorkspaceRecords } from "~/lib/events/records";
import type { TurnExecutorRef } from "~/lib/managers/cli-harnesses";
import { FileRunOutputSink } from "~/storage/output";
import type { MockOptions, Reply } from "./echo";
import { CLAUDE_CODE, CODEX } from "./harnesses";
import { mockModels } from "./mock";

const NO_HOME = join(tmpdir(), "marbles-test-no-home");

function echoGit(print: (line: string) => void): GitRun {
  return (cwd, args) => {
    print(`[git] ${cwd}: git ${args.join(" ")}`);
    return Promise.resolve("");
  };
}

export interface TestEngineOptions extends Partial<EngineOptions> {
  readonly catalog?: Catalog;
  readonly collect?: CollectInput;
  readonly executors?: readonly TurnExecutorRef[];
  readonly hold?: MockOptions["hold"];
  readonly live?: boolean;
  readonly reply?: Reply;
}

export function testInstances(
  options: TestEngineOptions = {}
): Pick<
  EngineOptions,
  "artifacts" | "containers" | "git" | "models" | "sessions" | "workspaces"
> {
  const gitOptions =
    options.git ?? (options.live ? {} : { run: echoGit(() => undefined) });
  return {
    artifacts:
      options.artifacts ?? new Artifacts({ store: new MemoryArtifactStore() }),
    containers:
      options.containers ??
      (() =>
        Promise.resolve(
          createContainers({
            driver: createFakeDriver() as never,
            instanceLabel: "marbles-test",
            store: new MemoryContainerStore(),
          })
        )),
    git: gitOptions,
    models:
      options.models ??
      mockModels(
        options.executors ?? [CLAUDE_CODE, CODEX],
        options.reply ?? (({ prompt }) => prompt),
        options.hold === undefined ? {} : { hold: options.hold }
      ),
    sessions: options.sessions ?? new MemorySessionStore(),
    workspaces: options.workspaces ?? workspaces().extend(git(gitOptions)),
  };
}

export function testEngine(options: TestEngineOptions = {}): Engine {
  const {
    catalog: givenCatalog,
    collect,
    executors: _executors,
    hold: _hold,
    live: _live,
    reply: _reply,
    ...given
  } = options;
  const root = given.root ?? process.cwd();
  const workspaceId = given.workspaceId ?? "test";
  const home = given.home ?? NO_HOME;
  const environment = given.environment ?? environmentSnapshot();
  const modelsDevUrl = Object.hasOwn(environment, "FOUNDRY_MODELS_DEV_URL")
    ? environment.FOUNDRY_MODELS_DEV_URL
    : undefined;
  const instances = testInstances(options);
  const effective =
    givenCatalog ??
    (collect === undefined ? undefined : Catalog.collect(collect));
  const mergedDefaults = {
    ...effective?.executionDefaults(),
    ...given.defaults,
  };
  const hasDefaults = Object.keys(mergedDefaults).length > 0;
  const engineOptions: EngineOptions = {
    commandRunner,
    createMcpClient: createNodeMcpClient,
    ...(hasDefaults ? { defaults: mergedDefaults } : {}),
    ensureWorktreeDir,
    environment,
    gitAt: nodeGitAt(instances.git),
    home,
    liveness: NODE_OWNER_LIVENESS,
    ...(given.dataDir === undefined
      ? {}
      : { outputSink: new FileRunOutputSink(given.dataDir) }),
    ...(given.priceFeed === undefined
      ? {
          priceFeed: createModelsDevFeed(
            modelsDevUrl === undefined ? {} : { url: modelsDevUrl }
          ),
        }
      : {}),
    promptSources: workspacePromptSources({ home }),
    readFeedMedia,
    resolveFeedMedia,
    root,
    sandboxSetup: {
      descriptors: SANDBOX_HARNESSES,
      drivers: FIRST_PARTY_DRIVERS,
      prepareSandbox,
    },
    skills: skillResolver({ home, workspace: root }),
    stageCopyOnWrite,
    stopOrphans,
    workspaceId,
    worktrees: DatabaseEngine.worktreesFor(given.dataDir),
    ...given,
    ...(hasDefaults ? { defaults: mergedDefaults } : {}),
    ...instances,
  };
  const { dataDir } = engineOptions;
  const engine =
    dataDir === undefined
      ? new Engine(engineOptions)
      : new DatabaseEngine({
          records: new MemoryWorkspaceRecords({
            scope: engineOptions.workspaceId,
          }),
          ...engineOptions,
        });
  if (effective !== undefined) {
    declareCatalog(engine, effective);
  }
  return engine;
}

export function startEngine(options: TestEngineOptions = {}): Promise<Engine> {
  return testEngine(options).start();
}

export function declared(input: Catalog | CollectInput): Registry {
  const registry = new Registry();
  declareCatalog(
    registry,
    input instanceof Catalog ? input : Catalog.collect(input)
  );
  return registry;
}
