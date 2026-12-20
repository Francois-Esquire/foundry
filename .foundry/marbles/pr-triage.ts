import {
  agent,
  artifact,
  durable,
  feed,
  prompt,
  run,
  step,
  tasks,
  workflow,
  worktree,
} from "@foundry.sh/marbles";
import { z } from "zod";
import { implementer } from "./agents";

const blockerSchema = z.object({
  action: z.string(),
  pr: z.number().int(),
  severity: z.enum(["blocker", "bug", "conflict", "followup"]),
  title: z.string(),
});

const stackSchema = z.object({
  blockers: z.array(blockerSchema),
  markdown: z.string(),
  mergeOrder: z.array(z.number().int()),
});

const feedbackItemSchema = z.object({
  action: z.string(),
  bucket: z.enum(["must-fix", "nitpick", "out-of-scope"]),
  location: z.string().optional(),
  summary: z.string(),
  title: z.string(),
});

const feedbackSchema = z.object({
  items: z.array(feedbackItemSchema),
  markdown: z.string(),
});

interface OpenPr {
  readonly baseRefName: string;
  readonly files?: readonly { readonly path: string }[];
  readonly headRefName: string;
  readonly isDraft: boolean;
  readonly mergeable: string;
  readonly number: number;
  readonly reviewDecision: string;
  readonly statusCheckRollup?: readonly {
    readonly conclusion?: string | null;
    readonly name?: string;
    readonly status?: string;
  }[];
  readonly title: string;
  readonly updatedAt: string;
  readonly url: string;
}

interface PrDetail {
  readonly baseRefName: string;
  readonly comments?: readonly {
    readonly author?: { readonly login?: string };
    readonly body?: string;
    readonly createdAt?: string;
  }[];
  readonly headRefName: string;
  readonly headRefOid: string;
  readonly mergeable: string;
  readonly number: number;
  readonly reviewDecision: string;
  readonly reviews?: readonly {
    readonly author?: { readonly login?: string };
    readonly body?: string;
    readonly state?: string;
  }[];
  readonly statusCheckRollup?: readonly {
    readonly conclusion?: string | null;
    readonly detailsUrl?: string;
    readonly name?: string;
    readonly status?: string;
  }[];
  readonly title: string;
  readonly url: string;
}

interface InlineReviewComment {
  readonly body?: string;
  readonly line?: number | null;
  readonly path?: string;
  readonly user?: { readonly login?: string };
}

export const prTriager = agent({
  name: "pr-triager",
  prompt: prompt`Triage Foundry pull requests using @AGENTS.md and @docs/CONTEXT-MAP.md. For stacks, recommend a safe merge order minimizing rebases and conflicts. For single-PR feedback, separate real bugs and CI failures (must-fix) from out-of-scope follow-ups and minor nitpicks. Do not edit files.`,
});

export const fetchOpenPrs = step("pr-stack-fetch")
  .input(z.object({ limit: z.number().int().min(1).max(50).optional() }))
  .do(async ({ limit = 25 }) => {
    const listed = await run.exec([
      "gh",
      "pr",
      "list",
      "--state",
      "open",
      "--limit",
      String(limit),
      "--json",
      "number,title,headRefName,baseRefName,mergeable,reviewDecision,statusCheckRollup,url,isDraft,updatedAt,files",
    ]);

    const prs = JSON.parse(listed.stdout) as OpenPr[];
    return prs.map((pr) => {
      const checks = pr.statusCheckRollup ?? [];
      const failingChecks = checks
        .filter(
          (check) =>
            check.conclusion === "FAILURE" ||
            check.conclusion === "TIMED_OUT" ||
            check.conclusion === "CANCELLED"
        )
        .map((check) => check.name ?? "unnamed");
      return {
        base: pr.baseRefName,
        draft: pr.isDraft,
        failingChecks,
        files: (pr.files ?? []).map((file) => file.path).slice(0, 40),
        head: pr.headRefName,
        mergeable: pr.mergeable,
        number: pr.number,
        reviewDecision: pr.reviewDecision,
        title: pr.title,
        updatedAt: pr.updatedAt,
        url: pr.url,
      };
    });
  });

