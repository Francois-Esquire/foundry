import type { Authorization } from "@foundry/authorization";
import type { ContainerLifetime, DriverCapabilities } from "@foundry/sandbox";
import { installationPrincipal } from "../access";
import type { ModuleVersion } from "../domain";
import { ModuleStoreConflictError } from "../errors";
import type { ModuleCapabilityProvider } from "../gateway/types";
import { isStrictModuleManifest, moduleSettingRequests } from "../manifest";
import type { ModuleCommands } from "../modules";
import {
  type ActivationCompatibilityFact,
  type ActivationPreflight,
  type ModuleRuntimeSupport,
  preflightModuleActivation,
} from "../preflight";
import {
  type ModuleSandboxSettings,
  resolveModuleSandboxLifetime,
  resolveModuleSettings,
} from "../settings";
import type { ModuleActivationInput, ModuleProgramLaunch } from "./contracts";

export interface ModulePlatformRuntimeSupport extends ModuleRuntimeSupport {
  readonly capabilities?: DriverCapabilities;
}

export class ModuleActivationRefusedError extends Error {
  override readonly name = "ModuleActivationRefusedError";
  readonly facts: readonly ActivationCompatibilityFact[];

  constructor(facts: readonly ActivationCompatibilityFact[]) {
    super(
      `The Version cannot start: ${facts.map((fact) => fact.detail).join("; ")}`
    );
    this.facts = facts;
  }
}

export function mergeContainerLifetime(
  base: ContainerLifetime | undefined,
  override: ContainerLifetime | undefined
): ContainerLifetime | undefined {
  const merged: {
    idleTimeoutMs?: number;
    ttlMs?: number;
    whenReleased?: "stop" | "keep";
  } = {
    ...(base?.idleTimeoutMs === undefined
      ? {}
      : { idleTimeoutMs: base.idleTimeoutMs }),
    ...(base?.ttlMs === undefined ? {} : { ttlMs: base.ttlMs }),
    ...(base?.whenReleased === undefined
      ? {}
      : { whenReleased: base.whenReleased }),
    ...(override?.idleTimeoutMs === undefined
      ? {}
      : { idleTimeoutMs: override.idleTimeoutMs }),
    ...(override?.ttlMs === undefined ? {} : { ttlMs: override.ttlMs }),
    ...(override?.whenReleased === undefined
      ? {}
      : { whenReleased: override.whenReleased }),
  };
  return Object.keys(merged).length === 0 ? undefined : Object.freeze(merged);
}

export function resolveActivationLifetime(
  launch: Pick<ModuleProgramLaunch, "lifetime">,
  sandbox?: ModuleSandboxSettings
): ContainerLifetime | undefined {
  return mergeContainerLifetime(
    resolveModuleSandboxLifetime(sandbox),
    launch.lifetime
  );
}

export function unsupportedSandboxCapabilities(input: {
  readonly capabilities: DriverCapabilities;
  readonly launch?: Pick<ModuleProgramLaunch, "files" | "lifetime">;
  readonly manifest: ModuleVersion["manifest"];
  readonly sandbox?: ModuleSandboxSettings;
}): ActivationCompatibilityFact[] {
  const { capabilities, launch, manifest } = input;
  const facts: ActivationCompatibilityFact[] = [];
  if ((capabilities.endpoints ?? []).length === 0) {
    facts.push({
      blocking: true,
      detail:
        "The host's sandbox driver does not support exposing Program endpoints",
      kind: "unsupported-requirement",
    });
  }
  if (
    capabilities.network !== undefined &&
    !capabilities.network.includes("none")
  ) {
    facts.push({
      blocking: true,
      detail:
        'The host\'s sandbox driver does not support isolated ("none") networking',
      kind: "unsupported-requirement",
    });
  }
  if (
    isStrictModuleManifest(manifest) &&
    manifest.network !== undefined &&
    capabilities.network !== undefined &&
    !capabilities.network.includes("allowlist")
  ) {
    facts.push({
      blocking: false,
      detail:
        "The host's sandbox driver does not support network allowlist egress",
      kind: "unsupported-requirement",
    });
  }
  const requiresDurablePersistence =
    launch?.files === "installation" ||
    requiredPersistenceOf(manifest) === "installation";
  const mounts = capabilities.mounts ?? [];
  if (
    requiresDurablePersistence &&
    !mounts.includes("host-directory") &&
    !mounts.includes("volume")
  ) {
    facts.push({
      blocking: true,
      detail:
        'The Module requires durable installation persistence ("installation"), which this host\'s sandbox driver cannot provide without host-directory or volume mounts',
      kind: "unsupported-requirement",
    });
  }
  let sandboxLifetime: ContainerLifetime | undefined;
  if (input.sandbox !== undefined) {
    try {
      sandboxLifetime = resolveModuleSandboxLifetime(input.sandbox);
    } catch {
      sandboxLifetime = undefined;
    }
  }
  const effectiveLifetime = mergeContainerLifetime(
    sandboxLifetime,
    launch?.lifetime
  );
  if (
    effectiveLifetime?.ttlMs !== undefined &&
    capabilities.lifetime?.ttl !== true
  ) {
    facts.push({
      blocking: true,
      detail:
        "The host's sandbox driver does not support container TTL enforcement",
      kind: "unsupported-requirement",
    });
  }
  if (
    effectiveLifetime?.idleTimeoutMs !== undefined &&
    capabilities.lifetime?.idle !== true
  ) {
    facts.push({
      blocking: true,
      detail:
        "The host's sandbox driver does not support container idle timeout enforcement",
      kind: "unsupported-requirement",
    });
  }
  return facts;
}

