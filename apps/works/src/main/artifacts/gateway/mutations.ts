import { createHash } from "node:crypto";
import {
  type ArtifactId,
  type ArtifactResolved,
  type ArtifactSubstrate,
  type ContentId,
  ContentStateError,
  StaleContentError,
} from "@foundry/artifacts";
import type { Permit } from "@foundry/authorization";
import { toIsoString } from "@foundry/lib/time";
import {
  ModuleGatewayError,
  type ModulePrincipal,
} from "@foundry/modules/gateway";
import type { ExecutionRuns, TaskContext } from "@foundry.sh/marbles/lib";
import { observeResult } from "~/main/execution/contract";
import { authorizeRuntimePermit } from "~/main/gateway/authority";
import { denied } from "~/main/gateway/provider-kit";
import { KeyedTurns } from "~/main/platform/turns";
import { WORKS_TASKS } from "~/shared/execution";
import {
  type FileSaveEvidence,
  fileSaveEvidence,
  OBSERVATION,
} from "~/shared/observations";
import { ARTIFACT_CAPABILITIES } from "./contract";
import { type ArtifactCapabilityHost, entryOf, loadUserArtifact } from "./host";

interface CreateReceipt {
  readonly artifactId: ArtifactId;
  readonly bytes: number;
  readonly contentId: ContentId;
  readonly digest: string;
  readonly inputDigest: string;
  readonly path: string;
  readonly updatedAt: string;
}

interface SaveReceipt {
  readonly bytes: number;
  readonly contentId: ContentId;
  readonly digest: string;
  readonly evidence: "recorded" | "recovery-required";
  readonly inputDigest: string;
  readonly updatedAt: string;
}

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
  readonly mode: "write";
  readonly path: string;
  readonly retried: boolean;
  readonly updatedAt: string;
}

export interface SaveArtifactTarget {
  readonly artifactId: ArtifactId;
  readonly checkBinding?: () => void;
  readonly expectedContentId?: ContentId;
  readonly path: string;
  readonly scopePermit?: Permit;
}

export interface SaveArtifactRequest {
  readonly digest: string;
  readonly expectedDigest: string;
  readonly invocationId: string;
  readonly maxBytes: number;
  readonly principal: ModulePrincipal;
  readonly request: string;
  readonly signal: AbortSignal;
  readonly target: SaveArtifactTarget;
  readonly text: string;
}

