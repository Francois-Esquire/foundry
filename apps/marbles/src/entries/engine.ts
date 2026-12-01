import { lstatSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createNodeMcpClient } from "@foundry/agents/node";
import { stopOrphans } from "@foundry/lib/node/orphans";
import { stageCopyOnWrite } from "@foundry/sandbox/node";
import { createModelsDevFeed } from "@foundry/usage/pricing";
import { withWorkspaceDatabase } from "~/database/managed";
import { installNodeContextRuntime } from "~/host/async-context";
import { commandRunner } from "~/host/command";
import { environmentSnapshot } from "~/host/environment";
import { readFeedMedia, resolveFeedMedia } from "~/host/feed-media";
import { guestAuth } from "~/host/guest/credentials";
import { FIRST_PARTY_DRIVERS } from "~/host/guest/drivers";
import { prepareGuest } from "~/host/guest/prepare";
import { NODE_OWNER_LIVENESS } from "~/host/liveness";
import { workspacePromptSources } from "~/host/prompt-sources";
import { skillResolver } from "~/host/skills";
import {
  ensureWorktreeDir,
  localWorkspaces,
  nodeGitAt,
} from "~/host/workspaces";
import type { EngineOptions } from "~/lib/engine";
import { Engine as LibEngine } from "~/lib/engine";
import { inTurn } from "~/lib/shared/in-turn";
import { FileRunOutputSink } from "~/state/output";

installNodeContextRuntime();

function resolveCanonicalSync(target: string): string {
  const resolved = resolve(target);
  let current = resolved;
  for (;;) {
    try {
      const realAncestor = realpathSync(current);
      const tail = relative(current, resolved);
      return tail === "" ? realAncestor : join(realAncestor, tail);
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        return resolved;
      }
      current = parent;
    }
  }
}

const STICKY_BIT_MASK = 0o1000;
const WORLD_WRITE_MASK = 0o002;

function isSafeCandidateDirSync(candidate: string): boolean {
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(candidate);
  } catch {
    return true;
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    return false;
  }
  if (typeof process.getuid !== "function") {
    return true;
  }
  // biome-ignore lint/suspicious/noBitwiseOperators: POSIX mode bitmask checks sticky bit.
  const isSticky = (info.mode & STICKY_BIT_MASK) !== 0;
  // biome-ignore lint/suspicious/noBitwiseOperators: POSIX mode bitmask checks world-writable bit.
  const isWorldWritable = (info.mode & WORLD_WRITE_MASK) !== 0;
  const isRootSticky = info.uid === 0 && isSticky;
  const isOwnedPrivate = info.uid === process.getuid() && !isWorldWritable;
  return isRootSticky || isOwnedPrivate;
}

function isWithinPath(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel === "" ||
    !(
      rel === ".." ||
      rel.startsWith(`..${sep}`) ||
      rel.startsWith("../") ||
      isAbsolute(rel)
    )
  );
}

function withNodeDefaults(
  options: EngineOptions,
  state: string | undefined
): EngineOptions {
  const home = options.home ?? homedir();
  const environment = options.environment ?? environmentSnapshot();
  const modelsDevUrl = Object.hasOwn(environment, "FOUNDRY_MODELS_DEV_URL")
    ? environment.FOUNDRY_MODELS_DEV_URL
    : undefined;
  const outputSink =
    options.outputSink ??
    (state === undefined ? undefined : new FileRunOutputSink(state));
  const cowMounts = Engine.cowMountsFor(state, [options.root]);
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
      guestAuth,
      prepareGuest,
    },
    skills: skillResolver({ home, workspace: options.root }),
    stageCopyOnWrite: (source, stageOptions) =>
      stageCopyOnWrite(source, { ...stageOptions, stagingRoot: cowMounts }),
    stopOrphans,
    workspaces: localWorkspaces(options.git ?? {}),
    worktrees: Engine.worktreesFor(state),
    ...options,
    ...(outputSink === undefined ? {} : { outputSink }),
    priceFeed:
      options.priceFeed ??
      createModelsDevFeed(
        modelsDevUrl === undefined ? {} : { url: modelsDevUrl }
      ),
  };
}

export class Engine extends LibEngine {
  readonly #release: () => Promise<void>;
  #disposing: Promise<void> | undefined;

  static cowMountsFor(
    state: string | undefined,
    excludedRoots: readonly string[] = []
  ): string {
    const canonicalExcluded = excludedRoots.map(resolveCanonicalSync);
    const uidSuffix =
      typeof process.getuid === "function"
        ? `-${String(process.getuid())}`
        : "";
    const tempName = `marbles-cow-mounts${uidSuffix}`;
    const candidates = [
      ...(state === undefined ? [] : [join(state, "cow-mounts")]),
      join(homedir(), ".cache", "marbles", "cow-mounts"),
      join(tmpdir(), tempName),
      ...(process.platform === "win32"
        ? []
        : [join("/var/tmp", tempName), join("/tmp", tempName)]),
    ];
    for (const candidate of candidates) {
      const canonicalCandidate = resolveCanonicalSync(candidate);
      const insideExcluded = canonicalExcluded.some((root) =>
        isWithinPath(root, canonicalCandidate)
      );
      if (!insideExcluded && isSafeCandidateDirSync(candidate)) {
        return candidate;
      }
    }
    return candidates.at(-1) as string;
  }

  static override worktreesFor(state: string | undefined): string {
    return join(state ?? join(tmpdir(), "marbles"), "worktrees");
  }

  constructor(options: EngineOptions) {
    const { state } = LibEngine.persistence(options);
    const withHostDefaults = withNodeDefaults(options, state);
    const kept =
      state === undefined
        ? undefined
        : withWorkspaceDatabase({ ...withHostDefaults, state });
    super(kept?.options ?? withHostDefaults);
    this.#release = kept?.release ?? (() => Promise.resolve());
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
