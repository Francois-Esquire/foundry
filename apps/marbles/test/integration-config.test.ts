import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { TestProjectInlineConfiguration } from "vitest/config";

import config from "../vitest.config";

const INTEGRATION = "test/**/*.integration.test.ts";

function projectByName(name: string): TestProjectInlineConfiguration {
  const projects = (config.test?.projects ??
    []) as TestProjectInlineConfiguration[];
  const found = projects.find((project) => project.test?.name === name);
  if (!found) {
    throw new Error(`Missing Vitest project "${name}"`);
  }
  return found;
}

describe("integration test config", () => {
  it("inherits the base test options", () => {
    const integration = projectByName("integration");
    expect(integration.extends).toBe(true);
    expect(config.test).toMatchObject({
      execArgv: ["--no-install"],
      globalSetup: ["test/setup.global.ts"],
      globals: true,
      server: { deps: { inline: ["zod"] } },
      setupFiles: ["test/setup.ts"],
    });
  });

  it("selects only the integration tests and runs them serially", () => {
    const integration = projectByName("integration");
    expect(integration.test?.include).toEqual([INTEGRATION]);
    expect(integration.test?.exclude ?? []).not.toContain(INTEGRATION);

    const manifest = JSON.parse(
      readFileSync(resolve(import.meta.dirname, "../package.json"), "utf8")
    ) as { scripts?: Record<string, string> };
    expect(manifest.scripts?.["test:integration"]).toContain(
      "--no-file-parallelism"
    );
  });
});
