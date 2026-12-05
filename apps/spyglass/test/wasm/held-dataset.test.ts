import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DatasetReplacedError,
  type DatasetTransport,
  datasetReader,
} from "../../src/web/data/dataset-reader";
import { SpyglassWasmWorkspace } from "../../src/wasm/runtime";
import {
  loadHeldSpyglass,
  loadImports,
  loadLateReadings,
} from "../../src/web/layout/load-spyglass";
import { createBrowserScanner } from "../../src/web/scan/scan-client";
import type {
  ScanWorkerRequest,
  ScanWorkerResponse,
} from "../../src/web/scan/wasm-worker";
import { fakeGitHub } from "../scan/helpers/github-fake";

const WASM_PATH = resolve(
  import.meta.dirname,
  "../../dist/wasm/spyglass_wasm.wasm"
);

const wasmModule = new WebAssembly.Module(readFileSync(WASM_PATH));

const files = {
  "package.json": JSON.stringify({
    name: "held",
    private: true,
    workspaces: ["packages/*"],
  }),
  "packages/a/package.json": JSON.stringify({ name: "@held/a" }),
  "packages/a/src/index.ts": "export const a = 1;\n",
  "packages/b/package.json": JSON.stringify({ name: "@held/b" }),
  "packages/b/src/index.ts":
    'import { a } from "@held/a";\nexport const b = a;\n',
};

function createWasmTransport(
  workspace: SpyglassWasmWorkspace
): DatasetTransport {
  return async (path) => {
    const raw = workspace.readFile(path);
    return raw === undefined ? undefined : (JSON.parse(raw) as unknown);
  };
}

function scanHeld(analyzedAt: string) {
  const workspace = SpyglassWasmWorkspace.fromModule(wasmModule);
  workspace.loadSourceTree({
    files,
    gitUnavailableReason: "not-git-repository",
    options: {
      analyzedAt,
      includeInternals: true,
      includeModuleEdges: true,
    },
    root: "/github/octo/held",
  });
  workspace.analyze();
  const transport = createWasmTransport(workspace);
  return { reader: () => datasetReader(transport), transport };
}

function createInProcessWorkerClass() {
  return class InProcessWasmWorker {
    private readonly messageListeners: ((
      event: MessageEvent<ScanWorkerResponse>
    ) => void)[] = [];
    private activeWorkspace: SpyglassWasmWorkspace | undefined;
    private terminated = false;

    addEventListener(
      type: string,
      listener: (event: MessageEvent<ScanWorkerResponse>) => void
    ): void {
      if (type === "message") {
        this.messageListeners.push(listener);
      }
    }

    postMessage(request: ScanWorkerRequest): void {
      if (this.terminated) {
        return;
      }
      if (request.type === "clear") {
        this.activeWorkspace = undefined;
        return;
      }
      const emit = (message: ScanWorkerResponse) => {
        if (this.terminated) {
          return;
        }
        for (const listener of this.messageListeners) {
          listener({ data: message } as MessageEvent<ScanWorkerResponse>);
        }
      };
      try {
        if (request.type === "scan") {
          const workspace = SpyglassWasmWorkspace.fromModule(wasmModule);
          workspace.loadSourceTree(request.input);
          const summary = workspace.analyze((phase, detail) => {
            emit({
              id: request.id,
              phase,
              type: "progress",
              ...(detail !== undefined && { detail }),
            });
          });
          this.activeWorkspace = workspace;
          emit({ id: request.id, summary, type: "scan-done" });
          return;
        }
        const raw = this.activeWorkspace?.readFile(request.path);
        emit({
          id: request.id,
          type: "read-done",
          value: raw === undefined ? undefined : (JSON.parse(raw) as unknown),
        });
      } catch (error) {
        emit({
          id: request.id,
          message: error instanceof Error ? error.message : String(error),
          type: "error",
        });
      }
    }

    terminate(): void {
      this.terminated = true;
      this.activeWorkspace = undefined;
    }
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a held WASM dataset in the viewer", () => {
  it("lays out and reads every later reading through its own transport", async () => {
    const fetch = vi.fn(() => {
      throw new Error("a held dataset must not be fetched");
    });
    vi.stubGlobal("fetch", fetch);

    const dataset = scanHeld("2026-11-09T00:00:00.000Z");
    const data = await loadHeldSpyglass(dataset.transport);
    expect(data.territories.map((territory) => territory.id).sort()).toEqual([
      "@held/a",
      "@held/b",
    ]);
    const [frame] = data.frames;
    expect(frame?.dataset.transport).toBe(dataset.transport);
    expect(frame?.dataset.generatedAt).toBe(
      (await dataset.reader().manifest()).generatedAt
    );
    await loadLateReadings(data);
    expect(await loadImports(data)).toContainEqual({
      source: "packages/b/src/index.ts",
      target: "packages/a/src/index.ts",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses reads on a prior scanner transport after replacement or reset", async () => {
    vi.stubGlobal("Worker", createInProcessWorkerClass());
    const commitA = "1111111111111111111111111111111111111111";
    const commitB = "2222222222222222222222222222222222222222";
    const github = fakeGitHub({
      "octo/first": {
        commits: {
          [commitA]: {
            "package.json": JSON.stringify({
              name: "first",
              private: true,
              workspaces: ["packages/*"],
            }),
            "packages/one/package.json": JSON.stringify({ name: "@first/one" }),
            "packages/one/src/index.ts": "export const one = 1;\n",
          },
        },
        defaultBranch: "main",
        refs: { main: commitA },
      },
      "octo/second": {
        commits: {
          [commitB]: {
            "package.json": JSON.stringify({
              name: "second",
              private: true,
              workspaces: ["packages/*"],
            }),
            "packages/two/package.json": JSON.stringify({
              name: "@second/two",
            }),
            "packages/two/src/index.ts": "export const two = 2;\n",
          },
        },
        defaultBranch: "main",
        refs: { main: commitB },
      },
    });

    const scanner = createBrowserScanner();
    const first = await scanner.scanGitHubRepository(
      {
        now: new Date("2026-11-09T00:00:00.000Z"),
        url: "https://github.com/octo/first",
      },
      { fetch: github.fetch }
    );
    const firstManifest = await first.dataset.transport("manifest.json");
    expect(firstManifest).toBeDefined();

    const second = await scanner.scanGitHubRepository(
      {
        now: new Date("2026-11-09T00:00:00.000Z"),
        url: "https://github.com/octo/second",
      },
      { fetch: github.fetch }
    );
    await expect(first.dataset.transport("workspace.json")).rejects.toThrow(
      DatasetReplacedError
    );
    expect(await second.dataset.transport("workspace.json")).toBeDefined();

    scanner.reset();
    await expect(second.dataset.transport("workspace.json")).rejects.toThrow(
      DatasetReplacedError
    );
  });
});
