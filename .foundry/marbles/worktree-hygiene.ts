import {
  artifact,
  feed,
  git,
  run,
  schedule,
  step,
  workflow,
  worktree,
} from "@foundry.sh/marbles";
import { z } from "zod";

interface MergedPr {
  readonly headRefName: string;
  readonly mergedAt: string;
  readonly number: number;
  readonly url: string;
}

interface WorktreeStatus {
  readonly branch: string | null;
  readonly dirty: boolean;
  readonly mergedPr?: {
    readonly mergedAt: string;
    readonly number: number;
    readonly url: string;
  };
  readonly pruned: boolean;
  readonly pruneError?: string;
  readonly root: string;
  readonly state:
    | "active"
    | "external"
    | "merged-clean"
    | "merged-dirty"
    | "primary";
}

const TRAILING_SLASHES = /\/+$/;

function isManagedWorktree(root: string, repository: string): boolean {
  const normalizedRoot = root.replaceAll("\\", "/");
  const normalizedRepo = repository
    .replaceAll("\\", "/")
    .replace(TRAILING_SLASHES, "");
  return normalizedRoot.startsWith(`${normalizedRepo}/.worktrees/`);
}

async function isCommitMergedIntoMain(headSha: string): Promise<boolean> {
  for (const target of ["origin/main", "main"]) {
    const check = await run.exec(
      ["git", "merge-base", "--is-ancestor", headSha, target],
      { throwOnError: false }
    );
    if (check.exitCode === 0) {
      return true;
    }
  }
  return false;
}

export const fetchMergedPrs = step("worktree-merged-prs")
  .describe("List recently merged GitHub pull requests by branch name.")
  .do(async (): Promise<readonly MergedPr[]> => {
    const result = await run.exec(
      [
        "gh",
        "pr",
        "list",
        "--state",
        "merged",
        "--limit",
        "100",
        "--json",
        "headRefName,number,url,mergedAt",
      ],
      { throwOnError: false }
    );
    if (result.exitCode !== 0) {
      feed.log(
        `gh pr list unavailable (${result.stderr.trim() || "non-zero exit"}); checking local worktree dirtiness only.`
      );
      return [];
    }
    return JSON.parse(result.stdout) as MergedPr[];
  });

async function classifyWorktree(
  entry: Awaited<ReturnType<typeof worktree.list>>[number],
  currentRoot: string,
  mergedByBranch: ReadonlyMap<string, MergedPr>,
  prune: boolean
): Promise<WorktreeStatus> {
  const isPrimary =
    entry.root === entry.repository || entry.root === currentRoot;
  const managed = isManagedWorktree(entry.root, entry.repository);
  const dirty = await entry.isDirty();
  const merged =
    entry.branch === null ? undefined : mergedByBranch.get(entry.branch);

  let state: WorktreeStatus["state"] = "active";
  if (isPrimary) {
    state = "primary";
  } else if (!managed) {
    state = "external";
  } else if (merged !== undefined) {
    const ancestorMerged = await isCommitMergedIntoMain(await entry.head());
    if (ancestorMerged) {
      state = dirty ? "merged-dirty" : "merged-clean";
    }
  }

  let pruned = false;
  let pruneError: string | undefined;
  if (prune && state === "merged-clean") {
    const removed = await run.exec(
      ["git", "worktree", "remove", "--", entry.root],
      { throwOnError: false }
    );
    if (removed.exitCode === 0) {
      pruned = true;
    } else {
      pruneError = removed.stderr.trim() || removed.stdout.trim();
    }
  }

  return {
    branch: entry.branch,
    dirty,
    ...(merged === undefined
      ? {}
      : {
          mergedPr: {
            mergedAt: merged.mergedAt,
            number: merged.number,
            url: merged.url,
          },
        }),
    ...(pruneError === undefined ? {} : { pruneError }),
    pruned,
    root: entry.root,
    state,
  };
}

export const worktreeHygiene = workflow("worktree-hygiene")
  .describe(
    "Audit .worktrees/* against merged PRs, git ancestry, and working-tree dirtiness; pass { prune: true } to remove clean merged worktrees."
  )
  .config({ pool: "checks" })
  .input(z.object({ prune: z.boolean().optional() }))
  .do(async (input) => {
    const mergedPrs = await fetchMergedPrs;
    return await step("Classify worktrees", async () => {
      const prune = input.prune === true;
      const entries = await worktree.list();
      const mergedByBranch = new Map(
        mergedPrs.map((pr) => [pr.headRefName, pr])
      );
      const currentRoot = git.root;

      const statuses: WorktreeStatus[] = [];
      for (const entry of entries) {
        statuses.push(
          await classifyWorktree(entry, currentRoot, mergedByBranch, prune)
        );
      }

      const reclaimable = statuses.filter(
        (item) => item.state === "merged-clean"
      );
      const mergedDirty = statuses.filter(
        (item) => item.state === "merged-dirty"
      );
      const prunedCount = statuses.filter((item) => item.pruned).length;

      const summary = {
        mergedDirtyCount: mergedDirty.length,
        prunedCount,
        reclaimableCount: reclaimable.length,
        total: statuses.length,
        worktrees: statuses,
      };

      const lines = [
        `Total worktrees: ${statuses.length} (${reclaimable.length} merged-clean, ${mergedDirty.length} merged-dirty, ${prunedCount} pruned)`,
        ...reclaimable.map(
          (item) =>
            `- [merged-clean${item.pruned ? ", pruned" : ""}] ${item.branch ?? "(detached)"} (${item.root}) — PR #${item.mergedPr?.number}${item.pruneError ? ` (prune failed: ${item.pruneError})` : ""}`
        ),
        ...mergedDirty.map(
          (item) =>
            `- [merged-dirty] ${item.branch ?? "(detached)"} (${item.root}) — PR #${item.mergedPr?.number} has uncommitted changes`
        ),
      ];

      await artifact.write(
        "worktree-hygiene.json",
        JSON.stringify(summary, null, 2)
      );
      await feed.post({
        artifact,
        caption: lines.join("\n"),
        title:
          reclaimable.length === 0 && mergedDirty.length === 0
            ? `Worktrees clean (${statuses.length})`
            : `Worktree hygiene: ${reclaimable.length} reclaimable, ${mergedDirty.length} merged-dirty`,
      });

      return summary;
    });
  });

export const worktreeHygieneSchedule = schedule(
  worktreeHygiene.with({ prune: false })
).at({ hour: 9 });