export const prStack = workflow("pr-stack")
  .describe(
    "Fetch open GitHub PRs, recommend merge order across stacks/overlapping files (cached via durable), and optionally file tasks for blockers."
  )
  .config({ pool: "agents", profile: "read-only" })
  .input(
    z.object({
      createTasks: z.boolean().optional(),
      limit: z.number().int().min(1).max(50).optional(),
    })
  )
  .do(async (input) => {
    const compact = await run.invoke(fetchOpenPrs, { limit: input.limit });
    return await step("Recommend merge order", async () => {
      const createTasks = input.createTasks === true;
      if (compact.length === 0) {
        feed.log("No open pull requests found.");
        return {
          blockerCount: 0,
          mergeOrder: [] as number[],
          openCount: 0,
          tasksCreated: 0,
        };
      }

      const { blockers, markdown, mergeOrder } =
        await durable("pr-stack-analysis", async () => {
          const reply = await prTriager.generate(
            prompt`Triage these ${compact.length} open pull requests against @docs/CONTEXT-MAP.md:\n${JSON.stringify(compact, null, 2)}`,
            { output: stackSchema, signal: AbortSignal.timeout(180_000) }
          );
          return reply.output;
        }, [compact]);

      await artifact.write("pr-stack.md", markdown);
      await feed.post({
        artifact,
        caption: `Merge order: ${mergeOrder.map((n) => `#${n}`).join(" → ") || "n/a"} (${blockers.length} blocker${blockers.length === 1 ? "" : "s"})`,
        title: `PR stack (${compact.length} open)`,
      });

      let tasksCreated = 0;
      if (createTasks) {
        for (const item of blockers) {
          await tasks.create({
            description: item.action,
            tags: ["pr", item.severity],
            title: `PR #${item.pr}: ${item.title}`,
          });
          tasksCreated += 1;
        }
      }

      return {
        blockerCount: blockers.length,
        mergeOrder,
        openCount: compact.length,
        tasksCreated,
      };
    });
  });

async function dispatchPrImplementer(
  prNumber: number,
  head: string,
  headSha: string,
  mustFix: readonly z.infer<typeof feedbackItemSchema>[]
): Promise<{
  readonly patchArtifactVersion: string | null;
  readonly worktreePath: string;
}> {
  await run.exec(["git", "fetch", "origin", `pull/${prNumber}/head`]);
  const resolved = await run.exec(["git", "rev-parse", "FETCH_HEAD"]);
  const fetchedSha = resolved.stdout.trim();
  if (fetchedSha !== headSha) {
    throw new Error(
      `PR #${prNumber} head changed since triage (expected ${headSha.slice(0, 8)}, fetched ${fetchedSha.slice(0, 8)}). Re-run pr-feedback before applying fixes.`
    );
  }

  const retainedWorktree = await worktree.create({ base: headSha });
  const session = await implementer.session({
    cwd: retainedWorktree.root,
    profile: "edit",
  });
  await session.generate(
    prompt`Address these approved must-fix items on PR #${prNumber} (${head} @ ${headSha.slice(0, 8)}) inside ${retainedWorktree.root} following @AGENTS.md:\n${JSON.stringify(mustFix, null, 2)}`,
    { signal: AbortSignal.timeout(300_000) }
  );

  const diff = await retainedWorktree.exec(["git", "diff", "HEAD"], {
    throwOnError: false,
  });
  const patchText = diff.exitCode === 0 ? diff.stdout.trim() : "";
  let patchArtifactVersion: string | null = null;
  if (patchText !== "") {
    const patchVersion = await artifact.write(
      `pr-${prNumber}-fixes.patch`,
      `${patchText}\n`
    );
    patchArtifactVersion = patchVersion.id;
    await feed.post({
      artifact,
      caption: `Saved patch from retained worktree ${retainedWorktree.root} (base ${headSha.slice(0, 8)}).`,
      title: `PR #${prNumber} implementer edits ready for review`,
    });
  }

  return { patchArtifactVersion, worktreePath: retainedWorktree.root };
}

