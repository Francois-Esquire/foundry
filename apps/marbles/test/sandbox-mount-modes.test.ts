import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { Artifacts } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import {
  createArchiveMaterializer,
  createContainers,
  stageCopyOnWrite,
} from "@foundry/sandbox/node";
import { createMicrosandboxDriver } from "@foundry/sandbox/providers/microsandbox";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { createFakeDriver } from "@foundry/sandbox/testing";
import { run, sandbox, step, workflow } from "@foundry.sh/marbles";
import { Catalog } from "@foundry.sh/marbles/lib";
import { afterEach, describe, expect, it } from "vitest";
import { releaseEngine, setHost } from "~/authoring/runtime";
import { createEngine, declareCatalog } from "~/create";
import { Engine as PublishedEngine } from "~/entries/engine";
import type { Engine } from "~/lib/engine";
import { startEngine } from "./helpers/engine";
import { mockModels } from "./helpers/mock";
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
    const validPersistentRw = sandbox({
      access: "read-write",
      image: "img:cow",
    }).persistent({ key: "bad-cow" });
    const validPersistentRo = sandbox({
      access: "read-only",
      image: "img:cow",
    }).persistent({ key: "bad-cow" });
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

    const validPersistentRwWf = workflow("valid-persistent-rw-wf")
      .config({ sandbox: validPersistentRw, worktree: false })
      .do(() => roStep());

    const validPersistentRoWf = workflow("valid-persistent-ro-wf")
      .config({ sandbox: validPersistentRo, worktree: false })
      .do(() => roStep());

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
      validPersistentRwWf,
      validPersistentRoWf,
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

    // 4. Persistent + copy-on-write fails fast even when a read-write
    // persistent sandbox with the same key is already running, AND a
    // read-only persistent sandbox with the same key gets its own container.
    const existingPersistent = (await run.invoke(validPersistentRwWf)) as {
      readonly boxId: string | undefined;
    };
    expect(existingPersistent.boxId).toBeTruthy();

    const readOnlyPersistent = (await run.invoke(validPersistentRoWf)) as {
      readonly boxId: string | undefined;
    };
    expect(readOnlyPersistent.boxId).toBeTruthy();
    expect(
      readOnlyPersistent.boxId,
      "read-only persistent sandbox does not reuse existing read-write persistent container"
    ).not.toBe(existingPersistent.boxId);
    expect(
      driver.handles
        .at(-1)
        ?.spec.mounts.find((mount) => mount.id === "workspace")?.access,
      "read-only persistent sandbox mounted read-only"
    ).toBe("read-only");

    await expect(
      run.invoke(invalidPersistentCowWf),
      "persistent copy-on-write rejected"
    ).rejects.toThrow('persistent sandbox cannot use access: "copy-on-write"');

    // 5. startShared() with a recordedId does not reuse a read-write container
    // when the definition changes to read-only, and still rejects persistent CoW.
    const replayedRo = await engine.sandboxes.startShared(
      { access: "read-only", image: "img:cow" },
      {
        recordedId: existingPersistent.boxId,
        signal: () => new AbortController().signal,
      }
    );
    expect(
      replayedRo.containerId,
      "recordedId reuse skips mismatched read-write container when read-only is requested"
    ).not.toBe(existingPersistent.boxId);
    await replayedRo.handle.close();

    await expect(
      engine.sandboxes.startShared(invalidPersistentCow, {
        recordedId: existingPersistent.boxId,
        signal: () => new AbortController().signal,
      }),
      "recordedId does not bypass persistent copy-on-write rejection"
    ).rejects.toThrow('persistent sandbox cannot use access: "copy-on-write"');

    // 6. Non-persistent sandbox with lifetime.whenReleased: "keep" rejects CoW
    // so the staged copy is never disposed under a still-running container.
    await expect(
      engine.sandboxes.start({
        access: "copy-on-write",
        image: "img:cow",
        lifetime: { whenReleased: "keep" },
      }),
      'lifetime.whenReleased: "keep" cannot use copy-on-write'
    ).rejects.toThrow('lifetime.whenReleased: "keep"');

    // 7. A read-write request with recordedId must NOT reuse a running CoW row.
    const liveCow = await engine.sandboxes.startShared(cowBox, {
      signal: () => new AbortController().signal,
    });
    const rwFromCowId = await engine.sandboxes.startShared(
      { access: "read-write", image: "img:cow" },
      {
        recordedId: liveCow.containerId,
        signal: () => new AbortController().signal,
      }
    );
    expect(
      rwFromCowId.containerId,
      "read-write request does not reuse a copy-on-write container row"
    ).not.toBe(liveCow.containerId);
    await rwFromCowId.handle.close();
    await liveCow.handle.close();
  });

  it("stages copy-on-write outside root when stateDir is inside root and provides default staging on PublishedEngine", async () => {
    const root = temporaryDirectory("marbles-nested-state-");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "file.ts"), "export const a = 1;\n");

    const nestedStateDir = join(root, ".marbles");
    const driver = createFakeDriver();
    const cowCheckStep = step("cow-check-step").do(async () => {
      const box = await workflow.sandbox();
      if (box === null || box.diff === undefined) {
        throw new Error("expected CoW sandbox with diff()");
      }
      const handle = driver.handles.at(-1);
      const mount = handle?.spec.mounts.find((m) => m.id === "workspace");
      if (mount?.source.kind !== "host-directory") {
        throw new Error("expected host-directory workspace mount");
      }
      writeFileSync(join(mount.source.path, "added.txt"), "isolated\n");
      const diff = await box.diff();
      return { added: diff.added, mountSource: mount.source.path };
    });
    const cowCheckWf = workflow("cow-check-wf")
      .config({
        sandbox: { access: "copy-on-write", image: "img:base" },
        worktree: false,
      })
      .do(() => cowCheckStep());

    const catalog = Catalog.collect([cowCheckStep, cowCheckWf]);
    const createdEngine = createEngine({
      catalog,
      print: () => undefined,
      root,
      sandboxDriver: driver,
      stateDir: nestedStateDir,
      workspaceId: "nested-state-test",
    });
    engines.push(createdEngine);
    setHost(createdEngine, catalog);

    const createdResult = (await run.invoke(cowCheckWf)) as {
      readonly added: readonly string[];
      readonly mountSource: string;
    };
    expect(createdResult.added).toEqual(["added.txt"]);
    expect(
      createdResult.mountSource.startsWith(`${root}/`),
      "staging root fell back outside source tree when stateDir is inside root"
    ).toBe(false);
    expect(existsSync(createdResult.mountSource)).toBe(false);

    const dotDotStateFallback = PublishedEngine.cowMountsFor(
      join(root, "..marbles"),
      [root]
    );
    expect(
      dotDotStateFallback.startsWith(`${root}/`),
      "stateDir named '..marbles' inside root is treated as inside root"
    ).toBe(false);

    const tmpRootFallback = PublishedEngine.cowMountsFor(undefined, [tmpdir()]);
    expect(
      tmpRootFallback.startsWith(`${tmpdir()}/`),
      "fallback staging root moves outside tmpdir when tmpdir itself is an excluded root"
    ).toBe(false);

    // Excluding every candidate fails loudly instead of returning an excluded root.
    expect(
      () =>
        PublishedEngine.cowMountsFor(join(root, ".marbles"), [
          root,
          process.env.HOME ?? "/",
          tmpdir(),
          "/var/tmp",
          "/tmp",
        ]),
      "cowMountsFor throws when every candidate is excluded"
    ).toThrow("no safe copy-on-write staging root");

    // CoW mount of an untrusted host directory outside root is rejected BEFORE staging.
    const untrustedDir = temporaryDirectory("marbles-untrusted-cow-");
    writeFileSync(join(untrustedDir, "secret.txt"), "top-secret\n");
    await expect(
      createdEngine.sandboxes.start({
        access: "copy-on-write",
        image: "img:base",
        mount: { id: "untrusted", kind: "workspace", path: untrustedDir },
      }),
      "createEngine rejects CoW mount of untrusted host directory"
    ).rejects.toThrow("escapes the trusted host roots");

    // Empty allowedMountRoots on MicroSandbox driver also rejects CoW before staging.
    const emptyAllowlistEngine = createEngine({
      catalog,
      print: () => undefined,
      root,
      sandboxDriver: createMicrosandboxDriver({ allowedMountRoots: [] }),
      workspaceId: "empty-allowlist-cow",
    });
    engines.push(emptyAllowlistEngine);
    await expect(
      emptyAllowlistEngine.sandboxes.start({
        access: "copy-on-write",
        image: "img:base",
      }),
      "empty driver allowlist rejects CoW before staging"
    ).rejects.toThrow("trusted host-root allowlist");
    await emptyAllowlistEngine.dispose();
    releaseEngine(emptyAllowlistEngine);
    engines.pop();

    await createdEngine.dispose();
    releaseEngine(createdEngine);
    engines.pop();

    // Direct PublishedEngine construction also provides Node CoW staging by default,
    // and selects a staging root outside the actual CoW mount source even when state
    // lives inside that mount source.
    const sharedDir = temporaryDirectory("marbles-shared-cow-");
    writeFileSync(join(sharedDir, "shared.txt"), "hello\n");
    const publishedDriver = createFakeDriver();
    const publishedContainers = createContainers({
      driver: publishedDriver,
      instanceLabel: "published-cow",
      store: new MemoryContainerStore(),
    });
    const pubStep = step("pub-cow-step").do(async () => {
      const box = await workflow.sandbox();
      if (box === null || box.diff === undefined) {
        throw new Error("expected default CoW stager on PublishedEngine");
      }
      const mount = publishedDriver.handles
        .at(-1)
        ?.spec.mounts.find((m) => m.id === "workspace");
      if (mount?.source.kind !== "host-directory") {
        throw new Error("expected host-directory CoW path");
      }
      writeFileSync(join(mount.source.path, "pub.txt"), "ok\n");
      const diff = await box.diff();
      return { added: diff.added, mountSource: mount.source.path };
    });
    const pubWf = workflow("pub-cow-wf")
      .config({
        sandbox: {
          access: "copy-on-write",
          image: "img:base",
          mount: { id: "shared", kind: "workspace", path: sharedDir },
        },
        worktree: false,
      })
      .do(() => pubStep());
    const pubCatalog = Catalog.collect([pubStep, pubWf]);
    const publishedEngine = new PublishedEngine({
      artifacts: new Artifacts({ store: new MemoryArtifactStore() }),
      containers: publishedContainers,
      models: mockModels([], () => ""),
      print: () => undefined,
      root,
      sessions: new MemorySessionStore(),
      state: join(sharedDir, ".marbles"),
      workspaceId: "published-engine-cow",
    });
    declareCatalog(publishedEngine, pubCatalog);
    engines.push(publishedEngine);
    setHost(publishedEngine, pubCatalog);

    const pubResult = (await run.invoke(pubWf)) as {
      readonly added: readonly string[];
      readonly mountSource: string;
    };
    expect(pubResult.added).toEqual(["pub.txt"]);
    expect(
      pubResult.mountSource.startsWith(`${sharedDir}/`),
      "PublishedEngine default stager avoids staging inside actual CoW mount source"
    ).toBe(false);
    expect(existsSync(pubResult.mountSource)).toBe(false);

    // Direct PublishedEngine rejects untrusted CoW mount sources even when the driver
    // does not implement optional validateMounts().
    await expect(
      publishedEngine.sandboxes.start({
        access: "copy-on-write",
        image: "img:base",
        mount: { id: "untrusted", kind: "workspace", path: untrustedDir },
      }),
      "PublishedEngine default stager rejects untrusted CoW source before staging"
    ).rejects.toThrow("escapes the trusted host roots");

    // Existing read-only (0o500) state-local cow-mounts dir is skipped in favor of a writable candidate.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const roStateDir = temporaryDirectory("marbles-ro-cow-state-");
      const roCowDir = join(roStateDir, "cow-mounts");
      mkdirSync(roCowDir, { mode: 0o500, recursive: true });
      chmodSync(roCowDir, 0o500);
      try {
        const selected = PublishedEngine.cowMountsFor(roStateDir, [root]);
        expect(
          selected,
          "cowMountsFor skips existing non-writable 0o500 directory"
        ).not.toBe(roCowDir);
      } finally {
        chmodSync(roCowDir, 0o700);
      }
    }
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
      .config({ sandbox: { image: "img:remote" } })
      .do(() => remoteStep());
    const remoteCowWf = workflow("remote-cow-wf")
      .config({ sandbox: { access: "copy-on-write", image: "img:remote" } })
      .do(() => remoteStep());
    const remoteRoWf = workflow("remote-ro-wf")
      .config({ sandbox: { access: "read-only", image: "img:remote" } })
      .do(() => remoteStep());

    const catalog = Catalog.collect([
      remoteStep,
      remoteWf,
      remoteCowWf,
      remoteRoWf,
    ]);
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

    await expect(
      engine.sandboxes.start({ access: "copy-on-write", image: "img:remote" }),
      "non-bind remote driver rejects copy-on-write with unsupported code"
    ).rejects.toMatchObject({ code: "unsupported" });
    await expect(
      engine.sandboxes.start({ access: "read-only", image: "img:remote" }),
      "non-bind remote driver rejects read-only with unsupported code"
    ).rejects.toMatchObject({ code: "unsupported" });
    await expect(
      run.invoke(remoteCowWf),
      "workflow on non-bind remote driver rejects copy-on-write"
    ).rejects.toThrow("requires a host-directory bind mount");
    await expect(
      run.invoke(remoteRoWf),
      "workflow on non-bind remote driver rejects read-only"
    ).rejects.toThrow("requires a host-directory bind mount");
  });
});
