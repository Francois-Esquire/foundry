import {
  agent,
  artifact,
  durable,
  feed,
  git,
  prompt,
  run,
  step,
  workflow,
} from "@foundry.sh/marbles";

const MAX_LOG_CHARS = 10_000;

export const releaseAuditor = agent({
  name: "release-auditor",
  prompt: prompt`Audit Foundry release readiness against @AGENTS.md and @package.json. Flag only concrete release blockers: breaking API changes, missing package exports or files, build/packaging regressions, or failed gates. Keep the report concise in Markdown. Do not edit files.`,
});

export const releaseReadiness = workflow("release-readiness")
  .describe(
    "Pre-release verification combining release:check, test:package, plugins:check, docs:check, and git diff summary in parallel, followed by a durable agent review."
  )
  .config({ pool: "checks", profile: "read-only" })
  .parallel({
    diff: step("Summarize release changes", async () => {
      const head = await git.head();
      const lastTagResult = await run.exec(
        ["git", "describe", "--tags", "--abbrev=0"],
        { throwOnError: false }
      );
      const lastTag =
        lastTagResult.exitCode === 0 ? lastTagResult.stdout.trim() : null;
      const range = lastTag ? `${lastTag}..HEAD` : "HEAD~20..HEAD";
      const logResult = await run.exec(
        ["git", "log", range, "--oneline", "--stat"],
        { throwOnError: false }
      );
      const changeSummary =
        logResult.exitCode === 0
          ? logResult.stdout.slice(0, MAX_LOG_CHARS)
          : "(unable to read git log)";
      return { changeSummary, head, lastTag };
    }),
    docs: step("release-check-docs").exec("bun run docs:check", {
      throwOnError: false,
    }),
    packageTests: step("release-test-package").exec("bun run test:package", {
      throwOnError: false,
    }),
    plugins: step("release-check-plugins").exec("bun run plugins:check", {
      throwOnError: false,
    }),
    release: step("release-check").exec("bun run release:check", {
      throwOnError: false,
    }),
  })
  .next(
    step("Audit release readiness", async ({ diff, ...gates }) => {
      const { changeSummary, head, lastTag } = diff;
      const checks = Object.fromEntries(
        Object.entries(gates).map(([name, result]) => [
          name,
          result.exitCode === 0,
        ])
      );
      const allPassed = Object.values(checks).every(Boolean);

      const gateSummary = Object.entries(checks)
        .map(([name, passed]) => `- ${name}: ${passed ? "PASS" : "FAIL"}`)
        .join("\n");

      const reportText = await durable("release-readiness-audit", async () => {
        const reply = await releaseAuditor.generate(
          prompt`Audit release readiness at HEAD ${head} (since ${lastTag ?? "last 20 commits"}) against @AGENTS.md and @package.json.\n\nGate results:\n${gateSummary}\n\nChanges:\n${changeSummary}`,
          { signal: AbortSignal.timeout(180_000) }
        );
        if (reply.status !== "complete" || reply.text.trim() === "") {
          throw new Error(
            `Release auditor returned ${reply.status} without a report.`
          );
        }
        return reply.text;
      }, [head, lastTag, checks]);

      await artifact.write("release-readiness.md", reportText);
      await feed.post({
        artifact,
        caption: `HEAD ${head.slice(0, 8)} (since ${lastTag ?? "n/a"}) — ${Object.entries(
          checks
        )
          .map(([name, passed]) => `${name}: ${passed ? "pass" : "FAIL"}`)
          .join(", ")}`,
        title: allPassed
          ? "Release readiness gates passed"
          : "Release readiness found blockers",
      });

      if (!allPassed) {
        throw new Error(
          `Release readiness failed: ${Object.entries(checks)
            .filter(([, passed]) => !passed)
            .map(([name]) => name)
            .join(", ")}`
        );
      }

      return {
        checks,
        head,
        lastTag,
        ok: allPassed,
      };
    })
  );
