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
import { isConfinedFilePath } from "~/main/artifacts/confinement";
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
  readonly signal: AbortSignal;
}

export interface ArtifactBindingResolver {
  invalidate(installationId: InstallationId): void;
  open(
    input: {
      readonly artifactId: ArtifactId;
      readonly contentId: ContentId;
      readonly entry: string;
      readonly mode: "write";
    },
    principal: ModulePrincipal
  ): ArtifactBinding;
  refresh(
    principal: ModulePrincipal,
    id: string,
    contentId: ContentId
  ): ArtifactBinding | null;
  resolve(principal: ModulePrincipal, id: string): ArtifactBinding | null;
}

export interface ArtifactCapabilityHost {
  readonly allowedFileRoots?: readonly string[];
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
  readonly bindings: ArtifactBindingResolver;
  readonly execution: Pick<WorksExecution, "dispatch">;
  readonly limits: (moduleId: string) => Promise<ArtifactLimits>;
  readonly moduleArtifacts?: Pick<ArtifactSubstrate, "readFile">;
  readonly modules: Pick<
    ModuleCommands,
    "authorization" | "getGatewayContext" | "getRetainedManifest"
  >;
  readonly onError?: (message: string, cause?: unknown) => void;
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
  readonly signal: AbortSignal;
}