export const fetchPrFeedback = step("pr-feedback-fetch")
  .input(z.object({ pr: z.number().int().min(1) }))
  .do(async ({ pr }) => {
    const [detailRes, inlineRes] = await Promise.all([
      run.exec([
        "gh",
        "pr",
        "view",
        String(pr),
        "--json",
        "number,title,url,headRefName,headRefOid,baseRefName,mergeable,reviewDecision,reviews,comments,statusCheckRollup",
      ]),
      run.exec([
        "gh",
        "api",
        "--paginate",
        "--slurp",
        `repos/{owner}/{repo}/pulls/${pr}/comments?per_page=100`,
      ]),
    ]);

    const detail = JSON.parse(detailRes.stdout) as PrDetail;
    const inlinePages =
      inlineRes.stdout.trim() === ""
        ? []
        : (JSON.parse(inlineRes.stdout) as InlineReviewComment[][]);
    const inlineComments = inlinePages.flat();

    const failingChecks = (detail.statusCheckRollup ?? [])
      .filter(
        (check) =>
          check.conclusion === "FAILURE" ||
          check.conclusion === "TIMED_OUT" ||
          check.conclusion === "CANCELLED"
      )
      .map((check) => ({
        conclusion: check.conclusion ?? "FAILURE",
        name: check.name ?? "unnamed",
        url: check.detailsUrl ?? "",
      }));

    return {
      base: detail.baseRefName,
      comments: (detail.comments ?? []).map((comment) => ({
        author: comment.author?.login ?? "unknown",
        body: (comment.body ?? "").slice(0, 1200),
      })),
      failingChecks,
      head: detail.headRefName,
      headSha: detail.headRefOid,
      inlineComments: inlineComments.map((comment) => ({
        author: comment.user?.login ?? "unknown",
        body: (comment.body ?? "").slice(0, 1200),
        line: comment.line ?? null,
        path: comment.path ?? "",
      })),
      mergeable: detail.mergeable,
      number: detail.number,
      reviewDecision: detail.reviewDecision,
      reviews: (detail.reviews ?? [])
        .filter((review) => (review.body ?? "").trim() !== "")
        .map((review) => ({
          author: review.author?.login ?? "unknown",
          body: (review.body ?? "").slice(0, 1200),
          state: review.state ?? "",
        })),
      title: detail.title,
      url: detail.url,
    };
  });

export const prFeedback = workflow("pr-feedback")
  .describe(
    "Triage review comments and failing CI checks on a single PR into must-fix vs nitpicks/out-of-scope, optionally filing tasks or asking before dispatching implementer."
  )
  .config({ pool: "agents", profile: "read-only" })
  .input(
    z.object({
      createTasks: z.boolean().optional(),
      pr: z.number().int().min(1),
    })
  )
  .do(async (input) => {
    const snapshot = await run.invoke(fetchPrFeedback, { pr: input.pr });
    return await step("Triage PR feedback", async () => {
      const createTasks = input.createTasks === true;
      const { items, markdown } =
        await durable(`pr-feedback-analysis:${snapshot.number}`, async () => {
          const reply = await prTriager.generate(
            prompt`Triage review feedback and failing CI checks for PR #${snapshot.number} against @AGENTS.md:\n${JSON.stringify(snapshot, null, 2)}`,
            { output: feedbackSchema, signal: AbortSignal.timeout(180_000) }
          );
          return reply.output;
        }, [snapshot]);

      const mustFix = items.filter((item) => item.bucket === "must-fix");
      await artifact.write(`pr-${snapshot.number}-feedback.md`, markdown);
      await feed.post({
        artifact,
        caption: `${mustFix.length} must-fix, ${items.length - mustFix.length} nitpick/out-of-scope on PR #${snapshot.number} (${snapshot.failingChecks.length} failing CI check(s))`,
        title: `PR #${snapshot.number} feedback triage`,
      });

      let tasksCreated = 0;
      if (createTasks) {
        for (const item of mustFix) {
          await tasks.create({
            description: `${item.location ? `Location: ${item.location}\n\n` : ""}${item.summary}\n\nAction: ${item.action}`,
            tags: ["pr", `pr:${snapshot.number}`, "must-fix"],
            title: `PR #${snapshot.number}: ${item.title}`,
          });
          tasksCreated += 1;
        }
      }

      let implementerDispatched = false;
      let patchArtifactVersion: string | null = null;
      let worktreePath: string | null = null;
      if (mustFix.length > 0) {
        const approvalBody = [
          `PR #${snapshot.number} (${snapshot.head} @ ${snapshot.headSha.slice(0, 8)}) has ${mustFix.length} must-fix item(s):`,
          ...mustFix.map(
            (item, index) =>
              `${index + 1}. ${item.title}${item.location ? ` (${item.location})` : ""}\n   Summary: ${item.summary}\n   Action: ${item.action}`
          ),
          "",
          "Approve to create a retained worktree at this verified PR commit and dispatch implementer with these exact items.",
        ].join("\n");

        const approval = await run.ask.approval({
          body: approvalBody,
          title: `Dispatch implementer for PR #${snapshot.number} (${mustFix.length} must-fix)?`,
        });
        if (approval.approved) {
          ({ patchArtifactVersion, worktreePath } = await dispatchPrImplementer(
            snapshot.number,
            snapshot.head,
            snapshot.headSha,
            mustFix
          ));
          implementerDispatched = true;
        }
      }

      return {
        implementerDispatched,
        mustFixCount: mustFix.length,
        patchArtifactVersion,
        pr: snapshot.number,
        tasksCreated,
        totalItems: items.length,
        worktreePath,
      };
    });
  });
