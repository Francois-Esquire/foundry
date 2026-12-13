import { step, workspace } from "@foundry.sh/marbles";
import { z } from "zod";

export const count = step("count")
  .input(z.object({ extension: z.string() }))
  .do(async ({ extension }) => {
    const files = await workspace.current.files();
    return {
      extension,
      files: files.filter((file) => file.path.endsWith(extension)).length,
    };
  });
