import { createHash } from "node:crypto";
import {
  type ArtifactId,
  type ArtifactResolved,
  type ArtifactSubstrate,
  type ContentId,
  ContentStateError,
  StaleContentError,
} from "@foundry/artifacts";
import { toIsoString } from "@foundry/lib/time";
import { moduleCapabilityAccessRequest } from "@foundry/modules";
import {
  DEFAULT_MAXIMUM_FRAME_BYTES,
  ModuleGatewayError,
  type ModulePrincipal,
} from "@foundry/modules/gateway";
import type { TaskContext } from "@foundry.sh/marbles/lib";
import { observeResult } from "~/main/execution/contract";
import { authorizeRuntimePermit } from "~/main/gateway/authority";
import { denied } from "~/main/gateway/provider-kit";
import { KeyedTurns } from "~/main/platform/turns";
import { WORKS_TASKS } from "~/shared/execution";
import {
  type FileSaveEvidence,
  OBSERVATION,
  type WorksResults,
} from "~/shared/observations";
import { ARTIFACT_CAPABILITIES, bindingOnly } from "./contract";
import {
  ACCESS_REVOKED,
  type ArtifactCapabilityHost,
  combineAuthorization,
  entryOf,
  loadUserArtifact,
  type ResolvedArtifactTarget,
} from "./host";
import {
  type ArtifactEvidenceState,
  type ArtifactMutationOperation,
  type ArtifactReceiptStore,
  MemoryArtifactReceiptStore,
  type StoredCreateReceipt,
  type StoredSaveReceipt,
} from "./receipts";

const CONFLICT_FRAME_HEADROOM_BYTES = 64 * 1024;
const MAX_CONFLICT_PAYLOAD_BYTES =
  DEFAULT_MAXIMUM_FRAME_BYTES - CONFLICT_FRAME_HEADROOM_BYTES;

export interface CreateArtifactRequest {
  readonly bytes: Uint8Array;
  readonly digest: string;
  readonly invocationId: string;
  readonly mime: string;
  readonly name: string;
  readonly path: string;
  readonly principal: ModulePrincipal;
  readonly request: string;
  readonly signal: AbortSignal;
}

export interface CreateArtifactResult {
  readonly artifactId: ArtifactId;
  readonly binding: string | null;
  readonly bytes: number;
  readonly contentId: ContentId;
  readonly digest: string;
  readonly evidence: ArtifactEvidenceState;
  readonly mode: "write";
  readonly path: string;
  readonly retried: boolean;
  readonly updatedAt: string;
}

export interface SaveArtifactRequest {
  readonly digest: string;
  readonly expectedContentId?: ContentId;
  readonly expectedDigest: string;
  readonly invocationId: string;
  readonly maxBytes: number;
  readonly principal: ModulePrincipal;
  readonly request: string;
  readonly signal: AbortSignal;
  readonly target: ResolvedArtifactTarget;
  readonly text: string;
}

export type SaveArtifactResult =
  | {
      readonly bytes: number;
      readonly contentId: ContentId;
      readonly digest: string;
      readonly evidence: ArtifactEvidenceState;
      readonly kind: "saved";
      readonly retried: boolean;
      readonly updatedAt: string;
    }
  | {
      readonly current: {
        readonly bytes: number;
        readonly contentId: ContentId;
        readonly digest: string;
        readonly text: string;
      };
      readonly kind: "conflict";
      readonly reason: string;
    }
  | {
      readonly kind: "refused" | "stale";
      readonly reason: string;
    };

function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function turnKey(
  installationId: string,
  operation: ArtifactMutationOperation,
  request: string
): string {
  return `${installationId}\u0000${operation}\u0000${request}`;
}

async function recordEvidence<T extends keyof WorksResults>(
  context: TaskContext,
  type: T,
  data: WorksResults[T]
): Promise<ArtifactEvidenceState> {
  try {
    return (await observeResult(context, type, data))
      ? "recorded"
      : "recovery-required";
  } catch {
    return "recovery-required";
  }
}

