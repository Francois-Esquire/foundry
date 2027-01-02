import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  StatDigestCache,
  type WatchedFileChange,
  watchDirectory,
  watchFiles,
} from "@foundry/lib/node/file-watch";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "lib-file-watch-"));
});

afterEach(async () => {
  await rm(directory, { force: true, recursive: true });
});

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function waitFor<T>(
  check: () => T | undefined,
  timeoutMs = 3000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for watcher condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("StatDigestCache", () => {
  it("hashes files, reuses cached digests, and invalidates on preserved-mtime swaps or removal", async () => {
    const cache = new StatDigestCache();
    const file = join(directory, "note.txt");
    await writeFile(file, "aaaa");

    const first = await cache.inspect(file);
    expect(first, "initial").toEqual({
      bytes: 4,
      digest: sha256("aaaa"),
      kind: "present",
    });

    const originalStat = await stat(file);
    const staging = join(directory, "note.tmp");
    await writeFile(staging, "bbbb");
    await utimes(staging, originalStat.atime, originalStat.mtime);
    await rename(staging, file);

    const swapped = await cache.inspect(file);
    expect(swapped, "same-size preserved-mtime rename detected").toEqual({
      bytes: 4,
      digest: sha256("bbbb"),
      kind: "present",
    });

    await rm(file);
    expect(await cache.inspect(file), "removed file").toEqual({
      kind: "removed",
    });
    expect(
      await cache.inspect(directory),
      "directory treated as removed"
    ).toEqual({ kind: "removed" });

    if (process.platform !== "win32") {
      const fifo = join(directory, "pipe.fifo");
      execFileSync("mkfifo", [fifo]);
      expect(
        await cache.inspect(fifo),
        "FIFO treated as removed without hanging"
      ).toEqual({ kind: "removed" });
    }
  });
});

describe("watchFiles", () => {
  it("watches edits, atomic replacements, removals, and cleans up directories", async () => {
    const file = join(directory, "watched.txt");
    const sibling = join(directory, "ignored.txt");
    await writeFile(file, "v1");

    const errors: unknown[] = [];
    const watcher = watchFiles({
      debounceMs: 15,
      onError: (error) => errors.push(error),
    });

    try {
      const initial = {
        bytes: 2,
        digest: sha256("v1"),
        file,
      };
      expect(await watcher.check(initial), "unchanged before edit").toBeNull();

      const changes: WatchedFileChange[] = [];
      const sub = watcher.subscribe([initial], (batch) => {
        changes.push(...batch);
      });
      const failingSub = watcher.subscribe([initial], () => {
        throw new Error("subscriber failure");
      });

      expect(watcher.watchedDirectories(), "one parent watched").toHaveLength(
        1
      );

      await writeFile(sibling, "noise");
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(changes, "untracked sibling ignored").toEqual([]);

      await writeFile(file, "version-2");
      await waitFor(() =>
        changes.find(
          (change) =>
            change.kind === "changed" && change.digest === sha256("version-2")
        )
      );
      expect(
        errors.length,
        "throwing subscriber isolated via onError"
      ).toBeGreaterThanOrEqual(1);

      await failingSub.close();

      const staging = join(directory, "watched.tmp");
      await writeFile(staging, "version-3");
      await rename(staging, file);
      await waitFor(() =>
        changes.find(
          (change) =>
            change.kind === "changed" && change.digest === sha256("version-3")
        )
      );

      await rm(file);
      await waitFor(() => changes.find((change) => change.kind === "removed"));

      await sub.close();
      expect(watcher.watchedDirectories(), "directory released").toEqual([]);
    } finally {
      await watcher.close();
    }
  });
});

describe("watchDirectory", () => {
  it("reports non-ignored directory changes and falls back to polling on watch errors", async () => {
    const sub = join(directory, "tree");
    await mkdir(sub, { recursive: true });
    await new Promise((resolve) => setTimeout(resolve, 60));

    let hits = 0;
    const errors: unknown[] = [];
    const seenIgnored: string[] = [];
    const handle = await watchDirectory(
      sub,
      () => {
        hits += 1;
      },
      (error) => {
        errors.push(error);
      },
      {
        ignore: (name) => {
          if (name.includes("skip")) {
            seenIgnored.push(name);
            return true;
          }
          return false;
        },
      }
    );
    try {
      await new Promise((resolve) => setTimeout(resolve, 60));
      const baseline = hits;
      await writeFile(join(sub, "skip.txt"), "ignored");
      await waitFor(() => (seenIgnored.length > 0 ? seenIgnored : undefined));
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(hits, "ignored file does not notify").toBe(baseline);

      await writeFile(join(sub, "keep.txt"), "trigger");
      await waitFor(() => (hits > baseline ? hits : undefined));
      expect(errors, "no errors on valid directory").toEqual([]);
    } finally {
      await handle.close();
    }

    let pollHits = 0;
    const fallbackErrors: unknown[] = [];
    const fallbackHandle = await watchDirectory(
      join(directory, "does-not-exist"),
      () => {
        pollHits += 1;
      },
      (error) => {
        fallbackErrors.push(error);
      },
      {
        pollIntervalMs: 25,
      }
    );
    try {
      expect(fallbackErrors.length, "initial watch error reported").toBe(1);
      await waitFor(() => (pollHits > 0 ? pollHits : undefined));
    } finally {
      await fallbackHandle.close();
    }
  });
});
