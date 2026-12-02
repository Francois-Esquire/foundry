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
import type { ModulePrincipal } from "@foundry/modules/gateway";
import type { WorksExecution } from "~/main/execution/contract";
import { authorizeRuntimePermit } from "~/main/gateway/authority";
import { denied } from "~/main/gateway/provider-kit";
import type { ArtifactLimits } from "~/main/modules/settings";
import { ARTIFACT_CAPABILITIES, listPolicy } from "./contract";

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
  readonly execution: Pick<WorksExecution, "dispatch" | "runs">;
  readonly limits: (moduleId: string) => Promise<ArtifactLimits>;
  readonly moduleArtifacts?: Pick<ArtifactSubstrate, "readFile">;
  readonly modules: Pick<
    ModuleCommands,
    "authorization" | "getGatewayContext" | "getRetainedManifest"
  >;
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

export function resolveBinding(
  host: Pick<ArtifactCapabilityHost, "bindings">,
  principal: ModulePrincipal,
  id: string
): ArtifactBinding {
  const binding = host.bindings?.resolve(principal, id) ?? null;
  if (binding === null || !binding.current()) {
    throw denied("This editor binding is not available");
  }
  return binding;
}

export function inArtifactScope(
  scope: readonly string[],
  artifact: Pick<ArtifactResolved, "type">
): boolean {
  return (
    isUserArtifact(artifact) && scope.includes(artifact.type.toLowerCase())
  );
}

export function scopedEntryPath(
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

export interface ResolvedScopedEntry {
  readonly artifact: ArtifactResolved;
  readonly contentId: ContentId;
  readonly entry: ArtifactEntrySummary;
  readonly permit: Permit;
  readonly types: readonly string[];
}

export async function resolveScopedEntry(
  host: Pick<
    ArtifactCapabilityHost,
    "artifacts" | "moduleArtifacts" | "modules"
  >,
  principal: ModulePrincipal,
  invocationId: string,
  artifactId: string,
  path: string | undefined,
  signal?: AbortSignal
): Promise<ResolvedScopedEntry> {
  const scope = await authorizeBroaderScope(
    host,
    principal,
    invocationId,
    signal
  );
  try {
    const artifact = await loadUserArtifact(host.artifacts, artifactId);
    const entryPath = scopedEntryPath(scope.types, artifact, path);
    const entry =
      entryPath === null ? null : entryOf(artifact?.content, entryPath);
    if (!(artifact?.contentId && entry)) {
      throw denied("This Artifact is not available to this app");
    }
    return {
      artifact,
      contentId: artifact.contentId,
      entry,
      permit: scope.permit,
      types: scope.types,
    };
  } catch (error) {
    scope.permit.release();
    throw error;
  }
}