async function conflictAnswer(
  artifacts: Pick<ArtifactSubstrate, "readFile">,
  artifact: ArtifactResolved,
  path: string,
  maxBytes: number,
  reason: string
): Promise<SaveArtifactResult> {
  const currentContent = artifact.content;
  const currentEntry = entryOf(currentContent, path);
  if (!(currentContent && currentEntry)) {
    throw denied("This file is no longer available");
  }
  const inlineLimit = Math.min(maxBytes, MAX_CONFLICT_PAYLOAD_BYTES);
  if (currentEntry.bytes > inlineLimit) {
    return {
      kind: "stale",
      reason: "This file changed elsewhere and is too large to return inline",
    };
  }
  const file = await artifacts.readFile(currentContent.id, path);
  if (file === null) {
    throw denied("This file is no longer available");
  }
  const payload: SaveArtifactResult = {
    current: {
      bytes: file.bytes,
      contentId: currentContent.id,
      digest: file.digest,
      text: new TextDecoder("utf-8", { fatal: false }).decode(file.blob),
    },
    kind: "conflict",
    reason,
  };
  if (
    Buffer.byteLength(JSON.stringify(payload), "utf8") >
    MAX_CONFLICT_PAYLOAD_BYTES
  ) {
    return {
      kind: "stale",
      reason: "This file changed elsewhere and is too large to return inline",
    };
  }
  return payload;
}

export class ArtifactMutations {
  readonly #artifactTurns = new KeyedTurns<ArtifactId>();
  readonly #host: ArtifactCapabilityHost;
  readonly #receipts: ArtifactReceiptStore;
  readonly #requestTurns = new KeyedTurns<string>();

  constructor(host: ArtifactCapabilityHost) {
    this.#host = host;
    this.#receipts = host.receipts ?? new MemoryArtifactReceiptStore();
  }

  create(input: CreateArtifactRequest): Promise<CreateArtifactResult> {
    const key = turnKey(
      input.principal.installationId,
      "create",
      input.request
    );
    const inputDigest = sha256Hex(
      JSON.stringify({
        bytes: sha256Hex(input.bytes),
        mime: input.mime,
        name: input.name,
        path: input.path,
      })
    );
    return this.#requestTurns.run(
      key,
      async () => {
        input.signal.throwIfAborted();
        const existing = await this.#receipts.get(
          input.principal.installationId,
          "create",
          input.request
        );
        if (existing !== null) {
          if (existing.inputDigest !== inputDigest) {
            throw new ModuleGatewayError(
              "invalid-input",
              "This request id was already used to create a different file"
            );
          }
          await this.#withPermit(
            {
              capability: ARTIFACT_CAPABILITIES.create,
              digest: input.digest,
              invocationId: `${input.invocationId}:create-retry`,
              principal: input.principal,
              signal: input.signal,
            },
            () => Promise.resolve()
          );
          const current = await loadUserArtifact(
            this.#host.artifacts,
            existing.artifactId
          );
          if (current === null) {
            throw denied("This file is no longer available");
          }
          return this.#toCreateResult(existing, input.principal, true);
        }

