import { execFileSync } from "node:child_process";
import type { SpyglassSourceTreeInput } from "../wasm/runtime";

const MAX_BUFFER = 64 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;

export interface CollectedGitHistory {
  git?: SpyglassSourceTreeInput["git"];
  unavailableReason?: SpyglassSourceTreeInput["gitUnavailableReason"];
}

function runGit(root: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: MAX_BUFFER,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: GIT_TIMEOUT_MS,
  });
}

function isMissingBinary(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

export function collectGitHistory(root: string): CollectedGitHistory {
  try {
    const inside = runGit(root, ["rev-parse", "--is-inside-work-tree"]).trim();
    if (inside !== "true") {
      return { unavailableReason: "not-git-repository" };
    }
  } catch (error) {
    if (isMissingBinary(error)) {
      return { unavailableReason: "git-unavailable" };
    }
    return { unavailableReason: "not-git-repository" };
  }

  try {
    const shallow =
      runGit(root, ["rev-parse", "--is-shallow-repository"]).trim() === "true";
    const trackedRaw = runGit(root, ["ls-files", "-z"]);
    const trackedFiles = trackedRaw.split("\0").filter((entry) => entry !== "");
    const log = runGit(root, [
      "log",
      "-z",
      "--numstat",
      "-M",
      "--relative",
      "--format=%x01%H%x00%cI%x00%aN",
      "--",
      ".",
    ]);
    return { git: { log, shallow, trackedFiles } };
  } catch {
    return { unavailableReason: "git-unavailable" };
  }
}
