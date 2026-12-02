import { type ContentId, contentIdSchema } from "@foundry/artifacts";
import { MODULE_MIME } from "@foundry/modules";
import {
  ModuleGatewayError,
  type ModulePrincipal,
} from "@foundry/modules/gateway";
import { authorizeRuntimePermit } from "~/main/gateway/authority";
import {
  defineStream,
  defineUnary,
  denied,
  type WorksCapability,
} from "~/main/gateway/provider-kit";
import {
  ARTIFACT_CAPABILITIES,
  bindingOnly,
  createInput,
  createOutput,
  createPolicy,
  FILE_MAX_BYTES,
  listInput,
  listOutput,
  listPolicy,
  readInput,
  readOutput,
  saveInput,
  saveOutput,
  watchEvent,
  watchInput,
} from "./contract";
import {
  type ArtifactCapabilityHost,
  limitsOf,
  loadUserArtifact,
  resolveBinding,
  resolveScopedEntry,
} from "./host";
import { listScopedArtifacts } from "./list";
import { ArtifactMutations, type SaveArtifactTarget } from "./mutations";
import { watchArtifactEntry } from "./watch";

function invalidateBindings(host: ArtifactCapabilityHost) {
  return ({
    installationId,
  }: {
    readonly installationId: Parameters<
      NonNullable<NonNullable<ArtifactCapabilityHost["bindings"]>["invalidate"]>
    >[0];
  }) => {
    host.bindings?.invalidate?.(installationId);
  };
}

async function collectRangeBytes(
  body: AsyncIterable<Uint8Array>,
  signal: AbortSignal
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body) {
    signal.throwIfAborted();
    parts.push(chunk);
    total += chunk.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.byteLength;
  }
  return merged;
}

async function resolveReadTarget(
  host: ArtifactCapabilityHost,
  principal: ModulePrincipal,
  invocationId: string,
  request: {
    readonly artifactId?: string;
    readonly binding?: string;
    readonly path?: string;
  },
  signal: AbortSignal
): Promise<{
  readonly contentId: ContentId;
  readonly path: string;
  release(): void;
}> {
  if (request.binding !== undefined) {
    const binding = resolveBinding(host, principal, request.binding);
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
    return {
      contentId: content.id,
      path: binding.entry,
      release: () => undefined,
    };
  }
  const scoped = await resolveScopedEntry(
    host,
    principal,
    invocationId,
    request.artifactId ?? "",
    request.path,
    signal
  );
  return {
    contentId: scoped.contentId,
    path: scoped.entry.path,
    release: () => scoped.permit.release(),
  };
}

async function resolveSaveTarget(
  host: ArtifactCapabilityHost,
  principal: ModulePrincipal,
  invocationId: string,
  request: {
    readonly artifactId?: string;
    readonly binding?: string;
    readonly expectedContentId?: string;
    readonly path?: string;
  },
  signal: AbortSignal
): Promise<SaveArtifactTarget> {
  const parsedExpectedContent =
    request.expectedContentId === undefined
      ? undefined
      : contentIdSchema.safeParse(request.expectedContentId);
  if (parsedExpectedContent !== undefined && !parsedExpectedContent.success) {
    throw new ModuleGatewayError(
      "invalid-input",
      "expectedContentId is invalid"
    );
  }
  if (request.binding !== undefined) {
    const binding = resolveBinding(host, principal, request.binding);
    if (binding.mode !== "write") {
      throw denied("This file was opened read-only");
    }
    if (
      parsedExpectedContent !== undefined &&
      parsedExpectedContent.data !== binding.contentId
    ) {
      throw new ModuleGatewayError(
        "invalid-input",
        "expectedContentId does not match the binding's contentId"
      );
    }
    return {
      artifactId: binding.artifactId,
      checkBinding: () => {
        if (!binding.current()) {
          throw denied("This editor binding was closed");
        }
      },
      expectedContentId: binding.contentId,
      path: binding.entry,
    };
  }
  const scoped = await resolveScopedEntry(
    host,
    principal,
    invocationId,
    request.artifactId ?? "",
    request.path,
    signal
  );
  return {
    artifactId: scoped.artifact.id,
    ...(parsedExpectedContent === undefined
      ? {}
      : { expectedContentId: parsedExpectedContent.data }),
    path: scoped.entry.path,
    scopePermit: scoped.permit,
  };
}

function readCapability(host: ArtifactCapabilityHost): WorksCapability {
  const capability = ARTIFACT_CAPABILITIES.read;
  return defineUnary({
    capability,
    documentation:
      "Read a bound or in-scope Artifact entry in bounded chunks (the Module's `artifacts.chunkBytes`). Pass `next` as `offset` until it is null.",
    input: readInput,
    async invoke(request, { invocationId, principal, signal }, { digest }) {
      signal.throwIfAborted();
      const { permit } = await authorizeRuntimePermit(
        host.modules,
        principal,
        { capability, digest },
        `${invocationId}:read`,
        signal
      );
      try {
        const target = await resolveReadTarget(
          host,
          principal,
          invocationId,
          request,
          permit.signal
        );
        try {
          const { chunkBytes } = await limitsOf(host, principal.moduleId);
          const offset = request.offset ?? 0;
          const range = await host.artifacts.readFileRange(
            target.contentId,
            target.path,
            { end: offset + chunkBytes, start: offset }
          );
          if (range === null) {
            throw denied("This file is no longer available");
          }
          const bytes = await collectRangeBytes(range.body, permit.signal);
          return {
            bytes: range.bytes,
            data: Buffer.from(bytes).toString("base64"),
            digest: range.digest,
            mime: range.mime,
            next: range.range.end < range.bytes ? range.range.end : null,
            offset: range.range.start,
          };
        } finally {
          target.release();
        }
      } finally {
        permit.release();
      }
    },
    output: readOutput,
    policy: bindingOnly(capability),
    revoked: invalidateBindings(host),
  });
}