export async function validateModuleActivation(
  input: ModuleActivationInput,
  options: {
    readonly authorization?: Authorization;
    readonly runtime?: ModulePlatformRuntimeSupport;
    readonly store: Pick<
      ModuleCommands,
      "authorization" | "loadGatewayContext"
    >;
    readonly providers: readonly ModuleCapabilityProvider[];
  }
): Promise<ActivationPreflight> {
  const { installation, version, launch, settings } = input;
  const context = await options.store.loadGatewayContext(installation.id);
  if (
    !context ||
    context.installation.generation !== installation.generation ||
    context.installation.contentId !== version.contentId
  ) {
    throw new ModuleStoreConflictError(
      `Installation ${installation.id} no longer selects Content ${version.contentId} at generation ${installation.generation}`
    );
  }
  const basePreflight = await preflightModuleActivation({
    authorization: options.authorization ?? options.store.authorization,
    grants: context.grants,
    principal: installationPrincipal(installation, version),
    providers: options.providers,
    ...(options.runtime === undefined
      ? {}
      : { runtime: { storageBytes: options.runtime.storageBytes } }),
    settings,
    version,
  });
  const capabilityFacts =
    options.runtime?.capabilities === undefined
      ? []
      : unsupportedSandboxCapabilities({
          capabilities: options.runtime.capabilities,
          launch,
          manifest: version.manifest,
          ...(settings.sandbox === undefined
            ? {}
            : { sandbox: settings.sandbox }),
        });
  const facts = Object.freeze([...basePreflight.facts, ...capabilityFacts]);
  const preflight: ActivationPreflight = Object.freeze({
    additions: basePreflight.additions,
    compatible: !facts.some((fact) => fact.blocking),
    facts,
  });
  const blocking = [
    ...facts.filter((fact) => fact.blocking),
    ...unmetLaunchRequirements({ launch, settings, version }),
  ];
  if (blocking.length > 0) {
    throw new ModuleActivationRefusedError(blocking);
  }
  return preflight;
}

function requiredPersistenceOf(
  manifest: ModuleVersion["manifest"]
): "installation" | "none" | undefined {
  const persistence = isStrictModuleManifest(manifest)
    ? manifest.persistence?.files
    : undefined;
  return (
    persistence ?? (manifest.data === undefined ? undefined : "installation")
  );
}

function unmetLaunchRequirements(input: {
  readonly launch: ModuleProgramLaunch;
  readonly settings: ModuleActivationInput["settings"];
  readonly version: ModuleVersion;
}): ActivationCompatibilityFact[] {
  const { resources } = input.launch;
  const { manifest } = input.version;
  const requiredPersistence = requiredPersistenceOf(manifest);
  const facts: ActivationCompatibilityFact[] = [];
  if (
    requiredPersistence !== undefined &&
    input.launch.files !== requiredPersistence
  ) {
    facts.push({
      blocking: true,
      detail: `The launch uses private files persistence "${input.launch.files}"; the Module requires "${requiredPersistence}"`,
      kind: "unsupported-requirement",
    });
  }
  const resolution = resolveModuleSettings({
    policy: input.settings.policy,
    requests: moduleSettingRequests(input.version.manifest),
    user: {
      ...input.settings.user,
      "resources.cpus": resources.cpus,
      "resources.memoryBytes": resources.memoryBytes,
    },
  });
  if (resolution.ok) {
    return facts;
  }
  return [
    ...facts,
    ...resolution.problems
      .filter(
        (problem) =>
          problem.key === "resources.cpus" ||
          problem.key === "resources.memoryBytes"
      )
      .map((problem) => ({
        blocking: true,
        detail: `Launch ${problem.message}`,
        kind: "unsupported-requirement" as const,
      })),
  ];
}
