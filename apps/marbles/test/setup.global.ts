import type { TestProject } from "vitest/node";
import { generateMigrations } from "../drizzle.generate";
import { startSuiteRun } from "./helpers/suite-run";

export async function setup(
  project: TestProject
): Promise<() => Promise<void>> {
  generateMigrations();
  return await startSuiteRun(project);
}
