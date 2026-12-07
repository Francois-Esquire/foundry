import { once } from "node:events";
import type { Writable } from "node:stream";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import type { SandboxExecOptions } from "@foundry/sandbox";
import { ProcessController } from "@foundry/sandbox/node";
import { describe, expect, it, vi } from "vitest";
import { ModuleBuilds } from "~/main/modules/builds/controller";
import { runBuildCommand } from "~/main/modules/builds/runtime";
import { fakeClient, openFakeVault } from "../helpers/fake-api";
import { inlineExecution } from "../helpers/inline-execution";
import {
  buildResult,
  successfulBuildRuntime,
  TEST_BUILD_RUN,
} from "../helpers/module-build";
import { createModuleLibrary } from "../helpers/module-library";
import { unrecordedSaves } from "../helpers/source-saves";

describe("module build", () => {
  async function fixture() {
    const library = createModuleLibrary(new MemoryArtifactStore(), {
      saves: unrecordedSaves,
    });
    const module = await library.create("Editable starter");
    const details = await library.details(module.id);
    if (!details?.binding) {
      throw new Error("Starter binding missing");
    }
    return { details, expected: details.binding, library, module };
  }

  describe("Module authoring and builds", () => {
    it("creates the shared runnable starter and rejects stale saves through the router", async () => {
      const { library, module, details, expected } = await fixture();
      expect(details.source["packages/app/src/App.tsx"]).toContain(
        "Editable starter"
      );
      expect(details.source["packages/server/src/index.ts"]).toBeDefined();
      expect(details.source["packages/module-sdk/package.json"]).toBeDefined();
      const source = {
        ...details.source,
        "packages/app/src/App.tsx": "edited",
      };
      const client = fakeClient(await openFakeVault(), library);
      const saved = await client.modules.saveSource({
        expected,
        id: module.id,
        source,
      });
      expect(saved).not.toEqual(expected);
      await expect(
        client.modules.saveSource({
          expected,
          id: module.id,
          source: details.source,
        })
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect((await library.details(module.id))?.source).toEqual(source);
    });

    it("publishes a build, revisions its saved source, and preserves the prior frozen release", async () => {
      const { library, module, details, expected } = await fixture();
      const builds = new ModuleBuilds({
        execution: inlineExecution,
        library,
        runtime: successfulBuildRuntime,
      });
      const client = fakeClient(await openFakeVault(), library, { builds });
      const events = await Array.fromAsync(
        await client.modules.build({ expected, id: module.id, tag: "0.1.0" })
      );
      expect(events.at(-1)).toMatchObject({
        phase: "complete",
        release: { tag: "0.1.0" },
      });
      const built = await library.details(module.id);
      if (!(built?.binding && built.releases[0])) {
        throw new Error("Built release missing");
      }
      expect(built.source["bun.lock"]).toBeDefined();
      const saved = await library.saveSource(
        module.id,
        { ...built.source, "packages/app/src/App.tsx": "second edit" },
        built.binding
      );
      expect(saved.contentId).not.toBe(built.releases[0].contentId);
      expect(
        await library.release(module.id, built.releases[0].contentId)
      ).toMatchObject({ tag: "0.1.0" });
      await expect(
        library.publish(module.id, saved, {
          ...buildResult(details.source),
          builtBy: TEST_BUILD_RUN,
          tag: "0.1.0",
        })
      ).rejects.toThrow("already exists");
      await builds.shutdown();
    });

    it("does not publish failed or incomplete builds", async () => {
      const { library, module, expected, details } = await fixture();
      const builds = new ModuleBuilds({
        execution: inlineExecution,
        library,
        runtime: {
          async run() {
            throw new Error("Typecheck failed");
          },
        },
      });
      const events = await Array.fromAsync(
        builds.watch(module.id, "0.1.0", expected)
      );
      expect(events.at(-1)).toEqual({
        message: "Typecheck failed",
        phase: "failed",
      });
      await expect(
        library.publish(module.id, expected, {
          builtBy: TEST_BUILD_RUN,
          outputs: {},
          source: details.source,
          tag: "0.1.0",
        })
      ).rejects.toThrow("absent");
      expect((await library.details(module.id))?.releases).toEqual([]);
      expect((await library.details(module.id))?.binding).toEqual(expected);
      await builds.shutdown();
    });

    it("fences publication against a source save made during compilation", async () => {
      const { library, module, expected, details } = await fixture();
      const builds = new ModuleBuilds({
        execution: inlineExecution,
        library,
        runtime: {
          async run({ source }) {
            await library.saveSource(
              module.id,
              { ...source, "README.md": "newer saved source" },
              expected
            );
            return buildResult(source);
          },
        },
      });
      const events = await Array.fromAsync(
        builds.watch(module.id, "0.1.0", expected)
      );
      expect(events.at(-1)).toMatchObject({
        message: expect.stringContaining("changed during the build"),
        phase: "failed",
      });
      const saved = await library.details(module.id);
      expect(saved?.source["README.md"]).toBe("newer saved source");
      expect(saved?.source["packages/app/src/App.tsx"]).toBe(
        details.source["packages/app/src/App.tsx"]
      );
      expect(saved?.releases).toEqual([]);
      await builds.shutdown();
    });

    it("returns only after cancellation cleanup and rejects concurrent builds", async () => {
      const { library, module, expected } = await fixture();
      const cleaned = vi.fn();
      const entered = Promise.withResolvers<void>();
      const builds = new ModuleBuilds({
        execution: inlineExecution,
        library,
        runtime: {
          async run({ signal, source }) {
            entered.resolve();
            try {
              await new Promise<void>((resolve) =>
                signal.addEventListener("abort", () => resolve(), {
                  once: true,
                })
              );
              return buildResult(source);
            } finally {
              cleaned();
            }
          },
        },
      });
      const watch = builds.watch(module.id, "0.1.0", expected);
      await entered.promise;
      expect(() => builds.watch(module.id, "0.1.1", expected)).toThrow(
        "already running"
      );
      await watch.return();
      expect(cleaned).toHaveBeenCalledOnce();
      expect((await library.details(module.id))?.releases).toEqual([]);
      await builds.shutdown();
    });

    it("drains active compilation on app shutdown without publishing", async () => {
      const { library, module, expected } = await fixture();
      const entered = Promise.withResolvers<void>();
      const builds = new ModuleBuilds({
        execution: inlineExecution,
        library,
        runtime: {
          async run({ signal, source }) {
            entered.resolve();
            await new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true })
            );
            return buildResult(source);
          },
        },
      });
      const stream = builds.watch(module.id, "0.1.0", expected);
      await entered.promise;
      await builds.shutdown();
      expect((await Array.fromAsync(stream)).at(-1)).toMatchObject({
        phase: "failed",
      });
      expect((await library.details(module.id))?.releases).toEqual([]);
    });
  });
});

