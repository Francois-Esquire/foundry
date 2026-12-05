import { feed, run, step } from "@foundry.sh/marbles";
import { z } from "zod";

export const release = step("release")
  .input(z.object({ ref: z.string() }))
  .do(async ({ ref }) => {
    const resolved = await run.exec(["git", "rev-parse", "--verify", ref]);
    const commit = resolved.stdout.trim();
    const { id, result } = await step.enqueue<{ commit: string; ok: boolean }>(
      "package-build",
      { commit },
      { key: `package-build:${commit}` }
    );
    feed.log("Building", commit, "in run", id);
    const build = await result;
    return { build: id, released: build.ok };
  });
