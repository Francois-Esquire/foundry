import {
  type ArtifactResolved,
  contentIdSchema,
  isUsableContent,
} from "@foundry/artifacts";
import { toIsoString } from "@foundry/lib/time";
import { type InstallationId, MODULE_MIME } from "@foundry/modules";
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
  bindingInput,
  bindingOnly,
  bindingOutput,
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
  type ArtifactBinding,
  type ArtifactCapabilityHost,
  combineAuthorization,
  entryOf,
  limitsOf,
  loadUserArtifact,
  resolveTarget,
} from "./host";
import { listScopedArtifacts } from "./list";
import { ArtifactMutations } from "./mutations";
import { watchArtifactEntry } from "./watch";

const BASE64_PATTERN =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const WHITESPACE_PATTERN = /[ \t\r\n]+/gu;

function invalidateBindings(host: ArtifactCapabilityHost) {
  return ({ installationId }: { readonly installationId: InstallationId }) => {
    host.bindings?.invalidate?.(installationId);
  };
}

async function collectRangeBytes(
  body: AsyncIterable<Uint8Array>,
  assertAuthorized: () => void
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let total = 0;
  assertAuthorized();
  for await (const chunk of body) {
    assertAuthorized();
    parts.push(chunk);
    total += chunk.byteLength;
  }
  assertAuthorized();
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.byteLength;
  }
  return merged;
}

function decodeBase64WithinLimit(
  content: string,
  maxBytes: number
): Uint8Array {
  let chars = 0;
  let tail1 = 0;
  let tail2 = 0;
  for (let index = 0; index < content.length; index += 1) {
    const code = content.charCodeAt(index);
    if (code === 32 || code === 9 || code === 10 || code === 13) {
      continue;
    }
    chars += 1;
    tail2 = tail1;
    tail1 = code;
  }
  if (chars % 4 !== 0) {
    throw new ModuleGatewayError(
      "invalid-input",
      "Content is not valid base64"
    );
  }
  let padding = 0;
  if (tail1 === 61) {
    padding = tail2 === 61 ? 2 : 1;
  }
  const decodedBytes = (chars / 4) * 3 - padding;
  if (decodedBytes > maxBytes) {
    throw new ModuleGatewayError(
      "invalid-input",
      "The file is larger than this Module may create"
    );
  }
  const normalized =
    chars === content.length
      ? content
      : content.replaceAll(WHITESPACE_PATTERN, "");
  if (!BASE64_PATTERN.test(normalized)) {
    throw new ModuleGatewayError(
      "invalid-input",
      "Content is not valid base64"
    );
  }
  return Buffer.from(normalized, "base64");
}

function decodeCreateContent(
  content: string,
  encoding: "base64" | "utf8" | undefined,
  maxBytes: number
): Uint8Array {
  if (encoding === "base64") {
    return decodeBase64WithinLimit(content, maxBytes);
  }
  if (Buffer.byteLength(content, "utf8") > maxBytes) {
    throw new ModuleGatewayError(
      "invalid-input",
      "The file is larger than this Module may create"
    );
  }
  return Buffer.from(content, "utf8");
}

async function resolveBindingState(
  host: ArtifactCapabilityHost,
  principal: ModulePrincipal,
  resolved: ArtifactBinding,
  artifact: ArtifactResolved,
  refresh: boolean
) {
  if (refresh) {
    if (
      artifact.contentId === null ||
      !isUsableContent(artifact.content) ||
      entryOf(artifact.content, resolved.entry) === null
    ) {
      throw denied("This file is no longer available");
    }
    const refreshed =
      host.bindings?.refresh?.(principal, resolved.id, artifact.contentId) ??
      null;
    if (refreshed === null) {
      throw denied("This editor binding is not available");
    }
    return { activeBinding: refreshed, content: artifact.content };
  }
  const content =
    artifact.contentId === resolved.contentId
      ? artifact.content
      : await host.artifacts.getContent(resolved.contentId);
  return { activeBinding: resolved, content };
}

