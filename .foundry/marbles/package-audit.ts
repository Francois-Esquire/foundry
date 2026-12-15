import {
  artifact,
  durable,
  feed,
  git,
  models,
  prompt,
  run,
  step,
  tasks,
  workflow,
} from "@foundry.sh/marbles";
import { z } from "zod";
import {
  adversarialReviewerOpus,
  adversarialReviewerSol,
  auditor,
} from "./agents";

const REVIEWERS = ["auditor", "opus", "sol"] as const;
type ReviewerId = (typeof REVIEWERS)[number];

const REVIEWER_CONFIG: Record<
  ReviewerId,
  {
    readonly agent: typeof auditor;
    readonly provider: string;
  }
> = {
  auditor: { agent: auditor, provider: "claude-code" },
  opus: { agent: adversarialReviewerOpus, provider: "claude-code" },
  sol: { agent: adversarialReviewerSol, provider: "codex" },
};

const findingSchema = z.object({
  category: z.enum(["architecture", "bug", "lifecycle", "security"]),
  fix: z.string(),
  location: z.string(),
  severity: z.enum(["critical", "high", "medium", "low"]),
  summary: z.string(),
  title: z.string(),
});

const auditSchema = z.object({
  findings: z.array(findingSchema),
  markdown: z.string(),
});

type Finding = z.infer<typeof findingSchema>;

export interface AuditPassResult {
  readonly createTasks: boolean;
  readonly findings: readonly Finding[];
  readonly markdown: string | null;
  readonly reviewer: ReviewerId;
  readonly scope: string;
  readonly skipped: boolean;
}

export const packageScopeFingerprint = step("package-scope-fingerprint")
  .describe("Resolve the git subtree hash for a target audit scope.")
  .input(
    z.object({
      createTasks: z.boolean().optional(),
      scope: z.string().min(1),
    })
  )
  .do(async ({ createTasks = false, scope }) => {
    const treeResult = await run.exec(["git", "rev-parse", `HEAD:${scope}`], {
      throwOnError: false,
    });
    const fingerprint =
      treeResult.exitCode === 0 && treeResult.stdout.trim() !== ""
        ? treeResult.stdout.trim()
        : await git.head();
    return { createTasks, fingerprint, scope };
  });

export const packageAuditPass = step("package-audit-pass")
  .describe(
    "Run one adversarial audit pass (auditor, opus, or sol) on a repository scope, cached by subtree hash."
  )
  .config({ pool: "agents", profile: { maxSteps: 24, preset: "read-only" } })
  .input(
    z.object({
      createTasks: z.boolean().optional(),
      fingerprint: z.string().min(1),
      reviewer: z.enum(REVIEWERS),
      scope: z.string().min(1),
    })
  )
  .do(
    async ({
      createTasks = false,
      fingerprint,
      reviewer,
      scope,
    }): Promise<AuditPassResult> => {
      const target = REVIEWER_CONFIG[reviewer];
      if (!models.available({ provider: target.provider })) {
        feed.log(
          `Package audit: skipping ${reviewer} (${target.provider} unavailable)`
        );
        return {
          createTasks,
          findings: [],
          markdown: null,
          reviewer,
          scope,
          skipped: true,
        };
      }

      const cached =
        await durable(`package-audit-pass:${reviewer}`, async () => {
          const reply = await target.agent.generate(
            prompt`Run the attached audit and thermo-nuclear-review skills on repository scope \`${scope}\` against @AGENTS.md, @docs/CONTEXT-MAP.md, and docs/adr/0001-0003. Focus on tier/runtime boundary violations, authorization/sandbox seams, resource leaks, and real correctness bugs. Cite exact file paths and line numbers; ignore style nitpicks.`,
            { output: auditSchema, signal: AbortSignal.timeout(240_000) }
          );
          if (reply.status !== "complete") {
            throw new Error(
              `Package audit (${reviewer}) returned status=${reply.status}.`
            );
          }
          return {
            findings: reply.output.findings,
            markdown: reply.output.markdown,
          };
        }, [reviewer, scope, fingerprint]);
      return {
        createTasks,
        findings: cached.findings,
        markdown: cached.markdown,
        reviewer,
        scope,
        skipped: false,
      };
    }
  );

export const packageAudit = workflow("package-audit")
  .describe(
    "Run parallel dual-provider architecture/security audit passes (auditor + sol) on a package or app path, optionally filing high/critical findings as tasks."
  )
  .config({ pool: "agents", profile: { maxSteps: 24, preset: "read-only" } })
  .next(packageScopeFingerprint)
  .parallel({
    auditor: packageAuditPass.with((ctx) => ({
      ...ctx,
      reviewer: "auditor" as const,
    })),
    sol: packageAuditPass.with((ctx) => ({
      ...ctx,
      reviewer: "sol" as const,
    })),
  })
  .do(async (passes) => {
    const { createTasks, scope } = passes.auditor;
    const active = [passes.auditor, passes.sol].filter((pass) => !pass.skipped);
    const findings = active.flatMap((pass) => pass.findings);
    const highOrCritical = findings.filter(
      (item) => item.severity === "critical" || item.severity === "high"
    );

    const markdown =
      active.length === 0
        ? `# Package audit: ${scope}\n\nNo configured audit providers were available.\n`
        : active
            .map(
              (pass) =>
                `## Reviewer: ${pass.reviewer}\n\n${pass.markdown ?? "(no notes)"}`
            )
            .join("\n\n---\n\n");

    const version = await artifact.write("package-audit.md", markdown);
    await feed.post({
      artifact: version,
      caption: `${findings.length} finding(s) in ${scope} across ${active.map((p) => p.reviewer).join(", ") || "none"} (${highOrCritical.length} high/critical)`,
      title: `Package audit: ${scope}`,
    });

    let tasksCreated = 0;
    if (createTasks) {
      for (const item of highOrCritical) {
        await tasks.create({
          description: `[${item.severity}/${item.category}] ${item.location}\n\n${item.summary}\n\nSuggested fix: ${item.fix}`,
          tags: ["audit", item.category, item.severity],
          title: `${scope}: ${item.title}`,
        });
        tasksCreated += 1;
      }
    }

    return {
      findingCount: findings.length,
      highOrCriticalCount: highOrCritical.length,
      reviewers: active.map((pass) => pass.reviewer),
      scope,
      tasksCreated,
    };
  });
