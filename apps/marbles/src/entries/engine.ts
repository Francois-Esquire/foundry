import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createNodeMcpClient } from "@foundry/agents/node";
import { stopOrphans } from "@foundry/lib/node/orphans";
import { DEFAULT_SANDBOX_WORKING_DIRECTORY } from "@foundry/sandbox";
import { resolveHostMountSpecs, stageCopyOnWrite } from "@foundry/sandbox/node";
import { createModelsDevFeed } from "@foundry/usage/pricing";
import { withWorkspaceDatabase } from "~/database/managed";
import { installNodeContextRuntime } from "~/host/async-context";
import { commandRunner } from "~/host/command";
import { prepareCowMountRoot, selectCowMountRoot } from "~/host/cow-mounts";
import { environmentSnapshot } from "~/host/environment";
import { readFeedMedia, resolveFeedMedia } from "~/host/feed-media";
import { GUEST_HARNESSES } from "~/host/guest/credentials";
import { FIRST_PARTY_DRIVERS } from "~/host/guest/drivers";
import { prepareGuest } from "~/host/guest/prepare";
import { NODE_OWNER_LIVENESS } from "~/host/liveness";
import { allowedMountRoots, isTrustedWorktreeMount } from "~/host/mounts";
import { workspacePromptSources } from "~/host/prompt-sources";
import { skillResolver } from "~/host/skills";
import { createGatedUsage } from "~/host/usage-access";
import {
  ensureWorktreeDir,
  localWorkspaces,
  nodeGitAt,
} from "~/host/workspaces";
import type { CatalogIdentity, EngineOptions } from "~/lib/engine";
import { Engine as LibEngine } from "~/lib/engine";
import { inTurn } from "~/lib/shared/in-turn";
import { FileRunOutputSink } from "~/state/output";
import { defaultStateRoot } from "~/state/workspace";

installNodeContextRuntime();

function withNodeDefaults(
  options: EngineOptions,
  state: string | undefined,
  catalogRef: { current: CatalogIdentity | undefined }
): EngineOptions {
  const home = options.home ?? homedir();
  const environment = options.environment ?? environmentSnapshot();
  const modelsDevUrl = Object.hasOwn(environment, "FOUNDRY_MODELS_DEV_URL")
    ? environment.FOUNDRY_MODELS_DEV_URL
    : undefined;
  const outputSink =
    options.outputSink ??
    (state === undefined
      ? undefined
      : new FileRunOutputSink(
          defaultStateRoot(state, options.root, options.workspaceId)
        ));
  const worktrees = options.worktrees ?? Engine.worktreesFor(state);
  const extraWorktreeRoots = new Set<string>();
  const priceFeed =
    options.priceFeed ??
    createModelsDevFeed(
      modelsDevUrl === undefined ? {} : { url: modelsDevUrl }
    );
  const providerUsage =
    options.providerUsage ??
    (options.providers === undefined
      ? createGatedUsage({
          catalog: priceFeed.current,
          environment,
          home,
          root: options.root,
          ...(state === undefined ? {} : { stateDir: state }),
          workspaceId: options.workspaceId,
        })
      : undefined);
  return {
    commandRunner,
    createMcpClient: createNodeMcpClient,
    ensureWorktreeDir,
    environment,
    gitAt: nodeGitAt(options.git),
    liveness: NODE_OWNER_LIVENESS,
    promptSources: workspacePromptSources({ home }),
    readFeedMedia,
    resolveFeedMedia,
    sandboxGuest: {
      drivers: FIRST_PARTY_DRIVERS,
      guests: GUEST_HARNESSES,
      prepareGuest,
    },
    skills: skillResolver({ home, workspace: options.root }),
    stageCopyOnWrite: async (source, stageOptions) => {
      const declared = [...(catalogRef.current?.workspaces ?? [])].map((path) =>
        resolve(options.root, path)
      );
      const trustedRoots = allowedMountRoots([
        options.root,
        worktrees,
        ...declared,
        ...extraWorktreeRoots,
      ]);
      await resolveHostMountSpecs(
        [
          {
            access: "read-only",
            id: "workspace",
            source: { kind: "host-directory", path: source },
            target: DEFAULT_SANDBOX_WORKING_DIRECTORY,
          },
        ],
        trustedRoots
      );
      const stagingRoot = prepareCowMountRoot(state, [options.root, source]);
      return await stageCopyOnWrite(source, { ...stageOptions, stagingRoot });
    },
    stopOrphans,
    workspaces: localWorkspaces(options.git ?? {}),
    worktrees,
    ...options,
    onTrustWorktreeRoot: (dir) => {
      if (isTrustedWorktreeMount(dir, options.root)) {
        extraWorktreeRoots.add(dir);
        options.onTrustWorktreeRoot?.(dir);
      }
    },
    ...(outputSink === undefined ? {} : { outputSink }),
    priceFeed,
    ...(providerUsage === undefined ? {} : { providerUsage }),
  };
}

export class Engine extends LibEngine {
  readonly #catalogRef: { current: CatalogIdentity | undefined };
  readonly #release: () => Promise<void>;
  #disposing: Promise<void> | undefined;

  static cowMountsFor(
    state: string | undefined,
    excludedRoots: readonly string[] = []
  ): string {
    return selectCowMountRoot(state, excludedRoots);
  }

  static override worktreesFor(state: string | undefined): string {
    return join(state ?? join(tmpdir(), "marbles"), "worktrees");
  }

  constructor(options: EngineOptions) {
    const { state } = LibEngine.persistence(options);
    const catalogRef: { current: CatalogIdentity | undefined } = {
      current: options.catalog,
    };
    const withHostDefaults = withNodeDefaults(options, state, catalogRef);
    const kept =
      state === undefined
        ? undefined
        : withWorkspaceDatabase({ ...withHostDefaults, state });
    super(kept?.options ?? withHostDefaults);
    this.#catalogRef = catalogRef;
    this.#release = kept?.release ?? (() => Promise.resolve());
  }

  override bindCatalog(catalog: CatalogIdentity): void {
    this.#catalogRef.current = catalog;
    super.bindCatalog(catalog);
  }

  override dispose(): Promise<void> {
    this.#disposing ??= this.#dispose();
    return this.#disposing;
  }

  #dispose(): Promise<void> {
    return inTurn(
      () => super.dispose(),
      () => this.#release(),
      "Failed to dispose the engine and give up its database"
    );
  }
}
