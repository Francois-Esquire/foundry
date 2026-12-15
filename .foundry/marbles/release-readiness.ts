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

const checkRelease = step("release-check")
  .describe("Verify release manifest, versions, and publishable package graph.")
  .exec("bun run release:check", { throwOnError: false });

const checkPackageTests = step("release-test-package")
  .describe("Run package-level smoke tests against built artifacts.")
  .exec("bun run test:package", { throwOnError: false });

const checkPlugins = step("release-check-plugins")
  .describe("Verify synced Claude/Codex plugin manifests.")
  .exec("bun run plugins:check", { throwOnError: false });

const checkDocs = step("release-check-docs")
  .describe("Verify documentation links and build health.")
  .exec("bun run docs:check", { throwOnError: false });

export const releaseDiffSummary = step("release-diff-summary")
  .describe("Collect git commit and file summary since the last release tag.")
  .do(async () => {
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
  });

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
    diff: releaseDiffSummary,
    docs: checkDocs,
    packageTests: checkPackageTests,
    plugins: checkPlugins,
    release: checkRelease,
  })
  .do(async (results) => {
    const { changeSummary, head, lastTag } = results.diff;
    const checks = {
      docs: results.docs.exitCode === 0,
      packageTests: results.packageTests.exitCode === 0,
      plugins: results.plugins.exitCode === 0,
      release: results.release.exitCode === 0,
    };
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

    const version = await artifact.write("release-readiness.md", reportText);
    await feed.post({
      artifact: version,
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
  });
