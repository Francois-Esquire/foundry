import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { runtimeInstanceIdSchema } from "@foundry/modules";
import { describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { ExecutionAudit } from "~/main/execution/audit";
import { executionCapabilities } from "~/main/execution/capabilities";
import { ModuleWorkflows } from "~/main/execution/module-workflows";
import { WorkflowRegistry } from "~/main/execution/workflows";
import { modulePersistence } from "~/main/modules/artifact-store";
import { createModuleLibrary } from "~/main/modules/library";
import { ensureModuleInstallation } from "~/main/modules/runtime/installation";
import { applyAuditEvent } from "~/shared/audit";
import { startTestExecution } from "../helpers/execution";
import { publishStrict } from "../helpers/module-build";
import { unrecordedSaves } from "../helpers/source-saves";

async function tempDir(prefix: string) {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  onTestFinished(() =>
    rm(directory, { force: true, maxRetries: 5, recursive: true })
  );
  return directory;
}

describe("Marbles execution engine, FIFO pools, workflows, and audit", () => {
  it("serializes per-module FIFO pools while letting system and other modules run concurrently", async () => {
    const execution = await startTestExecution();
    const order: string[] = [];
    const gate = Promise.withResolvers<void>();
    const startedFirst = Promise.withResolvers<void>();

    const first = execution.dispatch(
      "works.test.first",
      {
        correlation: { moduleId: "mod-a" },
        queue: { kind: "workflows", moduleId: "mod-a" },
      },
      async () => {
        order.push("a-1:start");
        startedFirst.resolve();
        await gate.promise;
        order.push("a-1:end");
        return "first";
      }
    );

    await startedFirst.promise;

    const secondSameModule = execution.dispatch(
      "works.test.second",
      {
        correlation: { moduleId: "mod-a" },
        queue: { kind: "workflows", moduleId: "mod-a" },
      },
      async () => {
        order.push("a-2:start");
        return "second";
      }
    );

    const otherModule = execution.dispatch(
      "works.test.other",
      {
        correlation: { moduleId: "mod-b" },
        queue: { kind: "workflows", moduleId: "mod-b" },
      },
      async () => {
        order.push("b-1");
        return "other";
      }
    );

    const systemWork = execution.dispatch("works.test.system", {}, async () => {
      order.push("sys-1");
      return "sys";
    });

    // Other module and system finish while mod-a's second task waits in FIFO order.
    await expect(otherModule).resolves.toBe("other");
    await expect(systemWork).resolves.toBe("sys");
    expect(order).not.toContain("a-2:start");

    gate.resolve();
    await expect(first).resolves.toBe("first");
    await expect(secondSameModule).resolves.toBe("second");
    expect(order.indexOf("a-1:end")).toBeLessThan(order.indexOf("a-2:start"));
  });

  it("runs host-registered workflows with idempotent receipts, progress streaming, and cancellation", async () => {
    const root = await tempDir("works-workflows-");
    const hold = Promise.withResolvers<void>();
    const holdStarted = Promise.withResolvers<void>();
    const registry = new WorkflowRegistry([
      {
        description: "Counts up",
        id: "works.test.counter",
        input: z.object({ total: z.number().int().min(1) }).strict(),
        async run({ total }, { progress }) {
          for (let tick = 1; tick <= total; tick += 1) {
            progress({ count: total, tick });
          }
          return { done: total };
        },
        version: 1,
      },
      {
        description: "Waits until aborted",
        id: "works.test.hold",
        input: z.object({}).strict(),
        async run(_input, { signal }) {
          holdStarted.resolve();
          await new Promise<void>((resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
            hold.promise.then(resolve, reject);
          });
          return { released: true };
        },
        version: 1,
      },
    ]);

    const execution = await startTestExecution({
      directory: path.join(root, "execution"),
      workflows: registry,
    });
    const store = new MemoryArtifactStore();
    const persistence = modulePersistence(store);
    const library = createModuleLibrary(store, { saves: unrecordedSaves });
    const created = await library.create("Workflow caller");
    const version = await publishStrict(library, created.id, "0.1.0", {
      capabilities: [
        {
          alias: "start",
          capability: "works.execution.start",
          reason: "Start workflows",
          version: 1,
        },
        {
          alias: "watch",
          capability: "works.execution.watch",
          reason: "Watch workflows",
          version: 1,
        },
        {
          alias: "cancel",
          capability: "works.execution.cancel",
          reason: "Cancel workflows",
          version: 1,
        },
      ],
    });
    const installation = await ensureModuleInstallation(
      persistence.modules,
      version,
      new Date()
    );

    const workflows = new ModuleWorkflows({
      execution,
      models: {
        route: () => {
          throw new Error("No models");
        },
      },
      registry,
    });
    const owner = {
      contentId: version.contentId,
      generation: 1,
      installationId: installation.id,
      moduleId: version.moduleId,
      runtimeInstanceId: runtimeInstanceIdSchema.parse("runtime-1"),
    };

    // Start with receipt -> idempotent replay returns same execution id.
    const started = await workflows.start(owner, {
      input: { total: 2 },
      request: "req-1",
      version: 1,
      workflow: "works.test.counter",
    });
    const replay = await workflows.start(owner, {
      input: { total: 2 },
      request: "req-1",
      version: 1,
      workflow: "works.test.counter",
    });
    expect(replay.execution).toBe(started.execution);

    // Reusing the same receipt with different input is rejected.
    await expect(
      workflows.start(owner, {
        input: { total: 3 },
        request: "req-1",
        version: 1,
        workflow: "works.test.counter",
      })
    ).rejects.toThrow();

    // Watch until settled.
    const updates = await Array.fromAsync(
      workflows.watch(owner, started.execution, new AbortController().signal)
    );
    expect(updates.at(-1)).toMatchObject({
      output: { done: 2 },
      status: "complete",
    });

    // Start a long-running workflow and cancel it.
    const held = await workflows.start(owner, {
      input: {},
      request: "req-hold",
      version: 1,
      workflow: "works.test.hold",
    });
    await holdStarted.promise;
    const cancelled = await workflows.cancel(owner, held.execution);
    expect(["cancelled", "running"]).toContain(cancelled.status);

    // Verify executionCapabilities builds all three capability providers.
    const caps = executionCapabilities(
      { modules: persistence.modules, workflows },
      registry
    );
    expect(caps.map((cap) => cap.capability)).toEqual([
      "works.execution.start",
      "works.execution.watch",
      "works.execution.cancel",
    ]);
  });

  it("streams live execution audit snapshots and run updates", async () => {
    const execution = await startTestExecution();
    const audit = new ExecutionAudit({ runs: execution.runs });
    const abort = new AbortController();
    const stream = await audit.watch(abort.signal);

    const first = await stream.next();
    expect(first.done).toBe(false);
    expect(first.value?.type).toBe("snapshot");
    let state = first.value ? applyAuditEvent(null, first.value) : null;

    await execution.dispatch(
      "works.module.save",
      { correlation: { moduleId: "mod-audit" } },
      async () => "ok"
    );

    let sawComplete = false;
    while (!sawComplete) {
      const next = await stream.next();
      if (next.done) {
        break;
      }
      state = applyAuditEvent(state, next.value);
      for (const run of state.runs.values()) {
        if (run.name === "works.module.save" && run.status === "complete") {
          sawComplete = true;
        }
      }
    }
    expect(sawComplete).toBe(true);
    abort.abort();
    await stream.return();
  });
});
