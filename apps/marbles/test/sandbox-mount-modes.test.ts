import {
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  createArchiveMaterializer,
  createContainers,
  stageCopyOnWrite,
} from "@foundry/sandbox/node";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { createFakeDriver } from "@foundry/sandbox/testing";
import { run, sandbox, step, workflow } from "@foundry.sh/marbles";
import { Catalog } from "@foundry.sh/marbles/lib";
import { afterEach, describe, expect, it } from "vitest";
import { releaseEngine, setHost } from "~/authoring/runtime";
import type { Engine } from "~/lib/engine";
import { startEngine } from "./helpers/engine";
import { temporaryDirectory } from "./helpers/temporary";

const engines: Engine[] = [];

afterEach(async () => {
  const disposed = engines.splice(0);
  await Promise.all(disposed.map((engine) => engine.dispose()));
  for (const engine of disposed) {
    releaseEngine(engine);
  }
});

describe("Marbles sandbox mount access modes and archive materialization", () => {
  it("supports read-only and copy-on-write workspace mounts with diff/extract, automatic cleanup, and persistent rejection", async () => {
    const root = temporaryDirectory("marbles-mount-modes-");
    const stagingRoot = temporaryDirectory("marbles-cow-staging-");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "app.ts"), "export const v = 1;\n");
    writeFileSync(join(root, "README.md"), "# Untouched Host\n");
    writeFileSync(join(root, "obsolete.txt"), "remove me\n");

    const driver = createFakeDriver();
    const containers = createContainers({
      driver,
      instanceLabel: "marbles-mount-modes",
      store: new MemoryContainerStore(),
    });

    const roBox = sandbox({ access: "read-only", image: "img:ro" });
    const cowBox = sandbox({ access: "copy-on-write", image: "img:cow" });
    const invalidPersistentCow = cowBox.persistent({ key: "bad-cow" });

    let capturedCowMountPath: string | undefined;
    let capturedFailedCowMountPath: string | undefined;

    const roStep = step("ro-step").do(async () => {
      const box = await workflow.sandbox();
      return { boxId: box?.id, hasDiff: box?.diff !== undefined };
    });
    const roWf = workflow("ro-wf")
      .config({ sandbox: roBox, worktree: false })
      .do(() => roStep());

    const cowStep = step("cow-step").do(async () => {
      const box = await workflow.sandbox();
      if (box === null) {
        throw new Error("expected workflow sandbox");
      }
      const mounted = driver.handles
        .at(-1)
        ?.spec.mounts.find((mount) => mount.id === "workspace");
      if (mounted?.source.kind !== "host-directory") {
        throw new Error("expected host-directory mount");
      }
      capturedCowMountPath = mounted.source.path;

      // Simulate guest edits directly against the bind-mounted CoW directory
      writeFileSync(
        join(capturedCowMountPath, "src", "app.ts"),
        "export const v = 2;\n"
      );
      writeFileSync(
        join(capturedCowMountPath, "created.txt"),
        "brand new file\n"
      );
      unlinkSync(join(capturedCowMountPath, "obsolete.txt"));

      const diff = await box.diff?.();
      if (diff === undefined) {
        throw new Error("expected copy-on-write diff()");
      }
      const extracted = await diff.extract();
      return {
        added: [...diff.added],
        deleted: [...diff.deleted],
        extracted: Object.fromEntries(
          Object.entries(extracted).map(([path, bytes]) => [
            path,
            new TextDecoder().decode(bytes),
          ])
        ),
        modified: [...diff.modified],
        mountAccess: mounted.access,
        mountPath: capturedCowMountPath,
      };
    });
    const cowWf = workflow("cow-wf")
      .config({ sandbox: cowBox, worktree: false })
      .do(() => cowStep());

    const failingCowStep = step("failing-cow-step").do(async () => {
      await workflow.sandbox();
      const mounted = driver.handles
        .at(-1)
        ?.spec.mounts.find((mount) => mount.id === "workspace");
      if (mounted?.source.kind === "host-directory") {
        capturedFailedCowMountPath = mounted.source.path;
      }
      throw new Error("step boom after cow mount");
    });
    const failingCowWf = workflow("failing-cow-wf")
      .config({ sandbox: cowBox, worktree: false })
      .do(() => failingCowStep());

    const invalidPersistentCowWf = workflow("invalid-persistent-cow-wf")
      .config({ sandbox: invalidPersistentCow, worktree: false })
      .do(() => roStep());

    const catalog = Catalog.collect([
      roBox,
      cowBox,
      roStep,
      roWf,
      cowStep,
      cowWf,
      failingCowStep,
      failingCowWf,
      invalidPersistentCowWf,
    ]);
    const engine = await startEngine({
      catalog,
      containers,
      print: () => undefined,
      root,
      stageCopyOnWrite: (source, opts) =>
        stageCopyOnWrite(source, { ...opts, stagingRoot }),
      workspaceId: "mount-modes-test",
    });
    engines.push(engine);
    setHost(engine, catalog);

    // 1. Read-only mount
    const roResult = (await run.invoke(roWf)) as {
      readonly boxId: string | undefined;
      readonly hasDiff: boolean;
    };
    expect(roResult.boxId).toBeTruthy();
    expect(roResult.hasDiff, "read-only mount has no CoW diff()").toBe(false);
    expect(
      driver.handles[0]?.spec.mounts.find((mount) => mount.id === "workspace")
        ?.access,
      "read-only mount propagated to container spec"
    ).toBe("read-only");

    // 2. Copy-on-write mount: edits isolated, diff/extract accurate, host untouched, staged dir disposed
    const cowResult = (await run.invoke(cowWf)) as {
      readonly added: readonly string[];
      readonly deleted: readonly string[];
      readonly extracted: Readonly<Record<string, string>>;
      readonly modified: readonly string[];
      readonly mountAccess: string;
      readonly mountPath: string;
    };
    expect(cowResult.mountAccess, "CoW clone mounted read-write in guest").toBe(
      "read-write"
    );
    expect(
      cowResult.mountPath,
      "CoW mount uses staged directory, not root"
    ).not.toBe(root);
    expect(cowResult.added).toEqual(["created.txt"]);
    expect(cowResult.modified).toEqual(["src/app.ts"]);
    expect(cowResult.deleted).toEqual(["obsolete.txt"]);
    expect(cowResult.extracted).toEqual({
      "created.txt": "brand new file\n",
      "src/app.ts": "export const v = 2;\n",
    });
    expect(
      readFileSync(join(root, "src", "app.ts"), "utf8"),
      "host source file remained untouched"
    ).toBe("export const v = 1;\n");
    expect(
      existsSync(join(root, "obsolete.txt")),
      "host file deleted in CoW remained untouched"
    ).toBe(true);
    expect(
      existsSync(join(root, "created.txt")),
      "file created in CoW did not leak to host"
    ).toBe(false);
    expect(
      capturedCowMountPath !== undefined && existsSync(capturedCowMountPath),
      "staged CoW directory was cleaned up after workflow completion"
    ).toBe(false);

    // 3. Failed workflow still cleans up staged CoW directory
    await expect(run.invoke(failingCowWf)).rejects.toThrow(
      "step boom after cow mount"
    );
    expect(capturedFailedCowMountPath).toBeTruthy();
    expect(
      capturedFailedCowMountPath !== undefined &&
        existsSync(capturedFailedCowMountPath),
      "staged CoW directory was cleaned up after workflow failure"
    ).toBe(false);

    // 4. Persistent + copy-on-write fails fast
    await expect(run.invoke(invalidPersistentCowWf)).rejects.toThrow(
      'persistent sandbox cannot use access: "copy-on-write"'
    );
  });

  it("materializes workspaces on non-bind remote drivers via createArchiveMaterializer with exclusions", async () => {
    const root = temporaryDirectory("marbles-archive-mat-");
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(root, "src", "index.ts"), "console.log('hi');\n");
    writeFileSync(join(root, "node_modules", "pkg", "huge.js"), "skip me\n");

    const remoteDriver = createFakeDriver({
      capabilities: {
        mounts: [],
        network: ["none", "open"],
      },
      spawn: false,
    });
    const containers = createContainers({
      driver: remoteDriver,
      instanceLabel: "marbles-archive-mat",
      store: new MemoryContainerStore(),
    });

    const remoteStep = step("remote-step").do(async () => {
      const box = await workflow.sandbox();
      if (box === null) {
        throw new Error("expected remote sandbox");
      }
      const files = await box.files.copyOut("/workspace");
      return Object.keys(files).sort();
    });
    const remoteWf = workflow("remote-wf")
      .config({ sandbox: { access: "copy-on-write", image: "img:remote" } })
      .do(() => remoteStep());

    const catalog = Catalog.collect([remoteStep, remoteWf]);
    const engine = await startEngine({
      catalog,
      containers,
      print: () => undefined,
      root,
      workspaceId: "remote-archive-test",
      workspaceMaterialization: createArchiveMaterializer({
        exclude: ["node_modules"],
      }),
    });
    engines.push(engine);
    setHost(engine, catalog);

    const files = (await run.invoke(remoteWf)) as readonly string[];
    expect(
      files,
      "remote driver materialized workspace via archive transfer while excluding node_modules"
    ).toEqual(["/workspace/src/index.ts"]);
  });
});
