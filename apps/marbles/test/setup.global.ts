import type { TestProject } from "vitest/node";
import { generateMigrations } from "../drizzle.generate";

export async function setup(
  project: TestProject
): Promise<() => Promise<void>> {
  generateMigrations();
  const { startSuiteRun } = await import("./helpers/suite-run");
  return await startSuiteRun(project);
}
