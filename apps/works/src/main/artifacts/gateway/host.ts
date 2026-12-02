import {
  type ArtifactId,
  type ArtifactResolved,
  type ArtifactSubstrate,
  artifactIdSchema,
  type Content,
  type ContentId,
  isUsableContent,
  rootPath,
} from "@foundry/artifacts";
import type { Permit } from "@foundry/authorization";
import {
  embeddedManifest,
  type InstallationId,
  MODULE_MIME,
  type ModuleCommands,
  ModuleSettingsError,
} from "@foundry/modules";
import {
  ModuleGatewayError,
  type ModulePrincipal,
} from "@foundry/modules/gateway";
import type { WorksExecution } from "~/main/execution/contract";
import { authorizeRuntimePermit } from "~/main/gateway/authority";
import { denied } from "~/main/gateway/provider-kit";
import type { ArtifactLimits } from "~/main/modules/settings";
import { ARTIFACT_CAPABILITIES, bindingOnly, listPolicy } from "./contract";
import type { ArtifactReceiptStore } from "./receipts";

export const ACCESS_REVOKED = "Access to this Artifact was revoked";

export interface ArtifactEntrySummary {
  readonly bytes: number;
  readonly digest: string;
  readonly mime: string | null;
  readonly path: string;
}

export interface ArtifactBinding {
  readonly artifactId: ArtifactId;
  readonly contentId: ContentId;
  current(): boolean;
  readonly entry: string;
  readonly id: string;
  readonly mode: "read" | "write";
  readonly signal?: AbortSignal;
}

export interface ArtifactBindingResolver {
  invalidate?(installationId: InstallationId): void;
  open?(
    input: {
      readonly artifactId: ArtifactId;
      readonly contentId: ContentId;
      readonly entry: string;
      readonly mode: "write";
    },
    principal: ModulePrincipal
  ): ArtifactBinding;
  refresh?(
    principal: ModulePrincipal,
    id: string,
    contentId: ContentId
  ): ArtifactBinding | null;
  resolve(principal: ModulePrincipal, id: string): ArtifactBinding | null;
}

export interface ArtifactCapabilityHost {
  readonly artifacts: Pick<
    ArtifactSubstrate,
    | "create"
    | "get"
    | "getContent"
    | "list"
    | "observe"
    | "readFile"
    | "readFileRange"
    | "write"
  >;
  readonly bindings?: ArtifactBindingResolver;
  readonly execution: Pick<WorksExecution, "dispatch">;
  readonly limits: (moduleId: string) => Promise<ArtifactLimits>;
  readonly moduleArtifacts?: Pick<ArtifactSubstrate, "readFile">;
  readonly modules: Pick<
    ModuleCommands,
    "authorization" | "getGatewayContext" | "getRetainedManifest"
  >;
  readonly receipts?: ArtifactReceiptStore;
}

export interface ArtifactTargetSelector {
  readonly artifactId?: string;
  readonly binding?: string;
  readonly path?: string;
}

export interface ResolvedArtifactTarget {
  readonly artifactId: ArtifactId;
  assertActive(): void;
  readonly contentId: ContentId;
  readonly entry: ArtifactEntrySummary | null;
  entryPath(artifact: ArtifactResolved): string | null;
  isActive(): boolean;
  readonly kind: "binding" | "scoped";
  readonly path: string;
  release(): void;
  readonly signal?: AbortSignal;
}

function isUserArtifact(artifact: Pick<ArtifactResolved, "type">): boolean {
  return artifact.type.toLowerCase() !== MODULE_MIME;
}

export function entryOf(
  content: Pick<Content, "state" | "tree"> | null | undefined,
  path: string
): ArtifactEntrySummary | null {
  const node =
    content && isUsableContent(content) && Object.hasOwn(content.tree, path)
      ? content.tree[path]
      : undefined;
  return node?.type === "file"
    ? { bytes: node.bytes, digest: node.digest, mime: node.mime, path }
    : null;
}

