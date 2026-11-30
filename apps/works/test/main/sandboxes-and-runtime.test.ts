import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ModuleVersion } from "@foundry/modules";
import { describe, expect, it, onTestFinished } from "vitest";
import { createBuildRuntime } from "~/main/modules/builds/runtime";
import { ModulePower } from "~/main/modules/power";
import { ModuleRuntimeError } from "~/main/modules/runtime/controller";
import { programResources } from "~/main/modules/runtime/preflight";
import { filesPersistence } from "~/main/modules/runtime/private-files";
import { createModuleProxy } from "~/main/modules/runtime/proxy";
import { checkSqlite, snapshotSqlite } from "~/main/modules/runtime/sqlite";
import { SandboxCapacity } from "~/main/modules/sandboxes/capacity";
import { ModuleSettings } from "~/main/modules/settings";
import { inlineExecution } from "../helpers/inline-execution";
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

    // Abort while waiting rejects immediately without leaking budget.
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
    const buildRuntime = createBuildRuntime(sandboxes);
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

    // Second borrow for same module reuses the warm container.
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

    // Refuses manifest exceeding host ceiling.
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
});