function bindingCapability(host: ArtifactCapabilityHost): WorksCapability {
  const capability = ARTIFACT_CAPABILITIES.binding;
  return defineUnary({
    capability,
    documentation:
      "Inspect the Artifact and entry bound to this editor session. Pass `refresh: true` to advance the binding to the Artifact's active Content.",
    input: bindingInput,
    async invoke(request, { invocationId, principal, signal }, { digest }) {
      signal.throwIfAborted();
      const { permit } = await authorizeRuntimePermit(
        host.modules,
        principal,
        { capability, digest },
        `${invocationId}:binding`,
        signal
      );
      try {
        const resolved = host.bindings?.resolve(principal, request.binding);
        if (!resolved?.current() || resolved.signal?.aborted) {
          throw denied("This editor binding is not available");
        }
        const auth = combineAuthorization(signal, permit.signal, {
          assertActive() {
            if (!resolved.current() || resolved.signal?.aborted) {
              throw denied("This editor binding was closed");
            }
          },
          ...(resolved.signal === undefined ? {} : { signal: resolved.signal }),
        });
        auth.assertAuthorized();
        const artifact = await loadUserArtifact(
          host.artifacts,
          resolved.artifactId
        );
        auth.assertAuthorized();
        if (artifact === null) {
          throw denied("This file is no longer available");
        }
        const { activeBinding, content } = await resolveBindingState(
          host,
          principal,
          resolved,
          artifact,
          Boolean(request.refresh)
        );
        auth.assertAuthorized();
        const entry =
          content?.artifactId === artifact.id
            ? entryOf(content, activeBinding.entry)
            : null;
        if (!(content && entry)) {
          throw denied("This file is no longer available");
        }
        return {
          artifactId: artifact.id,
          binding: activeBinding.id,
          contentId: activeBinding.contentId,
          entry,
          mode: activeBinding.mode,
          name: artifact.name,
          updatedAt: toIsoString(content.updatedAt),
        };
      } finally {
        permit.release();
      }
    },
    output: bindingOutput,
    policy: bindingOnly(capability),
    revoked: invalidateBindings(host),
  });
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
        const target = await resolveTarget(
          host,
          principal,
          invocationId,
          request,
          { access: "read", signal: permit.signal }
        );
        try {
          const { assertAuthorized } = combineAuthorization(
            signal,
            permit.signal,
            target
          );
          assertAuthorized();
          if (target.entry === null) {
            throw denied("This file is no longer available");
          }
          const offset = request.offset ?? 0;
          if (offset > target.entry.bytes) {
            throw new ModuleGatewayError(
              "invalid-input",
              "Read offset exceeds entry size"
            );
          }
          const { chunkBytes } = await limitsOf(host, principal.moduleId);
          assertAuthorized();
          const range = await host.artifacts.readFileRange(
            target.contentId,
            target.path,
            { end: offset + chunkBytes, start: offset }
          );
          assertAuthorized();
          if (range === null) {
            throw denied("This file is no longer available");
          }
          if (offset > range.bytes) {
            throw new ModuleGatewayError(
              "invalid-input",
              "Read offset exceeds entry size"
            );
          }
          const bytes = await collectRangeBytes(range.body, assertAuthorized);
          assertAuthorized();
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
      "Save a bound or in-scope entry's full text in place, fenced by `expectedDigest` (and optional `expectedContentId`). By-`artifactId` saves also require an active `works.artifacts.list` scope covering the Artifact's type. `request` identifies this write idempotently; reusing it for other content is refused. A conflict writes nothing and returns the current saved entry.",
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
      const parsedExpectedContent =
        request.expectedContentId === undefined
          ? undefined
          : contentIdSchema.safeParse(request.expectedContentId);
      if (
        parsedExpectedContent !== undefined &&
        !parsedExpectedContent.success
      ) {
        throw new ModuleGatewayError(
          "invalid-input",
          "expectedContentId is invalid"
        );
      }
      const expectedContentId = parsedExpectedContent?.data;
      const target = await resolveTarget(
        host,
        principal,
        invocationId,
        request,
        {
          access: "write",
          ...(expectedContentId === undefined ? {} : { expectedContentId }),
          signal,
        }
      );
      try {
        const fencedContentId =
          target.kind === "binding" ? target.contentId : expectedContentId;
        return await mutations.save({
          digest,
          ...(fencedContentId === undefined
            ? {}
            : { expectedContentId: fencedContentId }),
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
        target.release();
      }
    },
    output: saveOutput,
    policy: bindingOnly(capability),
    revoked: invalidateBindings(host),
  });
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
      const { maxFileBytes } = await limitsOf(host, principal.moduleId);
      const limit = Math.min(
        constraints.maxBytes,
        maxFileBytes,
        FILE_MAX_BYTES
      );
      const bytes = decodeCreateContent(
        request.content,
        request.encoding,
        limit
      );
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
    bindingCapability(host),
    readCapability(host),
    saveCapability(host, mutations),
    createCapability(host, mutations),
    watchCapability(host),
    listCapability(host),
  ];
}