describe("module build command", () => {
  const LOG_CHARACTERS = 32_768;

  async function write(
    stream: Writable,
    text: string,
    chunkCharacters: number
  ) {
    for (let start = 0; start < text.length; start += chunkCharacters) {
      if (!stream.write(text.slice(start, start + chunkCharacters))) {
        await once(stream, "drain");
      }
    }
  }

  function spawning(
    stdout: string,
    stderr: string,
    exitCode = 0,
    chunkCharacters = 64 * 1024
  ) {
    const argvs: (readonly string[])[] = [];
    const options: (SandboxExecOptions | undefined)[] = [];
    return {
      argvs,
      options,
      processes: {
        spawn(
          argv: string | readonly string[],
          spawnOptions?: SandboxExecOptions
        ) {
          argvs.push(typeof argv === "string" ? [argv] : argv);
          options.push(spawnOptions);
          const child = new ProcessController(() => Promise.resolve());
          (async () => {
            await Promise.all([
              write(child.stdout, stdout, chunkCharacters),
              write(child.stderr, stderr, chunkCharacters),
            ]);
            child.complete(exitCode);
          })().catch((error: unknown) => child.fail(error as Error));
          return Promise.resolve(child);
        },
      },
    };
  }

  it("returns the exit code and both outputs joined as before", async () => {
    const fake = spawning("installed\n", "warning\n", 3);
    const { signal } = new AbortController();
    await expect(
      runBuildCommand(fake.processes, ["bun", "install"], {
        cwd: "/workspace",
        signal,
      })
    ).resolves.toEqual({ exitCode: 3, log: "installed\n\nwarning\n" });
    expect(fake.argvs).toEqual([["bun", "install"]]);
    expect(fake.options).toEqual([{ cwd: "/workspace", signal }]);
    expect(fake.options[0]?.signal).toBe(signal);
  });

  it("keeps only the tail of long output, multi-byte text included", async () => {
    const stdout = `${"x".repeat(4 * 1024 * 1024)}${"é€😀".repeat(20_000)}`;
    const stderr = "done";
    const fake = spawning(stdout, stderr);
    const { log } = await runBuildCommand(fake.processes, ["bun", "run"], {
      cwd: "/workspace",
      signal: new AbortController().signal,
    });
    expect(log).toBe(`${stdout}\n${stderr}`.slice(-LOG_CHARACTERS));
  });

  it("keeps the tail when one chunk is longer than the tail", async () => {
    const stdout = `${"a".repeat(1024 * 1024)}${"b".repeat(LOG_CHARACTERS)}`;
    const fake = spawning(stdout, "", 0, stdout.length);
    const { log } = await runBuildCommand(fake.processes, ["bun", "run"], {
      cwd: "/workspace",
      signal: new AbortController().signal,
    });
    expect(log).toBe(stdout.slice(-LOG_CHARACTERS));
  });

  it("keeps the tail of output written a few bytes at a time", async () => {
    const stdout = Array.from({ length: 60_000 }, (_, n) => `${n}\n`).join("");
    const fake = spawning(stdout, "", 0, 3);
    const { log } = await runBuildCommand(fake.processes, ["bun", "run"], {
      cwd: "/workspace",
      signal: new AbortController().signal,
    });
    expect(log).toBe(stdout.slice(-LOG_CHARACTERS));
  });
});
