import { run, step } from "@foundry.sh/marbles";
import { z } from "zod";

export const packageBuild = step("package-build")
  .input(z.object({ commit: z.string() }))
  .do(async ({ commit }) => {
    const built = await run.exec(["bun", "run", "build"], {
      throwOnError: false,
    });
    return { commit, ok: built.exitCode === 0 };
  });