export type SaveArtifactResult =
  | {
      readonly bytes: number;
      readonly contentId: ContentId;
      readonly digest: string;
      readonly evidence: "recorded" | "recovery-required";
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

function receiptKey(installationId: string, request: string): string {
  return `${installationId}\u0000${request}`;
}

function findCommittedEvidence(
  runs: Pick<ExecutionRuns, "list">,
  installationId: string,
  request: string,
  observationType: typeof OBSERVATION.create | typeof OBSERVATION.save
): FileSaveEvidence | null {
  for (const run of runs.list()) {
    if (
      run.correlation.installationId !== installationId ||
      run.correlation.request !== request
    ) {
      continue;
    }
    for (const observation of run.observations) {
      if (
        observation.kind === "result" &&
        observation.type === observationType
      ) {
        const evidence = fileSaveEvidence(observation);
        if (evidence !== null) {
          return evidence;
        }
      }
    }
  }
  return null;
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
  if (currentEntry.bytes > maxBytes) {
    return {
      kind: "stale",
      reason: "This file changed elsewhere and is too large to return inline",
    };
  }
  const file = await artifacts.readFile(currentContent.id, path);
  if (file === null) {
    throw denied("This file is no longer available");
  }
  return {
    current: {
      bytes: file.bytes,
      contentId: currentContent.id,
      digest: file.digest,
      text: new TextDecoder("utf-8", { fatal: false }).decode(file.blob),
    },
    kind: "conflict",
    reason,
  };
}

export class ArtifactMutations {
  readonly #artifactTurns = new KeyedTurns<ArtifactId>();
  readonly #createReceipts = new Map<string, CreateReceipt>();
  readonly #createTurns = new KeyedTurns<string>();
  readonly #host: ArtifactCapabilityHost;
  readonly #requestTurns = new KeyedTurns<string>();
  readonly #saveReceipts = new Map<string, SaveReceipt>();

  constructor(host: ArtifactCapabilityHost) {
    this.#host = host;
  }

  create(input: CreateArtifactRequest): Promise<CreateArtifactResult> {
    const key = receiptKey(input.principal.installationId, input.request);
    const inputDigest = sha256Hex(
      JSON.stringify({
        bytes: sha256Hex(input.bytes),
        mime: input.mime,
        name: input.name,
        path: input.path,
      })
    );
    return this.#createTurns.run(
      key,
      async () => {
        input.signal.throwIfAborted();
        const existing = this.#lookupCreateReceipt(
          input.principal.installationId,
          input.request
        );
        if (existing !== null) {
          if (existing.inputDigest !== inputDigest) {
            throw new ModuleGatewayError(
              "invalid-input",
              "This request id was already used to create a different file"
            );
          }
          const { permit } = await authorizeRuntimePermit(
            this.#host.modules,
            input.principal,
            {
              capability: ARTIFACT_CAPABILITIES.create,
              digest: input.digest,
            },
            `${input.invocationId}:create-retry`,
            input.signal
          );
          permit.release();
          const current = await loadUserArtifact(
            this.#host.artifacts,
            existing.artifactId
          );
          if (current === null) {
            throw denied("This file is no longer available");
          }
          const binding = this.#openBinding(
            existing.artifactId,
            existing.contentId,
            existing.path,
            input.principal
          );
          return {
            artifactId: existing.artifactId,
            binding,
            bytes: existing.bytes,
            contentId: existing.contentId,
            digest: existing.digest,
            mode: "write",
            path: existing.path,
            retried: true,
            updatedAt: existing.updatedAt,
          };
        }

        const { permit } = await authorizeRuntimePermit(
          this.#host.modules,
          input.principal,
          {
            capability: ARTIFACT_CAPABILITIES.create,
            digest: input.digest,
          },
          `${input.invocationId}:create`,
          input.signal
        );
        try {
          const created = await this.#host.execution.dispatch(
            WORKS_TASKS.fileCreate,
            {
              correlation: {
                installationId: input.principal.installationId,
                moduleId: input.principal.moduleId,
                request: input.request,
                runtimeInstanceId: input.principal.runtimeInstanceId,
              },
              signal: permit.signal,
            },
            async (context) => {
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
                input: inputDigest,
                kind: "file",
                moduleId: input.principal.moduleId,
                operation: input.request,
                path: input.path,
                updatedAt,
              };
              await observeResult(context, OBSERVATION.create, evidence);
              return {
                artifactId: artifact.id,
                bytes: entry.bytes,
                contentId: content.id,
                digest: entry.digest,
                inputDigest,
                path: input.path,
                updatedAt,
              } satisfies CreateReceipt;
            }
          );
          this.#createReceipts.set(key, created);
          const binding = this.#openBinding(
            created.artifactId,
            created.contentId,
            created.path,
            input.principal
          );
          return {
            artifactId: created.artifactId,
            binding,
            bytes: created.bytes,
            contentId: created.contentId,
            digest: created.digest,
            mode: "write",
            path: created.path,
            retried: false,
            updatedAt: created.updatedAt,
          };
        } finally {
          permit.release();
        }
      },
      { signal: input.signal }
    );
  }

  save(input: SaveArtifactRequest): Promise<SaveArtifactResult> {
    const key = receiptKey(input.principal.installationId, input.request);
    const inputDigest = sha256Hex(
      JSON.stringify({
        artifactId: input.target.artifactId,
        expectedContentId: input.target.expectedContentId ?? null,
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
            const existing = this.#lookupSaveReceipt(
              input.principal.installationId,
              input.request
            );
            if (existing !== null) {
              const { permit } = await authorizeRuntimePermit(
                this.#host.modules,
                input.principal,
                {
                  capability: ARTIFACT_CAPABILITIES.save,
                  digest: input.digest,
                },
                `${input.invocationId}:save-retry`,
                input.signal
              );
              permit.release();
              input.target.checkBinding?.();
              if (existing.inputDigest !== inputDigest) {
                return {
                  kind: "refused",
                  reason:
                    "This request id was already used for a different save",
                };
              }
              return {
                bytes: existing.bytes,
                contentId: existing.contentId,
                digest: existing.digest,
                evidence: existing.evidence,
                kind: "saved",
                retried: true,
                updatedAt: existing.updatedAt,
              };
            }

            const { permit } = await authorizeRuntimePermit(
              this.#host.modules,
              input.principal,
              {
                capability: ARTIFACT_CAPABILITIES.save,
                digest: input.digest,
              },
              `${input.invocationId}:save`,
              input.signal
            );
            const saveSignal =
              input.target.scopePermit === undefined
                ? permit.signal
                : AbortSignal.any([
                    permit.signal,
                    input.target.scopePermit.signal,
                  ]);
            try {
              input.target.checkBinding?.();
              return await this.#host.execution.dispatch(
                WORKS_TASKS.fileSave,
                {
                  correlation: {
                    artifactId: input.target.artifactId,
                    installationId: input.principal.installationId,
                    moduleId: input.principal.moduleId,
                    request: input.request,
                    runtimeInstanceId: input.principal.runtimeInstanceId,
                  },
                  signal: saveSignal,
                },
                (context) => this.#executeSave(context, input, key, inputDigest)
              );
            } finally {
              permit.release();
            }
          },
          { signal: input.signal }
        ),
      { signal: input.signal }
    );
  }

  async #executeSave(
    context: TaskContext,
    input: SaveArtifactRequest,
    key: string,
    inputDigest: string
  ): Promise<SaveArtifactResult> {
    context.signal.throwIfAborted();
    const artifact = await loadUserArtifact(
      this.#host.artifacts,
      input.target.artifactId
    );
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
      key,
      inputDigest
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
      input.target.expectedContentId !== undefined &&
      artifact.contentId !== input.target.expectedContentId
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
    key: string,
    inputDigest: string
  ): Promise<SaveArtifactResult> {
    const active = artifact.content;
    if (active === null) {
      throw denied("This file is no longer available");
    }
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
        input: inputDigest,
        kind: "file",
        moduleId: input.principal.moduleId,
        operation: input.request,
        path: input.target.path,
        updatedAt,
      };
      const recorded = await observeResult(context, OBSERVATION.save, evidence);
      const receipt: SaveReceipt = {
        bytes: savedEntry.bytes,
        contentId: written.id,
        digest: savedEntry.digest,
        evidence: recorded ? "recorded" : "recovery-required",
        inputDigest,
        updatedAt,
      };
      this.#saveReceipts.set(key, receipt);
      return {
        bytes: receipt.bytes,
        contentId: receipt.contentId,
        digest: receipt.digest,
        evidence: receipt.evidence,
        kind: "saved",
        retried: false,
        updatedAt: receipt.updatedAt,
      };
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
      await observeResult(context, OBSERVATION.attempt, {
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
    await observeResult(context, OBSERVATION.attempt, {
      artifactId,
      kind: "file",
      outcome: "refused",
    });
    return { kind: "refused", reason };
  }

  #lookupCreateReceipt(
    installationId: string,
    request: string
  ): CreateReceipt | null {
    const key = receiptKey(installationId, request);
    const cached = this.#createReceipts.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const evidence = findCommittedEvidence(
      this.#host.execution.runs,
      installationId,
      request,
      OBSERVATION.create
    );
    if (evidence === null || evidence.path === null) {
      return null;
    }
    const restored: CreateReceipt = {
      artifactId: evidence.artifactId as ArtifactId,
      bytes: evidence.bytes,
      contentId: evidence.contentId as ContentId,
      digest: evidence.digest,
      inputDigest: evidence.input,
      path: evidence.path,
      updatedAt: evidence.updatedAt,
    };
    this.#createReceipts.set(key, restored);
    return restored;
  }

  #lookupSaveReceipt(
    installationId: string,
    request: string
  ): SaveReceipt | null {
    const key = receiptKey(installationId, request);
    const cached = this.#saveReceipts.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const evidence = findCommittedEvidence(
      this.#host.execution.runs,
      installationId,
      request,
      OBSERVATION.save
    );
    if (evidence === null) {
      return null;
    }
    const restored: SaveReceipt = {
      bytes: evidence.bytes,
      contentId: evidence.contentId as ContentId,
      digest: evidence.digest,
      evidence: "recorded",
      inputDigest: evidence.input,
      updatedAt: evidence.updatedAt,
    };
    this.#saveReceipts.set(key, restored);
    return restored;
  }

  #openBinding(
    artifactId: ArtifactId,
    contentId: ContentId,
    entry: string,
    principal: ModulePrincipal
  ): string | null {
    const opened = this.#host.bindings?.open?.(
      { artifactId, contentId, entry, mode: "write" },
      principal
    );
    return opened?.id ?? null;
  }
}
