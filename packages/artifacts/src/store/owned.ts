import { ownedWrite as withOwnedEvents } from "@foundry/lib/plain-json";

import type { BlobId } from "../ids";
import type { ArtifactRecords, Blob, Content, ContentTree } from "../schema";
import type { ArtifactStoreWrite } from "./index";

export function ownedWrite(write: ArtifactStoreWrite): ArtifactStoreWrite {
  const copy = withOwnedEvents(write);
  return copy.putBlobs === undefined
    ? copy
    : { ...copy, putBlobs: copy.putBlobs.map(ownedBlob) };
}

export function ownedRecords(records: ArtifactRecords): ArtifactRecords {
  const copy = structuredClone(records);
  return { ...copy, blobs: copy.blobs.map(ownedBlob) };
}

export function normalizeStoredContent(content: Content): Content {
  const tree = normalizeStoredTree(content.tree);
  return tree === content.tree ? content : { ...content, tree };
}

function normalizeStoredTree(tree: ContentTree): ContentTree {
  if (typeof tree !== "object" || tree === null || Array.isArray(tree)) {
    return tree;
  }
  let changed = false;
  const normalized: [string, ContentTree[string]][] = [];
  for (const [key, node] of Object.entries(tree)) {
    if (isLegacyBlobFile(node)) {
      changed = true;
      const { blobId, ...rest } = node;
      normalized.push([key, { ...rest, blob: blobId } as ContentTree[string]]);
    } else {
      normalized.push([key, node]);
    }
  }
  return changed ? (Object.fromEntries(normalized) as ContentTree) : tree;
}

interface LegacyStoredFile {
  readonly blob?: unknown;
  readonly blobId?: unknown;
  readonly file?: unknown;
  readonly type?: unknown;
}

function isLegacyBlobFile(
  node: unknown
): node is Record<string, unknown> & { readonly blobId: BlobId } {
  if (typeof node !== "object" || node === null || Array.isArray(node)) {
    return false;
  }
  const candidate = node as LegacyStoredFile;
  return (
    candidate.type === "file" &&
    typeof candidate.blobId === "string" &&
    candidate.blob === undefined &&
    candidate.file === undefined
  );
}

function ownedBlob(blob: Blob): Blob {
  return blob.bytes === undefined
    ? blob
    : { ...blob, bytes: new Uint8Array(blob.bytes) };
}
