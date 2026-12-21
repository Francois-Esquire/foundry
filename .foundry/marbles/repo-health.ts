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

export const repoHealth = workflow("repo-health")
  .describe(
    "Deterministic repo health check (Ultracite, Sherif, boundaries, plugins) that asks before dispatching debugger on failures."
  )
  .config({ pool: "checks", profile: "read-only" })
  .parallel({
    boundaries: step("health-boundaries").exec("bun run test:boundaries", {
      throwOnError: false,
    }),
    deps: step("health-deps").exec("bun run lint:deps", {
      throwOnError: false,
    }),
    lint: step("health-lint").exec("bun run check", { throwOnError: false }),
    plugins: step("health-plugins").exec("bun run plugins:check", {
      throwOnError: false,
    }),
  })
  .next(
    step("Summarize repo health", async (results) => {
      const head = await git.head();
      const [dirty, fileCount] = await Promise.all([
        git.isDirty(),
        durable(
          "workspace-file-count",
          async () => (await workspace.files()).length,
          [head]
        ),
      ]);

      const gates = Object.entries(results);
      const checks = Object.fromEntries(
        gates.map(([name, result]) => [name, result.exitCode === 0])
      );
      const failing = gates
        .filter(([, result]) => result.exitCode !== 0)
        .map(([name]) => name);
      const ok = failing.length === 0;

      let diagnosis: string | null = null;
      if (!ok) {
        const approval = await run.ask.approval({
          body: `Failed checks at HEAD ${head.slice(0, 8)}: ${failing.join(", ")}. Approve to dispatch the debugger agent to diagnose root causes.`,
          title: `Dispatch debugger for ${failing.length} failed repo-health check(s)?`,
        });
        if (approval.approved) {
          const failureLogs = gates
            .filter(([, result]) => result.exitCode !== 0)
            .map(
              ([name, result]) =>
                `### ${name}\n\`\`\`\n${(result.stderr || result.stdout).slice(0, MAX_FAILURE_CHARS)}\n\`\`\``
            )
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

      await artifact.write(
        "repo-health.json",
        JSON.stringify(summary, null, 2)
      );
      await feed.post({
        artifact,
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
    })
  );
