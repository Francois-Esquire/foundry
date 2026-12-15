import {
  artifact,
  durable,
  feed,
  git,
  prompt,
  run,
  step,
  workflow,
  workspace,
} from "@foundry.sh/marbles";
import { bugDebugger } from "./agents";

const MAX_FAILURE_CHARS = 4000;

const checkLint = step("health-lint")
  .describe("Run repository-wide Ultracite/Biome lint and formatting checks.")
  .exec("bun run check", { throwOnError: false });

const checkDeps = step("health-deps")
  .describe(
    "Verify workspace manifests and shared dependency ranges with Sherif."
  )
  .exec("bun run lint:deps", { throwOnError: false });

const checkBoundaries = step("health-boundaries")
  .describe("Run package tier, export layout, and Web-standard boundary tests.")
  .exec("bun run test:boundaries", { throwOnError: false });

const checkPlugins = step("health-plugins")
  .describe("Verify synced Claude/Codex plugin manifests.")
  .exec("bun run plugins:check", { throwOnError: false });

export const repoHealth = workflow("repo-health")
  .describe(
    "Deterministic repo health check (Ultracite, Sherif, boundaries, plugins) that asks before dispatching debugger on failures."
  )
  .config({ pool: "checks", profile: "read-only" })
  .parallel({
    boundaries: checkBoundaries,
    deps: checkDeps,
    lint: checkLint,
    plugins: checkPlugins,
  })
  .do(async (results) => {
    const head = await git.head();
    const [dirty, fileCount] = await Promise.all([
      git.isDirty(),
      durable(
        "workspace-file-count",
        async () => (await workspace.files()).length,
        [head]
      ),
    ]);

    const checks = {
      boundaries: results.boundaries.exitCode === 0,
      deps: results.deps.exitCode === 0,
      lint: results.lint.exitCode === 0,
      plugins: results.plugins.exitCode === 0,
    };
    const failing = Object.entries(checks)
      .filter(([, passed]) => !passed)
      .map(([name]) => name);
    const ok = failing.length === 0;

    let diagnosis: string | null = null;
    if (!ok) {
      const approval = await run.ask.approval({
        body: `Failed checks at HEAD ${head.slice(0, 8)}: ${failing.join(", ")}. Approve to dispatch the debugger agent to diagnose root causes.`,
        title: `Dispatch debugger for ${failing.length} failed repo-health check(s)?`,
      });
      if (approval.approved) {
        const failureLogs = failing
          .map((name) => {
            const output =
              results[name as keyof typeof results].stderr ||
              results[name as keyof typeof results].stdout;
            return `### ${name}\n\`\`\`\n${output.slice(0, MAX_FAILURE_CHARS)}\n\`\`\``;
          })
          .join("\n\n");

        const reply = await bugDebugger.generate(
          prompt`Diagnose why these deterministic checks failed against @AGENTS.md (do not edit files; report root causes and minimal fixes):\n\n${failureLogs}`,
          { signal: AbortSignal.timeout(180_000) }
        );
        diagnosis = reply.text;
      }
    }

    const summary = {
      checks,
      diagnosis,
      dirty,
      failing,
      fileCount,
      head,
      ok,
    };

    const version = await artifact.write(
      "repo-health.json",
      JSON.stringify(summary, null, 2)
    );
    await feed.post({
      artifact: version,
      caption: `HEAD ${head.slice(0, 8)} (${dirty ? "dirty" : "clean"}, ${fileCount} files) — ${Object.entries(
        checks
      )
        .map(([name, passed]) => `${name}: ${passed ? "pass" : "FAIL"}`)
        .join(", ")}`,
      title: ok
        ? "Repo health passed"
        : `Repo health failed (${failing.join(", ")})`,
    });

    if (!ok) {
      throw new Error(`Repo health failed: ${failing.join(", ")}`);
    }

    return summary;
  });
