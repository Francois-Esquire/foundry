import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { installationIdSchema, type ModuleVersion } from "@foundry/modules";
import { describe, expect, it, onTestFinished } from "vitest";
import { createBuildRuntime } from "~/main/modules/builds/runtime";
import { moduleFolder } from "~/main/modules/local-library";
import { ModulePower } from "~/main/modules/power";
import { ModuleRuntimeError } from "~/main/modules/runtime/controller";
import { admitModuleData } from "~/main/modules/runtime/data-move";
import { programResources } from "~/main/modules/runtime/preflight";
import {
  createModulePrivateFiles,
  filesPersistence,
} from "~/main/modules/runtime/private-files";
import { createModuleProxy } from "~/main/modules/runtime/proxy";
import { checkSqlite, snapshotSqlite } from "~/main/modules/runtime/sqlite";
import { SandboxCapacity } from "~/main/modules/sandboxes/capacity";
import { ModuleSettings } from "~/main/modules/settings";
import { inlineExecution } from "../helpers/inline-execution";
import { emptyCapabilityCatalog } from "../helpers/module-library";
import { fakeModuleSandboxes } from "../helpers/module-sandboxes";

const MIB = 1024 * 1024;

async function tempDir(prefix: string) {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  onTestFinished(() =>
    rm(directory, { force: true, maxRetries: 5, recursive: true })
  );
  return directory;
}

describe("Sandbox capacity and coordinator", () => {
  it("enforces sandbox count and memory budgets and unblocks waiters on release", async () => {
    const capacity = new SandboxCapacity({
      memoryBytes: 1024 * MIB,
      sandboxes: 1,
    });
    const first = await capacity.acquire(512 * MIB);
    let waited = false;
    const secondPromise = capacity.acquire(512 * MIB, {
      waiting: () => {
        waited = true;
      },
    });
    await Promise.resolve();
    expect(waited).toBe(true);

    const abort = new AbortController();
    const thirdPromise = capacity.acquire(512 * MIB, {
      signal: abort.signal,
    });
    abort.abort(new Error("cancelled"));
    await expect(thirdPromise).rejects.toThrow();

    first.release();
    const second = await secondPromise;
    second.release();
    expect(capacity.usage().sandboxes).toBe(0);
    expect(capacity.usage().memoryBytes).toBe(0);
  });

  it("borrows, reuses, and shuts down module build sandboxes cleanly", async () => {
    const { driver, sandboxes } = fakeModuleSandboxes();
    const buildRuntime = createBuildRuntime(
      sandboxes,
      emptyCapabilityCatalog()
    );
    const result = await buildRuntime.run({
      moduleId: "mod-build-1",
      progress: () => undefined,
      signal: new AbortController().signal,
      source: {
        "foundry.module.json": "{}",
        "package.json": JSON.stringify({ name: "demo" }),
      },
    });
    expect(result.source["bun.lock"]).toBe("{}");
    expect(result.outputs["packages/app/dist/index.html"]).toBeDefined();
    expect(result.outputs["packages/server/dist/index.js"]).toBeDefined();
    expect(driver.handles).toHaveLength(1);

    await buildRuntime.run({
      moduleId: "mod-build-1",
      progress: () => undefined,
      signal: new AbortController().signal,
      source: {
        "foundry.module.json": "{}",
        "package.json": JSON.stringify({ name: "demo" }),
      },
    });
    expect(driver.handles).toHaveLength(1);

    await sandboxes.shutdown();
    expect(driver.handles[0]?.removed).toBe(true);
  });
});

