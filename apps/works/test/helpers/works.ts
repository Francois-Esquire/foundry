import path from "node:path";
import { Models } from "@foundry.sh/marbles/engine";
import { composeWorks, type WorksOptions } from "~/main/works";
import { fakePrograms } from "./installed-programs";

export const COMPOSED_WORKS_TIMEOUT_MS = 30_000;

export async function composeTestWorks(
  directory: string,
  options: Partial<WorksOptions> = {}
) {
  let programs: ReturnType<typeof fakePrograms> | undefined;
  const works = await composeWorks({
    models: new Models(),
    moduleRoot: path.join(directory, "modules"),
    print: () => undefined,
    programs(runtime) {
      programs = fakePrograms(runtime);
      return Promise.resolve(programs.runtime);
    },
    routes: {
      route: () => {
        throw new Error("No models in this test");
      },
    },
    userData: directory,
    ...options,
  });
  if (!programs) {
    throw new Error("The Program runtime was not composed");
  }
  return { programs, works };
}