export async function loadUserArtifact(
  artifacts: Pick<ArtifactSubstrate, "get">,
  id: string
): Promise<ArtifactResolved | null> {
  const parsed = artifactIdSchema.safeParse(id);
  if (!parsed.success) {
    return null;
  }
  const artifact = await artifacts.get(parsed.data);
  if (
    artifact === null ||
    !isUserArtifact(artifact) ||
    artifact.archivedAt !== null
  ) {
    return null;
  }
  return artifact;
}

export async function limitsOf(
  host: Pick<ArtifactCapabilityHost, "limits">,
  moduleId: string
): Promise<ArtifactLimits> {
  try {
    return await host.limits(moduleId);
  } catch (error) {
    if (error instanceof ModuleSettingsError) {
      throw denied(
        "This Module's settings have unmet requirements; review them in its settings"
      );
    }
    throw error;
  }
}

export function inArtifactScope(
  scope: readonly string[],
  artifact: Pick<ArtifactResolved, "type">
): boolean {
  const type = artifact.type.toLowerCase();
  return type !== MODULE_MIME && scope.includes(type);
}

function scopedEntryPath(
  scope: readonly string[],
  artifact: ArtifactResolved | null,
  path: string | undefined
): string | null {
  const content = artifact?.content;
  if (!(artifact && content && isUsableContent(content))) {
    return null;
  }
  if (!inArtifactScope(scope, artifact)) {
    return null;
  }
  return path ?? rootPath(content);
}

export function combineAuthorization(
  invocationSignal: AbortSignal,
  permitSignal: AbortSignal,
  target?: Pick<ResolvedArtifactTarget, "assertActive" | "signal">
): {
  assertAuthorized(): void;
  readonly authSignal: AbortSignal;
  readonly signal: AbortSignal;
} {
  const authSignals: AbortSignal[] = [permitSignal];
  if (target?.signal !== undefined) {
    authSignals.push(target.signal);
  }
  const authSignal = AbortSignal.any(authSignals);
  const signal = AbortSignal.any([invocationSignal, authSignal]);
  return {
    assertAuthorized() {
      if (authSignal.aborted) {
        throw denied(ACCESS_REVOKED);
      }
      target?.assertActive();
      invocationSignal.throwIfAborted();
    },
    authSignal,
    signal,
  };
}

interface AuthorizedArtifactScope {
  readonly permit: Permit;
  readonly types: readonly string[];
}

async function authorizeBroaderScope(
  host: Pick<ArtifactCapabilityHost, "moduleArtifacts" | "modules">,
  principal: ModulePrincipal,
  invocationId: string,
  signal?: AbortSignal
): Promise<AuthorizedArtifactScope> {
  const manifest =
    (await host.modules.getRetainedManifest(principal.contentId)) ??
    (host.moduleArtifacts
      ? await embeddedManifest(host.moduleArtifacts, principal.contentId).catch(
          () => null
        )
      : null);
  const request = manifest?.capabilities.find(
    (candidate) =>
      candidate.capability === ARTIFACT_CAPABILITIES.list &&
      candidate.version === 1
  );
  if (!request) {
    throw denied("This Artifact is not available to this app");
  }
  let policy: ReturnType<typeof listPolicy.resolve>;
  try {
    policy = listPolicy.resolve(request.constraints ?? null);
  } catch (cause) {
    throw denied("This Artifact is not available to this app", { cause });
  }
  const { permit } = await authorizeRuntimePermit(
    host.modules,
    principal,
    { capability: ARTIFACT_CAPABILITIES.list, digest: policy.digest },
    `${invocationId}:scope`,
    signal
  );
  return { permit, types: policy.value.types };
}

