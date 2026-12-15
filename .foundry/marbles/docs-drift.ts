import {
  agent,
  artifact,
  feed,
  prompt,
  run,
  step,
  tasks,
} from "@foundry.sh/marbles";
import { z } from "zod";

const MAX_DIFF_CHARS = 12_000;

const findingSchema = z.object({
  claim: z.string(),
  doc: z.string(),
  fix: z.string(),
});

const driftSchema = z.object({
  stale: z.array(findingSchema),
});

export const docsAuditor = agent({
  name: "docs-auditor",
  prompt: prompt`Compare changed source files and diffs against @AGENTS.md, @docs/CONTEXT-MAP.md, @apps/marbles/README.md, apps/documentation/marbles/, and apps/website/ Marbles examples. List only documented claims or code examples made inaccurate by the code change, with the doc path and a one-line fix. Do not edit files.`,
});

export const docsDrift = step("docs-drift")
  .describe("Audit documentation drift for a list of changed repository paths.")
  .config({ pool: "agents", profile: "read-only" })
  .input(z.object({ paths: z.array(z.string()).min(1) }))
  .do(async ({ paths }) => {
    let diffResult = await run.exec(["git", "diff", "HEAD", "--", ...paths], {
      throwOnError: false,
    });
    let diffLabel = "Working-tree diff";
    if (diffResult.exitCode !== 0 || diffResult.stdout.trim() === "") {
      diffResult = await run.exec(
        ["git", "diff", "origin/main...HEAD", "--", ...paths],
        { throwOnError: false }
      );
      diffLabel = "Branch diff vs origin/main";
    }
    const diffText =
      diffResult.exitCode === 0 && diffResult.stdout.trim() !== ""
        ? diffResult.stdout.slice(0, MAX_DIFF_CHARS)
        : "";
    const diffSection =
      diffText === ""
        ? ""
        : `\n\n${diffLabel} (truncated to ${MAX_DIFF_CHARS} chars):\n\`\`\`diff\n${diffText}\n\`\`\``;

    const reply = await docsAuditor.generate(
      prompt`Check @AGENTS.md, @docs/CONTEXT-MAP.md, @apps/marbles/README.md, and Marbles docs/website examples for drift from these changed paths:\n${paths.map((p) => `- ${p}`).join("\n")}${diffSection}`,
      { output: driftSchema, signal: AbortSignal.timeout(180_000) }
    );
    const { stale } = reply.output;
    if (stale.length > 0) {
      const body = stale
        .map((item) => `- ${item.doc}: "${item.claim}". Fix: ${item.fix}`)
        .join("\n");
      const version = await artifact.write(
        "drift.json",
        JSON.stringify(stale, null, 2)
      );
      await feed.post({
        artifact: version,
        caption: body,
        title: `${stale.length} doc statements drifted from code`,
      });
      await tasks.create({
        description: body,
        tags: ["docs", "drift"],
        title: `Update ${stale.length} drifted doc statement(s)`,
      });
    }
    return { paths, staleCount: stale.length };
  });