function saveCapability(
  host: ArtifactCapabilityHost,
  mutations: ArtifactMutations
): WorksCapability {
  const capability = ARTIFACT_CAPABILITIES.save;
  return defineUnary({
    capability,
    documentation:
      "Save an entry's full text in place, fenced by `expectedDigest` (and optional `expectedContentId`). `request` identifies this write idempotently; reusing it for other content is refused. A conflict writes nothing and returns the current saved entry.",
    input: saveInput,
    async invoke(request, { invocationId, principal, signal }, { digest }) {
      signal.throwIfAborted();
      const { maxFileBytes } = await limitsOf(host, principal.moduleId);
      const maxBytes = Math.min(maxFileBytes, FILE_MAX_BYTES);
      if (Buffer.byteLength(request.text, "utf8") > maxBytes) {
        throw new ModuleGatewayError(
          "invalid-input",
          "The file is larger than this Module may save"
        );
      }
      const target = await resolveSaveTarget(
        host,
        principal,
        invocationId,
        request,
        signal
      );
      try {
        return await mutations.save({
          digest,
          expectedDigest: request.expectedDigest,
          invocationId,
          maxBytes,
          principal,
          request: request.request,
          signal,
          target,
          text: request.text,
        });
      } finally {
        target.scopePermit?.release();
      }
    },
    output: saveOutput,
    policy: bindingOnly(capability),
    revoked: invalidateBindings(host),
  });
}

const BASE64_PATTERN =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const WHITESPACE_PATTERN = /\s+/gu;

function decodeCreateContent(
  content: string,
  encoding: "base64" | "utf8" | undefined
): Uint8Array {
  if (encoding !== "base64") {
    return Buffer.from(content, "utf8");
  }
  const normalized = content.replaceAll(WHITESPACE_PATTERN, "");
  if (!BASE64_PATTERN.test(normalized)) {
    throw new ModuleGatewayError(
      "invalid-input",
      "Content is not valid base64"
    );
  }
  return Buffer.from(normalized, "base64");
}

function createCapability(
  host: ArtifactCapabilityHost,
  mutations: ArtifactMutations
): WorksCapability {
  const capability = ARTIFACT_CAPABILITIES.create;
  return defineUnary({
    capability,
    documentation:
      "Create a user File Artifact with one primary entry. Allowed MIME types and decoded size limit are enforced from the approved constraints `{ mimeTypes, maxBytes }`.",
    input: createInput,
    async invoke(
      request,
      { invocationId, principal, signal },
      { digest, value: constraints }
    ) {
      signal.throwIfAborted();
      const mime = request.mime.toLowerCase();
      if (mime === MODULE_MIME) {
        throw denied("Module Artifacts cannot be created by a Module");
      }
      if (!constraints.mimeTypes.includes(mime)) {
        throw denied(`Creating ${request.mime} files is not approved`);
      }
      const bytes = decodeCreateContent(request.content, request.encoding);
      const { maxFileBytes } = await limitsOf(host, principal.moduleId);
      const limit = Math.min(
        constraints.maxBytes,
        maxFileBytes,
        FILE_MAX_BYTES
      );
      if (bytes.byteLength > limit) {
        throw new ModuleGatewayError(
          "invalid-input",
          "The file is larger than this Module may create"
        );
      }
      return await mutations.create({
        bytes,
        digest,
        invocationId,
        mime,
        name: request.name,
        path: request.path,
        principal,
        request: request.request,
        signal,
      });
    },
    output: createOutput,
    policy: createPolicy,
  });
}

function watchCapability(host: ArtifactCapabilityHost): WorksCapability {
  const capability = ARTIFACT_CAPABILITIES.watch;
  return defineStream({
    capability,
    documentation:
      "Watch a bound or in-scope entry: a snapshot, then each committed change and its removal. Pass `after` on reconnect to detect gaps without replaying missed revisions.",
    event: watchEvent,
    input: watchInput,
    invoke(request, { invocationId, principal, signal }, { digest }) {
      return watchArtifactEntry(
        host,
        principal,
        invocationId,
        digest,
        request,
        signal
      );
    },
    policy: bindingOnly(capability),
    revoked: invalidateBindings(host),
  });
}

function listCapability(host: ArtifactCapabilityHost): WorksCapability {
  const capability = ARTIFACT_CAPABILITIES.list;
  return defineUnary({
    capability,
    documentation:
      'List user Artifacts of the approved constraint types `{ types: ["text/markdown"] }`, paginated by the Module\'s `explorer.pageSize`, without hydrating file blobs.',
    input: listInput,
    async invoke(
      request,
      { invocationId, principal, signal },
      { digest, value: constraints }
    ) {
      signal.throwIfAborted();
      const { permit } = await authorizeRuntimePermit(
        host.modules,
        principal,
        { capability, digest },
        `${invocationId}:list`,
        signal
      );
      try {
        const { pageSize } = await limitsOf(host, principal.moduleId);
        return await listScopedArtifacts(
          host.artifacts,
          constraints.types,
          pageSize,
          request.cursor,
          permit.signal
        );
      } finally {
        permit.release();
      }
    },
    output: listOutput,
    policy: listPolicy,
    scope: { area: "artifacts", of: ({ types }) => types },
  });
}

export function artifactCapabilities(
  host: ArtifactCapabilityHost
): WorksCapability[] {
  const mutations = new ArtifactMutations(host);
  return [
    readCapability(host),
    saveCapability(host, mutations),
    createCapability(host, mutations),
    watchCapability(host),
    listCapability(host),
  ];
}