describe("ModulePower, ModuleSettings, and preflight", () => {
  it("persists on/off power state across restarts and triggers governed stop", async () => {
    const dir = await tempDir("works-power-");
    const file = path.join(dir, "power.json");
    const stopped: string[] = [];
    const power = new ModulePower({ execution: inlineExecution, file });
    power.govern({
      stop: async (moduleId) => {
        stopped.push(moduleId);
      },
    });
    expect((await power.get("mod-1")).on).toBe(true);
    await power.set("mod-1", false);
    expect((await power.get("mod-1")).on).toBe(false);
    expect(stopped).toEqual(["mod-1"]);
    await expect(power.admit("mod-1")).rejects.toThrow("This Module is off.");

    const reopened = new ModulePower({ execution: inlineExecution, file });
    expect((await reopened.get("mod-1")).on).toBe(false);
  });

  it("stops the sandbox even when session stop rejects and reports truthful live sandbox state", async () => {
    const dir = await tempDir("works-power-partial-");
    const file = path.join(dir, "power.json");
    let sandboxStopped = false;
    let sandboxLive = true;
    const power = new ModulePower({ execution: inlineExecution, file });
    power.govern({
      stop: () => Promise.reject(new Error("session stop failed")),
    });
    power.govern({
      live: () => sandboxLive,
      stop: async () => {
        sandboxStopped = true;
      },
    });

    await expect(power.set("mod-2", false)).rejects.toThrow(
      "session stop failed"
    );
    expect(sandboxStopped).toBe(true);
    expect(await power.get("mod-2")).toEqual({
      moduleId: "mod-2",
      on: false,
      sandbox: true,
    });

    sandboxLive = false;
    expect(await power.get("mod-2")).toEqual({
      moduleId: "mod-2",
      on: false,
      sandbox: false,
    });
  });

  it("resolves manifest minimums, user overrides, and refuses requests above host ceiling", async () => {
    const dir = await tempDir("works-settings-");
    const manifest = {
      capabilities: [],
      compatibility: { gateway: "1", runtime: "bun@1" },
      format: "foundry.module-manifest/1",
      persistence: { files: "none" },
      program: { entry: "outputs/program.js" },
      resources: { cpus: 1.5, memoryBytes: 1024 * MIB },
      views: { main: { path: "/" } },
    } as unknown as ModuleVersion["manifest"];
    const settings = new ModuleSettings({
      directory: dir,
      execution: inlineExecution,
      library: { manifest: async () => manifest },
    });

    expect(filesPersistence(manifest)).toBe("none");
    const defaultStrictManifest = {
      capabilities: [],
      compatibility: { gateway: "1", runtime: "bun@1" },
      format: "foundry.module-manifest/1",
      program: { entry: "outputs/program.js" },
      views: { main: { path: "/" } },
    } as unknown as ModuleVersion["manifest"];
    expect(filesPersistence(defaultStrictManifest)).toBe("installation");
    expect(programResources({ manifest }, {})).toEqual({
      cpus: 1.5,
      memoryBytes: 1024 * MIB,
    });

    await settings.set("mod-1", {
      "resources.cpus": 2,
      "resources.memoryBytes": 1536 * MIB,
    });
    const userOverrides = await settings.user("mod-1");
    expect(programResources({ manifest }, userOverrides)).toEqual({
      cpus: 2,
      memoryBytes: 1536 * MIB,
    });

    const huge = {
      ...manifest,
      resources: { cpus: 1, memoryBytes: 64 * 1024 * MIB },
    } as unknown as ModuleVersion["manifest"];
    expect(() => programResources({ manifest: huge }, {})).toThrow(
      ModuleRuntimeError
    );
  });
});

