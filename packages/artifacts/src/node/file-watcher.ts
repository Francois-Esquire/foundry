import {
  type WatchedFileChange,
  type WatchedFileTarget,
  watchFiles,
} from "@foundry/lib/node/file-watch";
import type { ContentTree } from "../schema";

export type TrackedArtifactFile = WatchedFileTarget;

export type ArtifactFileChange = WatchedFileChange;

export interface ArtifactFileWatcherOptions {
  readonly debounceMs?: number;
  readonly onError?: (error: unknown, directory: string) => void;
}

export interface ArtifactFileWatcher {
  check(target: TrackedArtifactFile): Promise<ArtifactFileChange | null>;
  close(): Promise<void>;
  subscribe(
    targets: readonly TrackedArtifactFile[],
    onChange: (changes: readonly ArtifactFileChange[]) => void
  ): () => void;
  watchedDirectories(): readonly string[];
}

export function trackedArtifactFiles(tree: ContentTree): TrackedArtifactFile[] {
  const tracked: TrackedArtifactFile[] = [];
  for (const node of Object.values(tree)) {
    if (node.type === "file" && node.file !== undefined) {
      tracked.push({
        bytes: node.bytes,
        digest: node.digest,
        file: node.file,
      });
    }
  }
  return tracked;
}

export function artifactFileWatcher(
  options: ArtifactFileWatcherOptions = {}
): ArtifactFileWatcher {
  const watcher = watchFiles(options);
  let closed = false;

  return {
    check: (target) => watcher.check(target),
    async close() {
      closed = true;
      await watcher.close();
    },
    subscribe(targets, onChange) {
      if (closed) {
        throw new Error("Artifact file watcher is closed");
      }
      const subscription = watcher.subscribe(targets, onChange);
      return () => {
        subscription.close().catch(() => undefined);
      };
    },
    watchedDirectories: () => watcher.watchedDirectories(),
  };
}
