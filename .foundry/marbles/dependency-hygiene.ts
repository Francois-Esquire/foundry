import {
  agent,
  artifact,
  durable,
  feed,
  prompt,
  schedule,
  step,
  workflow,
} from "@foundry.sh/marbles";

const MAX_OUTDATED_CHARS = 12_000;

export const dependencyResearcher = agent({
  name: "dependency-researcher",
  prompt: prompt`Inspect @package.json and @AGENTS.md alongside the outdated dependency report. Group pending upgrades into Major (breaking/migration needed), Notable Minor, and Safe Patch buckets. Highlight concrete risks or API changes for key Foundry dependencies (Bun, Effect, AI SDK, Zod, Vitest, Biome, TypeScript, OpenTUI). Output clean Markdown suitable for a living dependency-hygiene report. Do not edit files.`,
});

export const dependencyHygiene = workflow("dependency-hygiene")
  .describe(
    "Scan workspace dependencies with bun outdated, research major/minor risks, and refresh the living dependency-hygiene artifact."
  )
  .config({ pool: "agents", profile: "read-only" })
  .next(
    step("dependency-outdated").exec("bun outdated --recursive", {
      throwOnError: false,
    })
  )
  .next(
    step("Write dependency report", async (results) => {
      if (results.exitCode !== 0 && results.stdout.trim() === "") {
        throw new Error(
          `bun outdated failed (exit ${results.exitCode}): ${results.stderr.trim() || "no output"}`
        );
      }
      const raw = results.stdout.trim();
      if (raw === "") {
        const cleanReport = `# Dependency Hygiene\n\nChecked at ${new Date().toISOString()}: all workspace dependencies are up to date.\n`;
        const version = await artifact.write(
          "dependency-hygiene.md",
          cleanReport
        );
        await feed.post({
          artifact,
          caption: "All workspace dependencies are up to date.",
          title: "Dependency hygiene: up to date",
        });
        return { artifactVersion: version.id, outdated: false };
      }

      const bounded = raw.slice(0, MAX_OUTDATED_CHARS);
      const reportText = await durable("dependency-research", async () => {
        const reply = await dependencyResearcher.generate(
          prompt`Update the living Dependency Hygiene report using @package.json, @AGENTS.md, and this \`bun outdated --recursive\` output:\n\n\`\`\`\n${bounded}\n\`\`\``,
          { signal: AbortSignal.timeout(180_000) }
        );
        if (reply.status !== "complete" || reply.text.trim() === "") {
          throw new Error(
            `Dependency researcher returned ${reply.status} without a report.`
          );
        }
        return reply.text;
      }, [bounded]);

      const version = await artifact.write("dependency-hygiene.md", reportText);
      await feed.post({
        artifact,
        caption:
          "Refreshed pending major/minor dependency backlog and upgrade risks.",
        title: "Dependency hygiene updated",
      });

      return {
        artifactVersion: version.id,
        outdated: true,
      };
    })
  );

export const dependencyHygieneSchedule = schedule(dependencyHygiene).at({
  hour: 10,
  weekday: "mon",
});