        const created = await this.#withPermit(
          {
            capability: ARTIFACT_CAPABILITIES.create,
            digest: input.digest,
            invocationId: `${input.invocationId}:create`,
            principal: input.principal,
            signal: input.signal,
          },
          ({ assertAuthorized, signal }) =>
            this.#host.execution.dispatch(
              WORKS_TASKS.fileCreate,
              {
                correlation: {
                  installationId: input.principal.installationId,
                  moduleId: input.principal.moduleId,
                  request: input.request,
                  runtimeInstanceId: input.principal.runtimeInstanceId,
                },
                signal,
              },
              async (context) => {
                assertAuthorized();
                context.signal.throwIfAborted();
                const artifact = await this.#host.artifacts.create({
                  entries: {
                    [input.path]: {
                      bytes: input.bytes,
                      mime: input.mime,
                    },
                  },
                  metadata: { entry: input.path },
                  name: input.name,
                  type: input.mime,
                });
                const { content } = artifact;
                const entry = entryOf(content, input.path);
                if (!(content && entry)) {
                  throw new Error(
                    "Created Artifact is missing its primary entry"
                  );
                }
                const updatedAt = toIsoString(content.updatedAt);
                const evidence: FileSaveEvidence = {
                  actor: "module",
                  artifactId: artifact.id,
                  bytes: entry.bytes,
                  contentId: content.id,
                  digest: entry.digest,
                  kind: "file",
                  moduleId: input.principal.moduleId,
                  operation: input.request,
                  path: input.path,
                  updatedAt,
                };
                const recorded = await recordEvidence(
                  context,
                  OBSERVATION.create,
                  evidence
                );
                const receipt: StoredCreateReceipt = {
                  artifactId: artifact.id,
                  bytes: entry.bytes,
                  contentId: content.id,
                  digest: entry.digest,
                  evidence: recorded,
                  inputDigest,
                  path: input.path,
                  updatedAt,
                };
                await this.#receipts.put(
                  input.principal.installationId,
                  "create",
                  input.request,
                  receipt
                );
                return receipt;
              }
            )
        );
        return this.#toCreateResult(created, input.principal, false);
      },
      { signal: input.signal }
    );
  }

  save(input: SaveArtifactRequest): Promise<SaveArtifactResult> {
    const key = turnKey(input.principal.installationId, "save", input.request);
    const inputDigest = sha256Hex(
      JSON.stringify({
        artifactId: input.target.artifactId,
        expectedContentId: input.expectedContentId ?? null,
        expectedDigest: input.expectedDigest,
        path: input.target.path,
        text: sha256Hex(input.text),
      })
    );
    return this.#requestTurns.run(
      key,
      () =>
        this.#artifactTurns.run(
          input.target.artifactId,
          async () => {
            input.signal.throwIfAborted();
            const existing = await this.#receipts.get(
              input.principal.installationId,
              "save",
              input.request
            );
            if (existing !== null) {
              await this.#withPermit(
                {
                  capability: ARTIFACT_CAPABILITIES.save,
                  digest: input.digest,
                  invocationId: `${input.invocationId}:save-retry`,
                  principal: input.principal,
                  signal: input.signal,
                  target: input.target,
                },
                ({ assertAuthorized }) => {
                  assertAuthorized();
                  return Promise.resolve();
                }
              );
              if (existing.inputDigest !== inputDigest) {
                return {
                  kind: "refused",
                  reason:
                    "This request id was already used for a different save",
                };
              }
              return this.#toSaveResult(existing, true);
            }

            return await this.#withPermit(
              {
                capability: ARTIFACT_CAPABILITIES.save,
                digest: input.digest,
                invocationId: `${input.invocationId}:save`,
                principal: input.principal,
                signal: input.signal,
                target: input.target,
              },
              ({ assertAuthorized, signal }) => {
                assertAuthorized();
                return this.#host.execution.dispatch(
                  WORKS_TASKS.fileSave,
                  {
                    correlation: {
                      artifactId: input.target.artifactId,
                      installationId: input.principal.installationId,
                      moduleId: input.principal.moduleId,
                      request: input.request,
                      runtimeInstanceId: input.principal.runtimeInstanceId,
                    },
                    signal,
                  },
                  (context) =>
                    this.#executeSave(
                      context,
                      input,
                      inputDigest,
                      assertAuthorized
                    )
                );
              }
            );
          },
          { signal: input.signal }
        ),
      { signal: input.signal }
    );
  }

  async #withPermit<T>(
    options: {
      readonly capability: string;
      readonly digest: string;
      readonly invocationId: string;
      readonly principal: ModulePrincipal;
      readonly signal: AbortSignal;
      readonly target?: ResolvedArtifactTarget;
    },
    operation: (auth: {
      assertAuthorized(): void;
      readonly signal: AbortSignal;
    }) => Promise<T>
  ): Promise<T> {
    const { permit } = await authorizeRuntimePermit(
      this.#host.modules,
      options.principal,
      { capability: options.capability, digest: options.digest },
      options.invocationId,
      options.signal
    );
    const auth = combineAuthorization(
      options.signal,
      permit.signal,
      options.target
    );
    try {
      return await operation({
        assertAuthorized: auth.assertAuthorized,
        signal: auth.signal,
      });
    } catch (error) {
      if (
        !(error instanceof ModuleGatewayError || options.signal.aborted) &&
        (auth.authSignal.aborted ||
          (options.target !== undefined && !options.target.isActive()))
      ) {
        throw denied(ACCESS_REVOKED, { cause: error });
      }
      throw error;
    } finally {
      permit.release();
    }
  }

  async #executeSave(
    context: TaskContext,
    input: SaveArtifactRequest,
    inputDigest: string,
    assertAuthorized: () => void
  ): Promise<SaveArtifactResult> {
    assertAuthorized();
    context.signal.throwIfAborted();
    const artifact = await loadUserArtifact(
      this.#host.artifacts,
      input.target.artifactId
    );
    assertAuthorized();
    context.signal.throwIfAborted();
    const active = artifact?.content ?? null;
    const entry = entryOf(active, input.target.path);
    if (!(artifact && active && entry)) {
      throw denied("This file is no longer available");
    }
    const refusal = await this.#checkSaveFence(
      context,
      artifact,
      entry.digest,
      input
    );
    if (refusal !== null) {
      return refusal;
    }
    return this.#commitSave(
      context,
      artifact,
      entry.mime,
      input,
      inputDigest,
      assertAuthorized
    );
  }

  async #checkSaveFence(
    context: TaskContext,
    artifact: ArtifactResolved,
    currentDigest: string,
    input: SaveArtifactRequest
  ): Promise<SaveArtifactResult | null> {
    if (artifact.content?.state !== "ready") {
      return this.#recordRefused(
        context,
        artifact.id,
        "This file version is frozen and cannot be overwritten in place"
      );
    }
    if (
      input.expectedContentId !== undefined &&
      artifact.contentId !== input.expectedContentId
    ) {
      return this.#recordConflict(
        context,
        artifact,
        input,
        "This file was replaced by newer content"
      );
    }
    if (currentDigest !== input.expectedDigest) {
      return this.#recordConflict(
        context,
        artifact,
        input,
        "This file changed since it was read"
      );
    }
    return null;
  }

  async #commitSave(
    context: TaskContext,
    artifact: ArtifactResolved,
    entryMime: string | null,
    input: SaveArtifactRequest,
    inputDigest: string,
    assertAuthorized: () => void
  ): Promise<SaveArtifactResult> {
    const active = artifact.content;
    if (active === null) {
      throw denied("This file is no longer available");
    }
    assertAuthorized();
    context.signal.throwIfAborted();
    try {
      const written = await this.#host.artifacts.write({
        artifactId: artifact.id,
        changes: {
          put: {
            [input.target.path]: {
              bytes: input.text,
              mime: entryMime ?? artifact.type,
            },
          },
        },
        expectedContentId: active.id,
        expectedRevision: active.revision,
      });
      const savedEntry = entryOf(written, input.target.path);
      if (savedEntry === null) {
        throw new Error("Saved entry is missing after write");
      }
      const updatedAt = toIsoString(written.updatedAt);
      const evidence: FileSaveEvidence = {
        actor: "module",
        artifactId: artifact.id,
        bytes: savedEntry.bytes,
        contentId: written.id,
        digest: savedEntry.digest,
        kind: "file",
        moduleId: input.principal.moduleId,
        operation: input.request,
        path: input.target.path,
        updatedAt,
      };
      const recorded = await recordEvidence(
        context,
        OBSERVATION.save,
        evidence
      );
      const receipt: StoredSaveReceipt = {
        bytes: savedEntry.bytes,
        contentId: written.id,
        digest: savedEntry.digest,
        evidence: recorded,
        inputDigest,
        updatedAt,
      };
      await this.#receipts.put(
        input.principal.installationId,
        "save",
        input.request,
        receipt
      );
      return this.#toSaveResult(receipt, false);
    } catch (error) {
      return this.#handleSaveError(context, artifact.id, input, error);
    }
  }

  async #handleSaveError(
    context: TaskContext,
    artifactId: ArtifactId,
    input: SaveArtifactRequest,
    error: unknown
  ): Promise<SaveArtifactResult> {
    if (error instanceof StaleContentError) {
      const latest = await loadUserArtifact(this.#host.artifacts, artifactId);
      if (latest === null) {
        throw denied("This file is no longer available", { cause: error });
      }
      return this.#recordConflict(
        context,
        latest,
        input,
        "This file changed while saving"
      );
    }
    if (error instanceof ContentStateError) {
      return this.#recordRefused(
        context,
        artifactId,
        "This file version cannot be overwritten in place"
      );
    }
    throw error;
  }

  async #recordConflict(
    context: TaskContext,
    artifact: ArtifactResolved,
    input: SaveArtifactRequest,
    reason: string
  ): Promise<SaveArtifactResult> {
    const answer = await conflictAnswer(
      this.#host.artifacts,
      artifact,
      input.target.path,
      input.maxBytes,
      reason
    );
    if (answer.kind === "conflict" || answer.kind === "stale") {
      await recordEvidence(context, OBSERVATION.attempt, {
        artifactId: artifact.id,
        kind: "file",
        outcome: answer.kind,
      });
    }
    return answer;
  }

  async #recordRefused(
    context: TaskContext,
    artifactId: ArtifactId,
    reason: string
  ): Promise<SaveArtifactResult> {
    await recordEvidence(context, OBSERVATION.attempt, {
      artifactId,
      kind: "file",
      outcome: "refused",
    });
    return { kind: "refused", reason };
  }

  async #toCreateResult(
    receipt: StoredCreateReceipt,
    principal: ModulePrincipal,
    retried: boolean
  ): Promise<CreateArtifactResult> {
    const binding = await this.#openBinding(
      receipt.artifactId,
      receipt.contentId,
      receipt.path,
      principal
    );
    return {
      artifactId: receipt.artifactId,
      binding,
      bytes: receipt.bytes,
      contentId: receipt.contentId,
      digest: receipt.digest,
      evidence: receipt.evidence,
      mode: "write",
      path: receipt.path,
      retried,
      updatedAt: receipt.updatedAt,
    };
  }

  #toSaveResult(
    receipt: StoredSaveReceipt,
    retried: boolean
  ): SaveArtifactResult {
    return {
      bytes: receipt.bytes,
      contentId: receipt.contentId,
      digest: receipt.digest,
      evidence: receipt.evidence,
      kind: "saved",
      retried,
      updatedAt: receipt.updatedAt,
    };
  }

  async #openBinding(
    artifactId: ArtifactId,
    contentId: ContentId,
    entry: string,
    principal: ModulePrincipal
  ): Promise<string | null> {
    if (!this.#host.bindings?.open) {
      return null;
    }
    const decision = await this.#host.modules.authorization.check(
      moduleCapabilityAccessRequest({
        capability: ARTIFACT_CAPABILITIES.binding,
        constraintsDigest: bindingOnly(ARTIFACT_CAPABILITIES.binding).resolve(
          null
        ).digest,
        installationId: principal.installationId,
        version: 1,
      })
    );
    if (decision.kind !== "allow") {
      return null;
    }
    const opened = this.#host.bindings.open(
      { artifactId, contentId, entry, mode: "write" },
      principal
    );
    return opened.id;
  }
}