async function resolveBindingTarget(
  host: Pick<ArtifactCapabilityHost, "artifacts" | "bindings" | "modules">,
  principal: ModulePrincipal,
  invocationId: string,
  bindingId: string,
  options: {
    readonly access: "read" | "write";
    readonly expectedContentId?: ContentId;
    readonly signal?: AbortSignal;
  }
): Promise<ResolvedArtifactTarget> {
  const { permit: bindingPermit } = await authorizeRuntimePermit(
    host.modules,
    principal,
    {
      capability: ARTIFACT_CAPABILITIES.binding,
      digest: bindingOnly(ARTIFACT_CAPABILITIES.binding).resolve(null).digest,
    },
    `${invocationId}:binding`,
    options.signal
  );
  try {
    const binding = host.bindings?.resolve(principal, bindingId) ?? null;
    if (
      binding === null ||
      !binding.current() ||
      binding.signal?.aborted ||
      bindingPermit.signal.aborted
    ) {
      throw denied("This editor binding is not available");
    }
    if (options.access === "write") {
      if (binding.mode !== "write") {
        throw denied("This file was opened read-only");
      }
      if (
        options.expectedContentId !== undefined &&
        options.expectedContentId !== binding.contentId
      ) {
        throw new ModuleGatewayError(
          "invalid-input",
          "expectedContentId does not match the binding's contentId"
        );
      }
    }
    const artifact = await loadUserArtifact(host.artifacts, binding.artifactId);
    if (artifact === null) {
      throw denied("This file is no longer available");
    }
    const content =
      artifact.contentId === binding.contentId
        ? artifact.content
        : await host.artifacts.getContent(binding.contentId);
    if (content === null || content.artifactId !== artifact.id) {
      throw denied("This file is no longer available");
    }
    const signal =
      binding.signal === undefined
        ? bindingPermit.signal
        : AbortSignal.any([binding.signal, bindingPermit.signal]);
    const isActive = () => binding.current() && !signal.aborted;
    if (!isActive()) {
      throw denied("This editor binding was closed");
    }
    return {
      artifactId: binding.artifactId,
      assertActive() {
        if (!isActive()) {
          throw denied("This editor binding was closed");
        }
      },
      contentId: content.id,
      entry: entryOf(content, binding.entry),
      entryPath: () => (isActive() ? binding.entry : null),
      isActive,
      kind: "binding",
      path: binding.entry,
      release: () => bindingPermit.release(),
      signal,
    };
  } catch (error) {
    bindingPermit.release();
    throw error;
  }
}

async function resolveScopedTarget(
  host: Pick<
    ArtifactCapabilityHost,
    "artifacts" | "moduleArtifacts" | "modules"
  >,
  principal: ModulePrincipal,
  invocationId: string,
  artifactId: string,
  path: string | undefined,
  signal?: AbortSignal
): Promise<ResolvedArtifactTarget> {
  const scope = await authorizeBroaderScope(
    host,
    principal,
    invocationId,
    signal
  );
  try {
    const artifact = await loadUserArtifact(host.artifacts, artifactId);
    if (scope.permit.signal.aborted) {
      throw denied(ACCESS_REVOKED);
    }
    const entryPath = scopedEntryPath(scope.types, artifact, path);
    const entry =
      entryPath === null ? null : entryOf(artifact?.content, entryPath);
    if (!(artifact?.contentId && entry)) {
      throw denied("This Artifact is not available to this app");
    }
    const isActive = () => !scope.permit.signal.aborted;
    return {
      artifactId: artifact.id,
      assertActive() {
        if (!isActive()) {
          throw denied(ACCESS_REVOKED);
        }
      },
      contentId: artifact.contentId,
      entry,
      entryPath: (current) =>
        isActive() ? scopedEntryPath(scope.types, current, path) : null,
      isActive,
      kind: "scoped",
      path: entry.path,
      release: () => scope.permit.release(),
      signal: scope.permit.signal,
    };
  } catch (error) {
    scope.permit.release();
    throw error;
  }
}

export function resolveTarget(
  host: Pick<
    ArtifactCapabilityHost,
    "artifacts" | "bindings" | "moduleArtifacts" | "modules"
  >,
  principal: ModulePrincipal,
  invocationId: string,
  selector: ArtifactTargetSelector,
  options: {
    readonly access: "read" | "write";
    readonly expectedContentId?: ContentId;
    readonly signal?: AbortSignal;
  }
): Promise<ResolvedArtifactTarget> {
  if (selector.binding !== undefined) {
    return resolveBindingTarget(
      host,
      principal,
      invocationId,
      selector.binding,
      options
    );
  }
  return resolveScopedTarget(
    host,
    principal,
    invocationId,
    selector.artifactId ?? "",
    selector.path,
    options.signal
  );
}
