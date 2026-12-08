import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { ArtifactSubstrate } from "@foundry/artifacts";
import { Artifacts } from "@foundry/artifacts";
import { blobFiles, JsonArtifactStore } from "@foundry/artifacts/node";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import type { FeedPublisher } from "~/lib/feed";
import { feedMetadataOf, feedPublisher, listFeedArtifacts } from "~/lib/feed";
import type { FeedReader } from "~/lib/feed/read";
import { feedReader } from "~/lib/feed/read";

export interface FeedStore {
  readonly artifacts: ArtifactSubstrate;
  readonly publisher: FeedPublisher;
  readonly read: FeedReader;
}

export function openFeed(
  root: string | undefined,
  workspace: { readonly id: string; readonly root: string }
): FeedStore {
  const artifacts: ArtifactSubstrate =
    root === undefined
      ? new Artifacts({ store: new MemoryArtifactStore() })
      : new Artifacts({
          files: blobFiles(join(root, "blobs")),
          store: new JsonArtifactStore({ path: join(root, "records.json") }),
        });
  return {
    artifacts,
    publisher: feedPublisher(
      artifacts,
      {
        id: workspace.id,
        name: basename(workspace.root),
        root: workspace.root,
      },
      { readMedia: (path) => readFile(path) }
    ),
    read: feedReader(artifacts),
  };
}

function isCancelledFeedWrite(
  metadata: Record<string, unknown> | undefined
): boolean {
  const feed = metadata?.feed;
  if (typeof feed !== "object" || feed === null || !("input" in feed)) {
    return false;
  }
  const { input } = feed as { readonly input?: unknown };
  return (
    typeof input === "object" &&
    input !== null &&
    "status" in input &&
    (input as { readonly status?: unknown }).status === "cancelled"
  );
}

export function gateCancelledFeedWrites() {
  const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
  const writeStarted = Promise.withResolvers<void>();
  const releaseWrite = Promise.withResolvers<void>();
  const originalWrite = artifacts.write.bind(artifacts);
  artifacts.write = async (input) => {
    if (isCancelledFeedWrite(input.metadata)) {
      writeStarted.resolve();
      await releaseWrite.promise;
    }
    return await originalWrite(input);
  };
  return { artifacts, releaseWrite, writeStarted };
}

export async function feedInputStatuses(
  artifacts: ArtifactSubstrate
): Promise<string[]> {
  return (await listFeedArtifacts(artifacts)).flatMap((artifact) => {
    const status = feedMetadataOf(artifact)?.input?.status;
    return status === undefined ? [] : [status];
  });
}