describe("SQLite snapshot/check and proxy hardening", () => {
  it("snapshots a WAL SQLite database cleanly and passes integrity check", async () => {
    const dir = await tempDir("works-sqlite-");
    const source = path.join(dir, "app.db");
    const dest = path.join(dir, "snapshot.db");
    const db = new DatabaseSync(source);
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);");
    db.exec("INSERT INTO notes (body) VALUES ('hello');");
    db.close();

    await snapshotSqlite(source, dest);
    await expect(checkSqlite(dest)).resolves.toBeUndefined();

    const copy = new DatabaseSync(dest, { readOnly: true });
    const row = copy.prepare("SELECT body FROM notes").get() as {
      body: string;
    };
    copy.close();
    expect(row.body).toBe("hello");
  });

  it("restores a healthy backup even when the live data.sqlite is corrupt", async () => {
    const root = await tempDir("works-restore-corrupt-");
    const installationId = installationIdSchema.parse("mod-corrupt");
    const files = createModulePrivateFiles({
      checkDatabase: checkSqlite,
      root,
      snapshotDatabase: snapshotSqlite,
    });
    const prepared = await files.prepare({
      installationId,
      persistence: "installation",
    });
    if (!prepared.hostPath) {
      throw new Error("Expected persistent hostPath");
    }
    const liveDbPath = path.join(prepared.hostPath, "data.sqlite");
    const db = new DatabaseSync(liveDbPath);
    db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT);");
    db.exec("INSERT INTO items (label) VALUES ('saved-before-crash');");
    db.close();

    await files.backup(installationId);
    await writeFile(liveDbPath, "this is not a valid sqlite database");
    await expect(checkSqlite(liveDbPath)).rejects.toThrow();

    await expect(files.restoreBackup(installationId)).resolves.toBe(true);
    await expect(checkSqlite(liveDbPath)).resolves.toBeUndefined();

    const restored = new DatabaseSync(liveDbPath, { readOnly: true });
    const row = restored.prepare("SELECT label FROM items").get() as {
      label: string;
    };
    restored.close();
    expect(row.label).toBe("saved-before-crash");
  });

  it("migrates legacy .data directory cleanly when target data directory is absent", async () => {
    const root = await tempDir("works-legacy-data-");
    const legacyDir = path.join(root, ".data", "mod-legacy");
    const targetDir = moduleFolder(root, "mod-legacy").data;
    await mkdir(legacyDir, { recursive: true });
    await writeFile(path.join(legacyDir, "notes.txt"), "kept data", "utf8");

    await admitModuleData({
      checkDatabase: checkSqlite,
      from: legacyDir,
      to: targetDir,
    });

    expect(await readFile(path.join(targetDir, "notes.txt"), "utf8")).toBe(
      "kept data"
    );
  });

  it("enforces POST body size limit (413) on /_module/ requests", async () => {
    const endpoint = {
      origin: "http://127.0.0.1:3000",
      signal: new AbortController().signal,
      views: [{ id: "main", path: "/" }],
    };
    const proxy = createModuleProxy(
      { endpoint: () => endpoint },
      async () => new Response("ok")
    );
    const response = await proxy(
      new Request("module-app://token/_module/graphql", {
        body: "{}",
        headers: { "content-length": String(10 * 1024 * 1024) },
        method: "POST",
      })
    );
    expect(response.status).toBe(413);
  });

  it("keeps POST /_module/ai/stream SSE and unary POST /_module/agents/run alive past requestTimeoutMs while propagating disconnect and runtime stop", async () => {
    const wait = (ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      });

    // 1. Static GET still enforces the finite requestTimeoutMs
    const staticEndpoint = {
      origin: "http://127.0.0.1:3000",
      signal: new AbortController().signal,
      views: [{ id: "main", path: "/" }],
    };
    let staticAbortReason: unknown;
    const staticProxy = createModuleProxy(
      { endpoint: () => staticEndpoint },
      async (_input, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            staticAbortReason = init.signal?.reason;
            reject(init.signal?.reason ?? new Error("aborted"));
          });
        }),
      { requestTimeoutMs: 40 }
    );
    const timedOut = await staticProxy(
      new Request("module-app://token/view.js")
    );
    expect(timedOut.status, "static GET times out at requestTimeoutMs").toBe(
      502
    );
    expect(
      staticAbortReason instanceof Error ? staticAbortReason.name : "",
      "static GET aborts with TimeoutError"
    ).toBe("TimeoutError");

    // 2. POST /_module/ai/stream with accept: text/event-stream survives past requestTimeoutMs and aborts on runtime stop / client disconnect
    const streamEndpointController = new AbortController();
    const streamEndpoint = {
      origin: "http://127.0.0.1:3000",
      signal: streamEndpointController.signal,
      views: [{ id: "main", path: "/" }],
    };
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let streamUpstreamSignal: AbortSignal | undefined;
    const sseProxy = createModuleProxy(
      { endpoint: () => streamEndpoint },
      async (_input, init) => {
        streamUpstreamSignal = init?.signal ?? undefined;
        await wait(80);
        if (init?.signal?.aborted) {
          throw init.signal.reason ?? new Error("aborted");
        }
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode("data: first\n\n"));
              setTimeout(() => {
                if (!init?.signal?.aborted) {
                  controller.enqueue(encoder.encode("data: second\n\n"));
                }
              }, 80);
            },
          }),
          { headers: { "content-type": "text/event-stream" }, status: 200 }
        );
      },
      { requestTimeoutMs: 40 }
    );

    const sseResponse = await sseProxy(
      new Request("module-app://token/_module/ai/stream", {
        body: JSON.stringify({ prompt: "hello" }),
        headers: {
          accept: "text/event-stream",
          "content-type": "application/json",
        },
        method: "POST",
      })
    );
    expect(sseResponse.status, "POST SSE survives past requestTimeoutMs").toBe(
      200
    );
    const reader = sseResponse.body?.getReader();
    if (!reader) {
      throw new Error("Expected SSE response body");
    }
    const firstChunk = await reader.read();
    expect(decoder.decode(firstChunk.value)).toBe("data: first\n\n");
    const secondChunk = await reader.read();
    expect(
      decoder.decode(secondChunk.value),
      "SSE stream stays alive well past requestTimeoutMs"
    ).toBe("data: second\n\n");
    expect(streamUpstreamSignal?.aborted).toBe(false);

    // Runtime stop aborts the active SSE stream cleanly
    streamEndpointController.abort(new Error("runtime stopped"));
    await expect(reader.read()).rejects.toThrow("Module app stopped serving");
    expect(streamUpstreamSignal?.aborted).toBe(true);

    // Client disconnect aborts a new POST SSE request cleanly
    const disconnectEndpoint = {
      origin: "http://127.0.0.1:3000",
      signal: new AbortController().signal,
      views: [{ id: "main", path: "/" }],
    };
    let disconnectUpstreamSignal: AbortSignal | undefined;
    const disconnectProxy = createModuleProxy(
      { endpoint: () => disconnectEndpoint },
      async (_input, init) => {
        disconnectUpstreamSignal = init?.signal ?? undefined;
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new Error("aborted"));
          });
        });
      },
      { requestTimeoutMs: 40 }
    );
    const clientAbort = new AbortController();
    const pendingSse = disconnectProxy(
      new Request("module-app://token/_module/ai/stream", {
        body: JSON.stringify({ prompt: "disconnect" }),
        headers: { accept: "text/event-stream" },
        method: "POST",
        signal: clientAbort.signal,
      })
    );
    await wait(60);
    expect(
      disconnectUpstreamSignal?.aborted,
      "POST SSE still waiting past requestTimeoutMs before client disconnects"
    ).toBe(false);
    clientAbort.abort();
    expect((await pendingSse).status).toBe(502);
    expect(disconnectUpstreamSignal?.aborted).toBe(true);

    // 3. Unary POST /_module/agents/run survives past requestTimeoutMs (e.g. approval wait) and aborts on disconnect/stop
    const unaryEndpointController = new AbortController();
    const unaryEndpoint = {
      origin: "http://127.0.0.1:3000",
      signal: unaryEndpointController.signal,
      views: [{ id: "main", path: "/" }],
    };
    const unaryOkProxy = createModuleProxy(
      { endpoint: () => unaryEndpoint },
      async (_input, init) => {
        await wait(90);
        if (init?.signal?.aborted) {
          throw init.signal.reason ?? new Error("aborted");
        }
        return Response.json({ execution: "exec-1", status: "queued" });
      },
      { requestTimeoutMs: 40 }
    );

    const unaryOk = await unaryOkProxy(
      new Request("module-app://token/_module/agents/run", {
        body: JSON.stringify({ prompt: "wait for approval", request: "r1" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
    );
    expect(
      unaryOk.status,
      "unary POST /_module/agents/run survives past requestTimeoutMs"
    ).toBe(200);
    expect(await unaryOk.json()).toEqual({
      execution: "exec-1",
      status: "queued",
    });

    let unaryUpstreamSignal: AbortSignal | undefined;
    const unaryHoldProxy = createModuleProxy(
      { endpoint: () => unaryEndpoint },
      async (_input, init) => {
        unaryUpstreamSignal = init?.signal ?? undefined;
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new Error("aborted"));
          });
        });
      },
      { requestTimeoutMs: 40 }
    );

    const unaryClientAbort = new AbortController();
    const unaryDisconnected = unaryHoldProxy(
      new Request("module-app://token/_module/agents/run", {
        body: JSON.stringify({ prompt: "abort client", request: "r2" }),
        method: "POST",
        signal: unaryClientAbort.signal,
      })
    );
    await wait(60);
    expect(unaryUpstreamSignal?.aborted).toBe(false);
    unaryClientAbort.abort();
    expect((await unaryDisconnected).status).toBe(502);
    expect(unaryUpstreamSignal?.aborted).toBe(true);

    const unaryStopped = unaryHoldProxy(
      new Request("module-app://token/_module/agents/run", {
        body: JSON.stringify({ prompt: "stop runtime", request: "r3" }),
        method: "POST",
      })
    );
    await wait(60);
    expect(unaryUpstreamSignal?.aborted).toBe(false);
    unaryEndpointController.abort(new Error("runtime stopped"));
    expect((await unaryStopped).status).toBe(502);
    expect(unaryUpstreamSignal?.aborted).toBe(true);
  });
});
