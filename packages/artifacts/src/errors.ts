import { DomainError, type DomainErrorOptions } from "@foundry/core/errors";
import { StorageApplicationError } from "@foundry/core/storage";
import type { Revision } from "@foundry/lib/revision";
import type { Timestamp } from "@foundry/lib/time";

import type { ArtifactId, ContentId } from "./ids";

export const ARTIFACT_ERROR_CODES = [
  "not_found",
  "conflict",
  "revision_conflict",
  "validation",
  "invalid_state",
  "rolled_back",
  "in_use",
  "file_pointer",
  "file_too_large",
] as const;

export type ArtifactErrorCode = (typeof ARTIFACT_ERROR_CODES)[number];

export class ArtifactError extends DomainError<ArtifactErrorCode> {}

export class ArtifactApplicationError extends StorageApplicationError {
  readonly artifactIds: readonly ArtifactId[];
  constructor(artifactIds: readonly ArtifactId[], options: ErrorOptions) {
    super(
      "Artifact records committed; filesystem application requires recovery",
      options
    );
    this.artifactIds = artifactIds;
  }
}

export class TransactionRolledBackError extends ArtifactError {
  constructor(options: DomainErrorOptions) {
    super(
      "rolled_back",
      "[artifacts] A write joined to this transaction failed, so it was rolled back",
      options
    );
  }
}

export class ArtifactNotFoundError extends ArtifactError {
  readonly artifactId: ArtifactId;
  constructor(artifactId: ArtifactId, options?: DomainErrorOptions) {
    super("not_found", `[artifacts] Artifact "${artifactId}" was not found`, {
      ...options,
      details: {
        ...(options?.details ?? {}),
        artifactId,
      },
    });
    this.artifactId = artifactId;
  }
}

export class ContentNotFoundError extends ArtifactError {
  readonly contentId: ContentId;
  constructor(contentId: ContentId, options?: DomainErrorOptions) {
    super("not_found", `[artifacts] Content "${contentId}" was not found`, {
      ...options,
      details: {
        ...(options?.details ?? {}),
        contentId,
      },
    });
    this.contentId = contentId;
  }
}

export class ArtifactExistsError extends ArtifactError {
  readonly artifactId: ArtifactId;
  constructor(artifactId: ArtifactId, options?: DomainErrorOptions) {
    super("conflict", `[artifacts] Artifact "${artifactId}" already exists`, {
      ...options,
      details: {
        ...(options?.details ?? {}),
        artifactId,
      },
    });
    this.artifactId = artifactId;
  }
}

export interface StaleContentState {
  readonly contentId: ContentId | null;
  readonly revision: Revision | null;
  readonly updatedAt: Timestamp | null;
}

export class StaleContentError extends ArtifactError {
  readonly artifactId: ArtifactId | null;
  readonly current: StaleContentState;
  constructor(
    artifactId: ArtifactId | null,
    current: StaleContentState,
    contentId?: ContentId,
    options?: DomainErrorOptions
  ) {
    super(
      "revision_conflict",
      artifactId === null
        ? `[artifacts] Content "${contentId ?? current.contentId ?? "unknown"}" changed under the write`
        : `[artifacts] Artifact "${artifactId}" changed under the write`,
      {
        ...options,
        details: {
          ...(options?.details ?? {}),
          artifactId,
          contentId: contentId ?? current.contentId,
          currentRevision: current.revision,
        },
      }
    );
    this.artifactId = artifactId;
    this.current = current;
  }
}

export class DuplicateTagError extends ArtifactError {
  readonly artifactId: ArtifactId;
  readonly tag: string;
  constructor(
    artifactId: ArtifactId,
    tag: string,
    options?: DomainErrorOptions
  ) {
    super(
      "conflict",
      `[artifacts] Artifact "${artifactId}" already has a Content tagged "${tag}"`,
      {
        ...options,
        details: {
          ...(options?.details ?? {}),
          artifactId,
          tag,
        },
      }
    );
    this.artifactId = artifactId;
    this.tag = tag;
  }
}

export class ArtifactInUseError extends ArtifactError {
  readonly artifactId: ArtifactId;
  constructor(artifactId: ArtifactId, options?: DomainErrorOptions) {
    super(
      "in_use",
      `[artifacts] Artifact "${artifactId}" is pinned and cannot be deleted`,
      {
        ...options,
        details: {
          ...(options?.details ?? {}),
          artifactId,
        },
      }
    );
    this.artifactId = artifactId;
  }
}

export class ContentInUseError extends ArtifactError {
  readonly contentId: ContentId;
  constructor(contentId: ContentId, options?: DomainErrorOptions) {
    super(
      "in_use",
      `[artifacts] Content "${contentId}" is pinned and cannot be deleted`,
      {
        ...options,
        details: {
          ...(options?.details ?? {}),
          contentId,
        },
      }
    );
    this.contentId = contentId;
  }
}

export class ContentStateError extends ArtifactError {
  readonly contentId: ContentId;
  readonly state: string;
  readonly operation: string;
  constructor(
    contentId: ContentId,
    state: string,
    operation: string,
    options?: DomainErrorOptions
  ) {
    super(
      "invalid_state",
      `[artifacts] Content "${contentId}" is ${state}; cannot ${operation}`,
      {
        ...options,
        details: {
          ...(options?.details ?? {}),
          contentId,
          operation,
          state,
        },
      }
    );
    this.contentId = contentId;
    this.state = state;
    this.operation = operation;
  }
}

export class InvalidArtifactInputError extends ArtifactError {
  readonly field: string;
  constructor(field: string, reason: string, options?: DomainErrorOptions) {
    super("validation", `[artifacts] invalid ${field}: ${reason}`, {
      ...options,
      details: {
        ...(options?.details ?? {}),
        field,
        reason,
      },
    });
    this.field = field;
  }
}

export class FilePointerError extends ArtifactError {
  readonly key: string;
  readonly path: string;
  constructor(key: string, path: string, options?: DomainErrorOptions) {
    super(
      "file_pointer",
      `[artifacts] metadata.${key} points at "${path}", not in the tree`,
      {
        ...options,
        details: {
          ...(options?.details ?? {}),
          key,
          path,
        },
      }
    );
    this.key = key;
    this.path = path;
  }
}

export class FileTooLargeError extends ArtifactError {
  readonly path: string | null;
  readonly bytes: number;
  readonly limit: number;
  constructor(
    path: string | null,
    bytes: number,
    limit: number,
    options?: DomainErrorOptions
  ) {
    super(
      "file_too_large",
      path === null
        ? `[artifacts] tree is ${String(bytes)} bytes; limit ${String(limit)}`
        : `[artifacts] "${path}" is ${String(bytes)} bytes; limit ${String(limit)}`,
      {
        ...options,
        details: {
          ...(options?.details ?? {}),
          bytes,
          limit,
          path,
        },
      }
    );
    this.path = path;
    this.bytes = bytes;
    this.limit = limit;
  }
}