export interface ResolvedBinding {
  readonly artifact: ArtifactResolved;
  readonly binding: ArtifactBinding;
  readonly content: Content;
  readonly target: ResolvedArtifactTarget;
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

export async function assertGatewayEntryAllowed(
  content: Pick<Content, "state" | "tree"> | null | undefined,
  path: string,
  allowedFileRoots: readonly string[] | undefined
): Promise<void> {
  const node =
    content && isUsableContent(content) && Object.hasOwn(content.tree, path)
      ? content.tree[path]
      : undefined;
  if (node?.type !== "file" || node.file === undefined) {
    return;
  }
  if (!(await isConfinedFilePath(node.file, allowedFileRoots))) {
    throw denied("This file is outside the allowed workspace boundary");
  }
}

export async function loadUserArtifact(
  artifacts: Pick<ArtifactSubstrate, "get">,
  id: string,
  options?: { readonly includeArchived?: boolean }
): Promise<ArtifactResolved | null> {
  const parsed = artifactIdSchema.safeParse(id);
  if (!parsed.success) {
    return null;
  }
  const artifact = await artifacts.get(parsed.data);
  if (
    artifact === null ||
    !isUserArtifact(artifact) ||
    (!options?.includeArchived && artifact.archivedAt !== null)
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
        "This Module's settings have unmet requirements; review them in its settings",
        { cause: error }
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
  claimId: string,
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
    claimId,
    signal
  );
  return { permit, types: policy.value.types };
}

async function loadBindingContent(
  host: Pick<ArtifactCapabilityHost, "artifacts" | "bindings">,
  principal: ModulePrincipal,
  resolved: ArtifactBinding,
  artifact: ArtifactResolved,
  options: {
    readonly assertActive: () => void;
    readonly refresh?: boolean;
    readonly signal?: AbortSignal;
  }
): Promise<{ readonly binding: ArtifactBinding; readonly content: Content }> {
  if (options.refresh) {
    const { content, contentId } = artifact;
    if (
      contentId === null ||
      !isUsableContent(content) ||
      entryOf(content, resolved.entry) === null
    ) {
      throw denied("This file is no longer available");
    }
    options.signal?.throwIfAborted();
    options.assertActive();
    const refreshed = host.bindings.refresh(principal, resolved.id, contentId);
    if (refreshed === null) {
      throw denied("This editor binding is not available");
    }
    return { binding: refreshed, content };
  }
  const content =
    artifact.contentId === resolved.contentId
      ? artifact.content
      : await host.artifacts.getContent(resolved.contentId);
  options.assertActive();
  if (content === null || content.artifactId !== artifact.id) {
    throw denied("This file is no longer available");
  }
  return { binding: resolved, content };
}

export async function resolveBinding(
  host: Pick<
    ArtifactCapabilityHost,
    "allowedFileRoots" | "artifacts" | "bindings" | "modules"
  >,
  principal: ModulePrincipal,
  claimId: string,
  bindingId: string,
  options: {
    readonly access: "read" | "write";
    readonly expectedContentId?: ContentId;
    readonly refresh?: boolean;
    readonly signal?: AbortSignal;
  }
): Promise<ResolvedBinding> {
  const { permit: bindingPermit } = await authorizeRuntimePermit(
    host.modules,
    principal,
    {
      capability: ARTIFACT_CAPABILITIES.binding,
      digest: bindingOnly(ARTIFACT_CAPABILITIES.binding).resolve(null).digest,
    },
    claimId,
    options.signal
  );
  try {
    const resolved = host.bindings.resolve(principal, bindingId);
    if (
      resolved === null ||
      !resolved.current() ||
      resolved.signal.aborted ||
      bindingPermit.signal.aborted
    ) {
      throw denied("This editor binding is not available");
    }
    if (options.access === "write") {
      if (resolved.mode !== "write") {
        throw denied("This file was opened read-only");
      }
      if (
        options.expectedContentId !== undefined &&
        options.expectedContentId !== resolved.contentId
      ) {
        throw new ModuleGatewayError(
          "invalid-input",
          "expectedContentId does not match the binding's contentId"
        );
      }
    }
    const signal = AbortSignal.any([resolved.signal, bindingPermit.signal]);
    let activeBinding = resolved;
    const isActive = () => activeBinding.current() && !signal.aborted;
    const assertActive = () => {
      if (!isActive()) {
        throw denied("This editor binding was closed");
      }
    };
    const artifact = await loadUserArtifact(
      host.artifacts,
      resolved.artifactId
    );
    assertActive();
    if (artifact === null) {
      throw denied("This file is no longer available");
    }
    const loaded = await loadBindingContent(
      host,
      principal,
      resolved,
      artifact,
      {
        assertActive,
        ...(options.refresh === undefined ? {} : { refresh: options.refresh }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      }
    );
    activeBinding = loaded.binding;
    await assertGatewayEntryAllowed(
      loaded.content,
      activeBinding.entry,
      host.allowedFileRoots
    );
    return {
      artifact,
      binding: activeBinding,
      content: loaded.content,
      target: {
        artifactId: activeBinding.artifactId,
        assertActive,
        contentId: loaded.content.id,
        entry: entryOf(loaded.content, activeBinding.entry),
        entryPath: () => (isActive() ? activeBinding.entry : null),
        isActive,
        kind: "binding",
        path: activeBinding.entry,
        release: () => bindingPermit.release(),
        signal,
      },
    };
  } catch (error) {
    bindingPermit.release();
    throw error;
  }
}

async function resolveScopedTarget(
  host: Pick<
    ArtifactCapabilityHost,
    "allowedFileRoots" | "artifacts" | "moduleArtifacts" | "modules"
  >,
  principal: ModulePrincipal,
  claimId: string,
  artifactId: string,
  path: string | undefined,
  signal?: AbortSignal
): Promise<ResolvedArtifactTarget> {
  const scope = await authorizeBroaderScope(host, principal, claimId, signal);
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
    await assertGatewayEntryAllowed(
      artifact.content,
      entry.path,
      host.allowedFileRoots
    );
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

export async function resolveTarget(
  host: Pick<
    ArtifactCapabilityHost,
    | "allowedFileRoots"
    | "artifacts"
    | "bindings"
    | "moduleArtifacts"
    | "modules"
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
    const resolved = await resolveBinding(
      host,
      principal,
      `${invocationId}:binding`,
      selector.binding,
      options
    );
    return resolved.target;
  }
  return resolveScopedTarget(
    host,
    principal,
    `${invocationId}:scope`,
    selector.artifactId ?? "",
    selector.path,
    options.signal
  );
}
