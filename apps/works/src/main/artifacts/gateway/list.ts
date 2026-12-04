import {
  type ArtifactCursor,
  type ArtifactResolved,
  type ArtifactSubstrate,
  artifactIdSchema,
  isUsableContent,
  rootPath,
} from "@foundry/artifacts";
import { toIsoString, toTimestamp } from "@foundry/lib/time";
import { ModuleGatewayError } from "@foundry/modules/gateway";
import { z } from "zod";
import { type ArtifactEntrySummary, entryOf, inArtifactScope } from "./host";

const MAX_BATCH_LIMIT = 200;
const MAX_SCAN_BATCHES = 5;
const MAX_SCAN_ITEMS = 1000;

const cursorSchema = z
  .object({
    at: z.number().int().nonnegative(),
    id: z.string().min(1),
  })
  .strict();

interface ListedArtifactItem {
  readonly artifactId: string;
  readonly contentId: string | null;
  readonly entry: ArtifactEntrySummary | null;
  readonly name: string;
  readonly type: string;
  readonly updatedAt: string;
}

export interface ListedArtifactsPage {
  readonly items: readonly ListedArtifactItem[];
  readonly next: string | null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function encodeCursor(
  cursor: Pick<ArtifactCursor, "createdAt" | "id">
): string {
  return Buffer.from(
    JSON.stringify({
      at: Number(cursor.createdAt),
      id: cursor.id,
    }),
    "utf8"
  ).toString("base64url");
}

function decodeCursor(cursor: string): ArtifactCursor {
  const raw = parseJson(Buffer.from(cursor, "base64url").toString("utf8"));
  const parsed = cursorSchema.safeParse(raw);
  const id = parsed.success ? artifactIdSchema.safeParse(parsed.data.id) : null;
  if (!(parsed.success && id?.success)) {
    throw new ModuleGatewayError("invalid-input", "The cursor is invalid");
  }
  return {
    createdAt: toTimestamp(parsed.data.at),
    id: id.data,
  };
}

function summarizeListed(artifact: ArtifactResolved): ListedArtifactItem {
  const { content } = artifact;
  const primaryPath =
    content && isUsableContent(content) ? rootPath(content) : null;
  return {
    artifactId: artifact.id,
    contentId: artifact.contentId,
    entry: primaryPath === null ? null : entryOf(content, primaryPath),
    name: artifact.name,
    type: artifact.type,
    updatedAt: toIsoString(content?.updatedAt ?? artifact.updatedAt),
  };
}

function formatPage(
  items: readonly ArtifactResolved[],
  next: Pick<ArtifactCursor, "createdAt" | "id"> | null
): ListedArtifactsPage {
  return {
    items: items.map(summarizeListed),
    next: next === null ? null : encodeCursor(next),
  };
}

export async function listScopedArtifacts(
  artifacts: Pick<ArtifactSubstrate, "list">,
  scope: readonly string[],
  pageSize: number,
  cursor: string | undefined,
  signal?: AbortSignal
): Promise<ListedArtifactsPage> {
  const normalizedScope = scope.map((type) => type.toLowerCase());
  const matched: ArtifactResolved[] = [];
  let position = cursor === undefined ? undefined : decodeCursor(cursor);
  const batchLimit = Math.min(pageSize + 1, MAX_BATCH_LIMIT);
  let batches = 0;
  let scanned = 0;
  for (;;) {
    signal?.throwIfAborted();
    const page = await artifacts.list({
      ...(position === undefined ? {} : { cursor: position }),
      includeArchived: false,
      limit: batchLimit,
    });
    batches += 1;
    scanned += page.items.length;
    for (const artifact of page.items) {
      if (!inArtifactScope(normalizedScope, artifact)) {
        continue;
      }
      matched.push(artifact);
      if (matched.length > pageSize) {
        const items = matched.slice(0, pageSize);
        return formatPage(items, items.at(-1) ?? null);
      }
    }
    if (page.nextCursor === undefined) {
      return formatPage(matched, null);
    }
    if (batches >= MAX_SCAN_BATCHES || scanned >= MAX_SCAN_ITEMS) {
      return formatPage(matched, page.items.at(-1) ?? page.nextCursor);
    }
    position = page.nextCursor;
  }
}
