import { createHash, randomUUID } from "node:crypto";
import {
  type ArtifactId,
  type ArtifactResolved,
  type ArtifactSubstrate,
  artifactIdSchema,
  type Content,
  type ContentId,
  type ContentResolved,
  ContentStateError,
  StaleContentError,
} from "@foundry/artifacts";
import { toIsoString } from "@foundry/lib/time";
import {
  type InstallationId,
  moduleCapabilityAccessRequest,
} from "@foundry/modules";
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
  assertGatewayEntryAllowed,
  combineAuthorization,
  entryOf,
  loadUserArtifact,
  type ResolvedArtifactTarget,
} from "./host";
import {
  type ArtifactEvidenceState,
  type ArtifactMutationOperation,
  type ArtifactReceiptEntry,
  type ArtifactReceiptMap,
  type ArtifactReceiptStore,
  type CreateReceipt,
  MemoryArtifactReceiptStore,
  type PendingCreateReceipt,
  type PendingSaveReceipt,
  type SaveReceipt,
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

export interface ArtifactEvidenceRecoveryFailure {
  readonly error: unknown;
  readonly installationId: InstallationId;
  readonly operation: ArtifactMutationOperation;
  readonly request: string;
}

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

function matchesModuleSave(
  metadata: Readonly<Record<string, unknown>>,
  installationId: InstallationId,
  request: string
): boolean {
  const marker = metadata.lastModuleSave;
  if (typeof marker !== "object" || marker === null) {
    return false;
  }
  const record = marker as Partial<{
    readonly installationId: unknown;
    readonly request: unknown;
  }>;
  return record.installationId === installationId && record.request === request;
}

async function recordEvidence<T extends keyof WorksResults>(
  context: TaskContext,
  type: T,
  data: WorksResults[T],
  onError?: (message: string, cause?: unknown) => void
): Promise<ArtifactEvidenceState> {
  try {
    const recorded = await observeResult(context, type, data);
    if (!recorded) {
      onError?.(`Artifact ${type} audit observation was not recorded`);
      return "recovery-required";
    }
    return "recorded";
  } catch (cause) {
    onError?.(`Artifact ${type} audit observation failed`, cause);
    return "recovery-required";
  }
}

async function recordRecoveredEvidence(
  execution: ArtifactCapabilityHost["execution"],
  installationId: InstallationId,
  operation: ArtifactMutationOperation,
  request: string,
  evidence: FileSaveEvidence,
  options: {
    readonly onError?: (message: string, cause?: unknown) => void;
    readonly signal?: AbortSignal;
  } = {}
): Promise<ArtifactEvidenceState> {
  const observation =
    operation === "create" ? OBSERVATION.create : OBSERVATION.save;
  try {
    return await execution.dispatch(
      WORKS_TASKS.fileRecover,
      {
        correlation: {
          artifactId: evidence.artifactId,
          installationId,
          moduleId: evidence.moduleId,
          request,
        },
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
      (context) =>
        recordEvidence(context, observation, evidence, options.onError)
    );
  } catch (cause) {
    if (options.signal?.aborted) {
      throw cause;
    }
    options.onError?.(
      `Artifact ${operation} evidence recovery failed for request ${request}`,
      cause
    );
    return "recovery-required";
  }
}

function buildCreateReceipt(
  artifact: ArtifactResolved,
  input: {
    readonly inputDigest: string;
    readonly moduleId: string;
    readonly path: string;
    readonly request: string;
  }
): {
  readonly evidence: FileSaveEvidence;
  readonly receipt: StoredCreateReceipt;
} | null {
  const { content } = artifact;
  const entry = entryOf(content, input.path);
  if (!(content && entry)) {
    return null;
  }
  const updatedAt = toIsoString(content.updatedAt);
  const evidence: FileSaveEvidence = {
    actor: "module",
    artifactId: artifact.id,
    bytes: entry.bytes,
    contentId: content.id,
    digest: entry.digest,
    kind: "file",
    moduleId: input.moduleId,
    operation: input.request,
    path: input.path,
    updatedAt,
  };
  return {
    evidence,
    receipt: {
      artifactId: artifact.id,
      bytes: entry.bytes,
      contentId: content.id,
      digest: entry.digest,
      evidence: "recovery-required",
      inputDigest: input.inputDigest,
      path: input.path,
      pendingEvidence: evidence,
      status: "committed",
      updatedAt,
    },
  };
}

function buildSaveReceipt(
  artifactId: ArtifactId,
  content: Pick<Content, "id" | "state" | "tree" | "updatedAt">,
  input: {
    readonly inputDigest: string;
    readonly moduleId: string;
    readonly path: string;
    readonly request: string;
  }
): {
  readonly evidence: FileSaveEvidence;
  readonly receipt: StoredSaveReceipt;
} | null {
  const entry = entryOf(content, input.path);
  if (entry === null) {
    return null;
  }
  const updatedAt = toIsoString(content.updatedAt);
  const evidence: FileSaveEvidence = {
    actor: "module",
    artifactId,
    bytes: entry.bytes,
    contentId: content.id,
    digest: entry.digest,
    kind: "file",
    moduleId: input.moduleId,
    operation: input.request,
    path: input.path,
    updatedAt,
  };
  return {
    evidence,
    receipt: {
      bytes: entry.bytes,
      contentId: content.id,
      digest: entry.digest,
      evidence: "recovery-required",
      inputDigest: input.inputDigest,
      pendingEvidence: evidence,
      status: "committed",
      updatedAt,
    },
  };
}

function markCreateReceiptRecorded(
  receipt: StoredCreateReceipt
): StoredCreateReceipt {
  const { pendingEvidence: _pending, ...rest } = receipt;
  return {
    ...rest,
    evidence: "recorded",
    status: "committed",
  };
}

function markSaveReceiptRecorded(
  receipt: StoredSaveReceipt
): StoredSaveReceipt {
  const { pendingEvidence: _pending, ...rest } = receipt;
  return {
    ...rest,
    evidence: "recorded",
    status: "committed",
  };
}

async function conflictAnswer(
  artifacts: Pick<ArtifactSubstrate, "readFile">,
  artifact: ArtifactResolved,
  path: string,
  maxBytes: number,
  reason: string,
  allowedFileRoots: readonly string[] | undefined
): Promise<SaveArtifactResult> {
  const currentContent = artifact.content;
  const currentEntry = entryOf(currentContent, path);
  if (!(currentContent && currentEntry)) {
    throw denied("This file is no longer available");
  }
  await assertGatewayEntryAllowed(currentContent, path, allowedFileRoots);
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

type RecoveryHost = Pick<
  ArtifactCapabilityHost,
  "artifacts" | "execution" | "receipts"
>;

async function resolveStartupCreateReceipt(
  host: RecoveryHost,
  receipts: ArtifactReceiptStore,
  entry: Extract<ArtifactReceiptEntry, { readonly operation: "create" }>
): Promise<StoredCreateReceipt | null> {
  if (entry.receipt.status !== "pending") {
    return entry.receipt;
  }
  const current = await loadUserArtifact(
    host.artifacts,
    entry.receipt.artifactId
  );
  const built =
    current === null
      ? null
      : buildCreateReceipt(current, {
          inputDigest: entry.receipt.inputDigest,
          moduleId: entry.receipt.moduleId,
          path: entry.receipt.path,
          request: entry.request,
        });
  if (built === null) {
    await receipts.delete(entry.installationId, "create", entry.request);
    return null;
  }
  await receipts.put(
    entry.installationId,
    "create",
    entry.request,
    built.receipt
  );
  return built.receipt;
}

async function resolveStartupSaveReceipt(
  host: RecoveryHost,
  receipts: ArtifactReceiptStore,
  entry: Extract<ArtifactReceiptEntry, { readonly operation: "save" }>
): Promise<StoredSaveReceipt | null> {
  if (entry.receipt.status !== "pending") {
    return entry.receipt;
  }
  const current = await loadUserArtifact(
    host.artifacts,
    entry.receipt.artifactId
  );
  const matchedContent =
    current?.content &&
    current.content.id === entry.receipt.contentId &&
    matchesModuleSave(
      current.content.metadata,
      entry.installationId,
      entry.request
    )
      ? current.content
      : null;
  const built =
    matchedContent === null
      ? null
      : buildSaveReceipt(entry.receipt.artifactId, matchedContent, {
          inputDigest: entry.receipt.inputDigest,
          moduleId: entry.receipt.moduleId,
          path: entry.receipt.path,
          request: entry.request,
        });
  if (built === null) {
    await receipts.delete(entry.installationId, "save", entry.request);
    return null;
  }
  await receipts.put(
    entry.installationId,
    "save",
    entry.request,
    built.receipt
  );
  return built.receipt;
}

async function reconcileEntryOnStartup(
  host: RecoveryHost,
  entry: ArtifactReceiptEntry
): Promise<void> {
  const { receipts } = host;
  if (receipts === undefined) {
    return;
  }
  if (entry.operation === "create") {
    const committed = await resolveStartupCreateReceipt(host, receipts, entry);
    if (
      committed === null ||
      committed.evidence !== "recovery-required" ||
      committed.pendingEvidence === undefined
    ) {
      return;
    }
    const state = await recordRecoveredEvidence(
      host.execution,
      entry.installationId,
      "create",
      entry.request,
      committed.pendingEvidence
    );
    if (state !== "recorded") {
      throw new Error(
        `Could not record create audit observation for request ${entry.request}`
      );
    }
    await receipts.put(
      entry.installationId,
      "create",
      entry.request,
      markCreateReceiptRecorded(committed)
    );
    return;
  }

  const committed = await resolveStartupSaveReceipt(host, receipts, entry);
  if (
    committed === null ||
    committed.evidence !== "recovery-required" ||
    committed.pendingEvidence === undefined
  ) {
    return;
  }
  const state = await recordRecoveredEvidence(
    host.execution,
    entry.installationId,
    "save",
    entry.request,
    committed.pendingEvidence
  );
  if (state !== "recorded") {
    throw new Error(
      `Could not record save audit observation for request ${entry.request}`
    );
  }
  await receipts.put(
    entry.installationId,
    "save",
    entry.request,
    markSaveReceiptRecorded(committed)
  );
}

export async function recoverArtifactEvidence(
  host: Pick<ArtifactCapabilityHost, "artifacts" | "execution" | "receipts">
): Promise<readonly ArtifactEvidenceRecoveryFailure[]> {
  if (host.receipts === undefined) {
    return [];
  }
  const failures: ArtifactEvidenceRecoveryFailure[] = [];
  for (const entry of await host.receipts.listUnreconciled()) {
    try {
      await reconcileEntryOnStartup(host, entry);
    } catch (error) {
      failures.push({
        error,
        installationId: entry.installationId,
        operation: entry.operation,
        request: entry.request,
      });
    }
  }
  return failures;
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
          return await this.#withPermit(
            {
              capability: ARTIFACT_CAPABILITIES.create,
              digest: input.digest,
              invocationId: input.invocationId,
              principal: input.principal,
              signal: input.signal,
            },
            ({ assertAuthorized, signal }) =>
              this.#replayCreate(
                input,
                inputDigest,
                existing,
                assertAuthorized,
                signal
              )
          );
        }

        return await this.#withPermit(
          {
            capability: ARTIFACT_CAPABILITIES.create,
            digest: input.digest,
            invocationId: input.invocationId,
            principal: input.principal,
            signal: input.signal,
          },
          ({ assertAuthorized, signal }) =>
            this.#executeCreate(
              input,
              inputDigest,
              artifactIdSchema.parse(randomUUID()),
              assertAuthorized,
              signal
            )
        );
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
              const replayed = await this.#withPermit(
                {
                  capability: ARTIFACT_CAPABILITIES.save,
                  digest: input.digest,
                  invocationId: input.invocationId,
                  principal: input.principal,
                  signal: input.signal,
                  target: input.target,
                },
                ({ assertAuthorized, signal }) =>
                  this.#replaySave(
                    input,
                    inputDigest,
                    existing,
                    assertAuthorized,
                    signal
                  )
              );
              if (replayed !== null) {
                return replayed;
              }
            }

            return await this.#withPermit(
              {
                capability: ARTIFACT_CAPABILITIES.save,
                digest: input.digest,
                invocationId: input.invocationId,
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

  async #replayCreate(
    input: CreateArtifactRequest,
    inputDigest: string,
    existing: CreateReceipt,
    assertAuthorized: () => void,
    signal: AbortSignal
  ): Promise<CreateArtifactResult> {
    assertAuthorized();
    signal.throwIfAborted();
    const current = await loadUserArtifact(
      this.#host.artifacts,
      existing.artifactId
    );
    assertAuthorized();
    signal.throwIfAborted();
    if (existing.status === "pending") {
      if (current === null) {
        return await this.#executeCreate(
          input,
          inputDigest,
          existing.artifactId,
          assertAuthorized,
          signal
        );
      }
      const built = buildCreateReceipt(current, {
        inputDigest,
        moduleId: existing.moduleId,
        path: existing.path,
        request: input.request,
      });
      if (built === null) {
        throw denied("This file is no longer available");
      }
      const persisted = await this.#putReceiptQuietly(
        input.principal.installationId,
        "create",
        input.request,
        built.receipt
      );
      const reconciled = persisted
        ? await this.#reconcileCreateReceipt(
            input.principal.installationId,
            input.request,
            built.receipt,
            signal
          )
        : built.receipt;
      assertAuthorized();
      signal.throwIfAborted();
      return this.#toCreateResult(
        reconciled,
        input.principal,
        true,
        assertAuthorized,
        signal
      );
    }
    if (current === null) {
      throw denied("This file is no longer available");
    }
    const reconciled =
      existing.evidence === "recovery-required"
        ? await this.#reconcileCreateReceipt(
            input.principal.installationId,
            input.request,
            existing,
            signal
          )
        : existing;
    assertAuthorized();
    signal.throwIfAborted();
    return this.#toCreateResult(
      reconciled,
      input.principal,
      true,
      assertAuthorized,
      signal
    );
  }

  async #replaySave(
    input: SaveArtifactRequest,
    inputDigest: string,
    existing: SaveReceipt,
    assertAuthorized: () => void,
    signal: AbortSignal
  ): Promise<SaveArtifactResult | null> {
    assertAuthorized();
    signal.throwIfAborted();
    if (existing.inputDigest !== inputDigest) {
      return {
        kind: "refused",
        reason: "This request id was already used for a different save",
      };
    }
    if (existing.status === "pending") {
      return await this.#replayPendingSave(
        input,
        inputDigest,
        existing,
        assertAuthorized,
        signal
      );
    }
    const reconciled =
      existing.evidence === "recovery-required"
        ? await this.#reconcileSaveReceipt(
            input.principal.installationId,
            input.request,
            existing,
            signal
          )
        : existing;
    return this.#toSaveResult(reconciled, true);
  }

  async #replayPendingSave(
    input: SaveArtifactRequest,
    inputDigest: string,
    existing: PendingSaveReceipt,
    assertAuthorized: () => void,
    signal: AbortSignal
  ): Promise<SaveArtifactResult | null> {
    const current = await loadUserArtifact(
      this.#host.artifacts,
      existing.artifactId
    );
    assertAuthorized();
    signal.throwIfAborted();
    const matchedContent =
      current?.content &&
      current.content.id === existing.contentId &&
      matchesModuleSave(
        current.content.metadata,
        input.principal.installationId,
        input.request
      )
        ? current.content
        : null;
    if (matchedContent === null) {
      await this.#deleteReceiptQuietly(
        input.principal.installationId,
        "save",
        input.request
      );
      return null;
    }
    const built = buildSaveReceipt(existing.artifactId, matchedContent, {
      inputDigest,
      moduleId: existing.moduleId,
      path: existing.path,
      request: input.request,
    });
    if (built === null) {
      throw denied("This file is no longer available");
    }
    const persisted = await this.#putReceiptQuietly(
      input.principal.installationId,
      "save",
      input.request,
      built.receipt
    );
    const reconciled = persisted
      ? await this.#reconcileSaveReceipt(
          input.principal.installationId,
          input.request,
          built.receipt,
          signal
        )
      : built.receipt;
    return this.#toSaveResult(reconciled, true);
  }

  async #executeCreate(
    input: CreateArtifactRequest,
    inputDigest: string,
    artifactId: ArtifactId,
    assertAuthorized: () => void,
    signal: AbortSignal
  ): Promise<CreateArtifactResult> {
    assertAuthorized();
    signal.throwIfAborted();

    const receipt = await this.#host.execution.dispatch(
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
        const pending: PendingCreateReceipt = {
          artifactId,
          inputDigest,
          moduleId: input.principal.moduleId,
          path: input.path,
          status: "pending",
        };
        await this.#receipts.put(
          input.principal.installationId,
          "create",
          input.request,
          pending
        );
        let artifact: ArtifactResolved;
        try {
          artifact = await this.#host.artifacts.create({
            entries: {
              [input.path]: {
                bytes: input.bytes,
                mime: input.mime,
              },
            },
            id: artifactId,
            metadata: { entry: input.path },
            name: input.name,
            type: input.mime,
          });
        } catch (error) {
          const existingArtifact = await this.#host.artifacts
            .get(artifactId)
            .catch(() => null);
          if (existingArtifact === null) {
            await this.#deleteReceiptQuietly(
              input.principal.installationId,
              "create",
              input.request
            );
          }
          throw error;
        }
        const built = buildCreateReceipt(artifact, {
          inputDigest,
          moduleId: input.principal.moduleId,
          path: input.path,
          request: input.request,
        });
        if (built === null) {
          throw new Error("Created Artifact is missing its primary entry");
        }
        const persisted = await this.#putReceiptQuietly(
          input.principal.installationId,
          "create",
          input.request,
          built.receipt
        );
        if (!persisted) {
          return built.receipt;
        }
        const recorded = await recordEvidence(
          context,
          OBSERVATION.create,
          built.evidence,
          this.#host.onError
        );
        if (recorded === "recorded") {
          const finalReceipt = markCreateReceiptRecorded(built.receipt);
          const updated = await this.#putReceiptQuietly(
            input.principal.installationId,
            "create",
            input.request,
            finalReceipt
          );
          return updated ? finalReceipt : built.receipt;
        }
        return built.receipt;
      }
    );

    assertAuthorized();
    signal.throwIfAborted();
    return this.#toCreateResult(
      receipt,
      input.principal,
      false,
      assertAuthorized,
      signal
    );
  }

  async #reconcileCreateReceipt(
    installationId: InstallationId,
    request: string,
    receipt: StoredCreateReceipt,
    signal: AbortSignal
  ): Promise<StoredCreateReceipt> {
    if (
      receipt.evidence !== "recovery-required" ||
      receipt.pendingEvidence === undefined
    ) {
      return receipt;
    }
    const recorded = await recordRecoveredEvidence(
      this.#host.execution,
      installationId,
      "create",
      request,
      receipt.pendingEvidence,
      {
        ...(this.#host.onError === undefined
          ? {}
          : { onError: this.#host.onError }),
        signal,
      }
    );
    if (recorded !== "recorded") {
      return receipt;
    }
    const finalReceipt = markCreateReceiptRecorded(receipt);
    const updated = await this.#putReceiptQuietly(
      installationId,
      "create",
      request,
      finalReceipt
    );
    return updated ? finalReceipt : receipt;
  }

  async #reconcileSaveReceipt(
    installationId: InstallationId,
    request: string,
    receipt: StoredSaveReceipt,
    signal: AbortSignal
  ): Promise<StoredSaveReceipt> {
    if (
      receipt.evidence !== "recovery-required" ||
      receipt.pendingEvidence === undefined
    ) {
      return receipt;
    }
    const recorded = await recordRecoveredEvidence(
      this.#host.execution,
      installationId,
      "save",
      request,
      receipt.pendingEvidence,
      {
        ...(this.#host.onError === undefined
          ? {}
          : { onError: this.#host.onError }),
        signal,
      }
    );
    if (recorded !== "recorded") {
      return receipt;
    }
    const finalReceipt = markSaveReceiptRecorded(receipt);
    const updated = await this.#putReceiptQuietly(
      installationId,
      "save",
      request,
      finalReceipt
    );
    return updated ? finalReceipt : receipt;
  }

  async #putReceiptQuietly<Op extends ArtifactMutationOperation>(
    installationId: InstallationId,
    operation: Op,
    request: string,
    receipt: ArtifactReceiptMap[Op]
  ): Promise<boolean> {
    try {
      await this.#receipts.put(installationId, operation, request, receipt);
      return true;
    } catch (cause) {
      this.#host.onError?.(
        `Artifact ${operation} receipt write failed for request ${request}`,
        cause
      );
      return false;
    }
  }

  async #deleteReceiptQuietly(
    installationId: InstallationId,
    operation: ArtifactMutationOperation,
    request: string
  ): Promise<void> {
    try {
      await this.#receipts.delete(installationId, operation, request);
    } catch (cause) {
      this.#host.onError?.(
        `Artifact ${operation} pending receipt cleanup failed for request ${request}`,
        cause
      );
    }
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
        !(error instanceof ModuleGatewayError) &&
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
    const pending: PendingSaveReceipt = {
      artifactId: artifact.id,
      contentId: active.id,
      inputDigest,
      moduleId: input.principal.moduleId,
      path: input.target.path,
      status: "pending",
    };
    await this.#receipts.put(
      input.principal.installationId,
      "save",
      input.request,
      pending
    );

    let written: ContentResolved;
    try {
      written = await this.#host.artifacts.write({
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
        metadata: {
          lastModuleSave: {
            installationId: input.principal.installationId,
            request: input.request,
          },
        },
      });
    } catch (error) {
      const latest = await loadUserArtifact(
        this.#host.artifacts,
        artifact.id
      ).catch(() => null);
      const landed =
        latest?.content &&
        latest.content.id === active.id &&
        matchesModuleSave(
          latest.content.metadata,
          input.principal.installationId,
          input.request
        );
      if (!landed) {
        await this.#deleteReceiptQuietly(
          input.principal.installationId,
          "save",
          input.request
        );
      }
      return this.#handleSaveError(context, artifact.id, input, error);
    }

    const built = buildSaveReceipt(artifact.id, written, {
      inputDigest,
      moduleId: input.principal.moduleId,
      path: input.target.path,
      request: input.request,
    });
    if (built === null) {
      throw new Error("Saved entry is missing after write");
    }
    const persisted = await this.#putReceiptQuietly(
      input.principal.installationId,
      "save",
      input.request,
      built.receipt
    );
    if (!persisted) {
      return this.#toSaveResult(built.receipt, false);
    }
    const recorded = await recordEvidence(
      context,
      OBSERVATION.save,
      built.evidence,
      this.#host.onError
    );
    if (recorded === "recorded") {
      const finalReceipt = markSaveReceiptRecorded(built.receipt);
      const updated = await this.#putReceiptQuietly(
        input.principal.installationId,
        "save",
        input.request,
        finalReceipt
      );
      return this.#toSaveResult(updated ? finalReceipt : built.receipt, false);
    }
    return this.#toSaveResult(built.receipt, false);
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
      reason,
      this.#host.allowedFileRoots
    );
    if (answer.kind === "conflict" || answer.kind === "stale") {
      await recordEvidence(
        context,
        OBSERVATION.attempt,
        {
          artifactId: artifact.id,
          kind: "file",
          outcome: answer.kind,
        },
        this.#host.onError
      );
    }
    return answer;
  }

  async #recordRefused(
    context: TaskContext,
    artifactId: ArtifactId,
    reason: string
  ): Promise<SaveArtifactResult> {
    await recordEvidence(
      context,
      OBSERVATION.attempt,
      {
        artifactId,
        kind: "file",
        outcome: "refused",
      },
      this.#host.onError
    );
    return { kind: "refused", reason };
  }

  async #toCreateResult(
    receipt: StoredCreateReceipt,
    principal: ModulePrincipal,
    retried: boolean,
    assertAuthorized: () => void,
    signal: AbortSignal
  ): Promise<CreateArtifactResult> {
    const binding = await this.#openBinding(
      receipt.artifactId,
      receipt.contentId,
      receipt.path,
      principal,
      assertAuthorized,
      signal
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
    principal: ModulePrincipal,
    assertAuthorized: () => void,
    signal: AbortSignal
  ): Promise<string | null> {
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
    assertAuthorized();
    signal.throwIfAborted();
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
