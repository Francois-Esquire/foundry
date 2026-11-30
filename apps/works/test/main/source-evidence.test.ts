import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { moduleFolder } from "~/main/modules/local-library";
import { type AuditRun, artifactSaves } from "~/shared/audit";
import { startTestExecution } from "../helpers/execution";
import { buildResult, TEST_BUILD_RUN } from "../helpers/module-build";
import { openTestLocalLibrary } from "../helpers/source-saves";

async function tempDir(prefix: string) {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  onTestFinished(() =>
    rm(directory, { force: true, maxRetries: 5, recursive: true })
  );
  return directory;
}

describe("SourceEvidence and local library turn ordering", () => {
  it("records committed source saves and disk edits without nested-turn deadlocks (PR #8 guard)", async () => {
    const root = await tempDir("works-source-evidence-");
    const execution = await startTestExecution({
      directory: path.join(root, "execution"),
    });
    const { library } = await openTestLocalLibrary(path.join(root, "modules"), {
      execution,
    });
    const created = await library.create("Evidence module");
    const details = await library.details(created.id);
    if (!details?.binding) {
      throw new Error("Expected starter binding");
    }

    // 1. User saves source -> recorded with SourceSaveEvidence.
    const nextBinding = await library.saveSource(
      created.id,
      { ...details.source, "README.md": "user edit" },
      details.binding
    );
    expect(nextBinding.revision).toBeGreaterThan(details.binding.revision);

    // 2. External edit on disk followed by a saveSource call:
    // Previously this deadlocked / threw ReentrantCallError because savingLibrary
    // entered saves.run before local-library's synchronize() tried to save disk edits
    // inside another saves.run on the same module.
    const sourceDir = moduleFolder(
      path.join(root, "modules"),
      created.id
    ).source;
    await writeFile(path.join(sourceDir, "README.md"), "external disk edit");

    // Stale editor save rejects with conflict (after syncing disk edit without deadlocking!).
    await expect(
      library.saveSource(
        created.id,
        { ...details.source, "README.md": "stale editor edit" },
        nextBinding
      )
    ).rejects.toThrow();

    // Fresh details reflect the synced external edit and can be published cleanly.
    const synced = await library.details(created.id);
    if (!synced?.binding) {
      throw new Error("Expected synced binding");
    }
    expect(synced.source["README.md"]).toBe("external disk edit");

    const published = await library.publish(created.id, synced.binding, {
      ...buildResult(synced.source),
      builtBy: TEST_BUILD_RUN,
      tag: "0.1.0",
    });
    expect(published.version.tag).toBe("0.1.0");

    // Verify all committed saves (user save, disk sync, release publish) were recorded in execution runs.
    const runs = (await execution.runs.list()) as unknown as AuditRun[];
    const saves = artifactSaves(runs);
    expect(
      saves.some((save) => save.origin === "user" && save.kind === "source")
    ).toBe(true);
    expect(
      saves.some((save) => save.origin === "disk" && save.kind === "source")
    ).toBe(true);
    expect(
      saves.some(
        (save) =>
          save.origin === "build" &&
          save.kind === "release" &&
          save.tag === "0.1.0"
      )
    ).toBe(true);
  }, 15_000);

  it("recovers unrecorded committed source saves across a fresh execution engine", async () => {
    const root = await tempDir("works-source-recover-");
    const modulesRoot = path.join(root, "modules");
    // Save once using unrecordedSaves (simulating a crash before evidence landed in execution store).
    const { library: initial } = await openTestLocalLibrary(modulesRoot);
    const created = await initial.create("Recoverable module");
    const details = await initial.details(created.id);
    if (!details?.binding) {
      throw new Error("Expected binding");
    }
    await initial.saveSource(
      created.id,
      { ...details.source, "README.md": "committed before crash" },
      details.binding
    );

    // Reopen with a brand-new execution engine and SourceEvidence.recoverAll().
    const execution = await startTestExecution({
      directory: path.join(root, "execution"),
    });
    const { library: reopened } = await openTestLocalLibrary(modulesRoot, {
      execution,
    });
    expect((await reopened.details(created.id))?.source["README.md"]).toBe(
      "committed before crash"
    );

    const runs = (await execution.runs.list()) as unknown as AuditRun[];
    const saves = artifactSaves(runs);
    expect(saves.some((save) => save.moduleId === created.id)).toBe(true);
  }, 15_000);
});
