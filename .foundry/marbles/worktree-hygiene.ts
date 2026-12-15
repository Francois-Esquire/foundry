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
  readonly root: string;
  readonly state: "active" | "merged-clean" | "merged-dirty" | "primary";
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

export const worktreeHygiene = workflow("worktree-hygiene")
  .describe(
    "Audit git worktrees against merged PRs and working-tree dirtiness; pass { prune: true } to remove clean merged worktrees."
  )
  .config({ pool: "checks" })
  .input(z.object({ prune: z.boolean().optional() }))
  .next(fetchMergedPrs)
  .do(async (mergedPrs, { prune = false }) => {
    const entries = await worktree.list();
    const mergedByBranch = new Map(mergedPrs.map((pr) => [pr.headRefName, pr]));
    const currentRoot = git.root;

    const statuses: WorktreeStatus[] = [];
    for (const entry of entries) {
      const isPrimary =
        entry.root === entry.repository || entry.root === currentRoot;
      const dirty = await entry.isDirty();
      const merged =
        entry.branch === null ? undefined : mergedByBranch.get(entry.branch);

      let state: WorktreeStatus["state"] = "active";
      if (isPrimary) {
        state = "primary";
      } else if (merged !== undefined) {
        state = dirty ? "merged-dirty" : "merged-clean";
      }

      let pruned = false;
      if (prune && state === "merged-clean") {
        await entry.remove();
        pruned = true;
      }

      statuses.push({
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
        pruned,
        root: entry.root,
        state,
      });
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
          `- [merged-clean${item.pruned ? ", pruned" : ""}] ${item.branch ?? "(detached)"} (${item.root}) — PR #${item.mergedPr?.number}`
      ),
      ...mergedDirty.map(
        (item) =>
          `- [merged-dirty] ${item.branch ?? "(detached)"} (${item.root}) — PR #${item.mergedPr?.number} has uncommitted changes`
      ),
    ];

    const version = await artifact.write(
      "worktree-hygiene.json",
      JSON.stringify(summary, null, 2)
    );
    await feed.post({
      artifact: version,
      caption: lines.join("\n"),
      title:
        reclaimable.length === 0 && mergedDirty.length === 0
          ? `Worktrees clean (${statuses.length})`
          : `Worktree hygiene: ${reclaimable.length} reclaimable, ${mergedDirty.length} merged-dirty`,
    });

    return summary;
  });

export const worktreeHygieneSchedule = schedule(
  worktreeHygiene({}, { prune: false })
).at({ hour: 9 });
