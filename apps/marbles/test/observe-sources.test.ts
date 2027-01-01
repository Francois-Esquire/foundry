import { basename } from "node:path";
import { Sessions } from "@foundry/agents/session";
import { Artifacts } from "@foundry/artifacts";
import { createContainers } from "@foundry/sandbox/node";
import { createFakeDriver } from "@foundry/sandbox/testing";
import { Tasks } from "@foundry/tasks";
import type { WorkspaceId } from "@foundry/workspaces";
import { WorkspaceCatalog } from "@foundry/workspaces";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Catalog } from "~/authoring/catalog";
import { createEngine } from "~/create";
import { DatabaseRunStore } from "~/database/runs";
import { DatabaseSessionStore } from "~/database/sessions";
import { workspaceStores } from "~/database/stores";
import { DELIVERY_POLL_MS, Delivery } from "~/lib/events";
import type { DeliveredEvent, Source } from "~/lib/events/source";
import {
  ARTIFACTS,
  RUNS,
  SANDBOXES,
  SESSIONS,
  TASKS,
  WORKSPACES,
} from "~/lib/events/source";
import { readRun } from "~/lib/runs/records";
import { putRun } from "./helpers/queue-runs";
import type { TestMachine } from "./helpers/records";
import { testMachine } from "./helpers/records";

let machine: TestMachine;

beforeAll(async () => {
  machine = await testMachine();
});

afterAll(() => {
  machine.close();
});

const SOURCES: readonly (readonly [string, Source])[] = [
  ["artifacts", ARTIFACTS],
  ["runs", RUNS],
  ["sandboxes", SANDBOXES],
  ["sessions", SESSIONS],
  ["tasks", TASKS],
  ["workspaces", WORKSPACES],
];

describe("observing every source", () => {
  it("hands each observer the events its source built, attaches signal, and deletes records once accepted", async () => {
    const state = machine.workspace();
    const scope = basename(state);
    const records = machine.records(state);
    const { changes } = records;
    const { database } = machine.database;
    const stores = workspaceStores(database, scope, { changes });
    const sessionStore = new DatabaseSessionStore({
      changes,
      database,
      scope,
    });
    const runStore = new DatabaseRunStore({ changes, database, scope });

    const seen = new Map<string, string[]>();
    const delivered = new Map<string, DeliveredEvent[]>();
    const delivery = new Delivery({ print: () => undefined, records });
    for (const [key, source] of SOURCES) {
      seen.set(key, []);
      delivered.set(key, []);
      delivery.observe(
        source,
        (event: DeliveredEvent) => {
          seen.get(key)?.push(event.type);
          delivered.get(key)?.push(event);
        },
        { name: `every-${key}` }
      );
    }
    const unwatch = records.watch(() => delivery.wake());
    await delivery.start();

    await new Tasks({ store: records.taskStore }).create({ title: "Task" });
    const artifacts = new Artifacts({ store: stores.artifacts });
    await artifacts.create({
      entries: { "a.md": { bytes: "# A" } },
      name: "Notes",
      type: "text/markdown",
    });
    const containers = createContainers({
      driver: createFakeDriver() as never,
      instanceLabel: "marbles-test",
      store: stores.containers,
    });
    const sandbox = await containers.start({
      image: "docker.io/oven/bun:1",
    });
    await sandbox.close();
    await containers.shutdown();
    await new Sessions({ store: sessionStore }).createSession({ id: "s1" });
    await putRun(
      await runStore.open(() => undefined),
      "rn-observed",
      "running",
      { step: "s" }
    );
    const now = Date.now();
    await new WorkspaceCatalog(stores.workspaces, () => undefined).create({
      entries: [],
      workspace: {
        createdAt: now,
        id: crypto.randomUUID() as WorkspaceId,
        lastReconciledAt: now,
        name: "alpha",
        revision: 1,
        source: { kind: "host", path: "/src/alpha", sourceId: null },
        updatedAt: now,
      },
    });

    const expected = {
      artifacts: expect.arrayContaining(["artifact.created"]),
      runs: ["run.queued", "run.started"],
      sandboxes: expect.arrayContaining(["sandbox.created"]),
      sessions: ["session.created"],
      tasks: ["tasks.changed"],
      workspaces: ["workspace.created"],
    };
    await vi.waitFor(() => expect(Object.fromEntries(seen)).toEqual(expected), {
      timeout: DELIVERY_POLL_MS * 5,
    });
    await delivery.idle();
    unwatch();
    await delivery.stop();

    for (const [key] of SOURCES) {
      const events = delivered.get(key) ?? [];
      expect(events.length, key).toBeGreaterThan(0);
      for (const event of events) {
        expect(event.id.length, key).toBeGreaterThan(0);
        expect(Number.isNaN(Date.parse(event.timestamp)), key).toBe(false);
        expect(event.scope, key).toBe(scope);
        expect(event.signal, key).toBeInstanceOf(AbortSignal);
        expect("workspace" in event, key).toBe(false);
        expect("id" in event.data, key).toBe(false);
        expect("at" in event.data, key).toBe(false);
        expect("type" in event.data, key).toBe(false);
      }
    }
    expect(await machine.deliveries(state)).toEqual([]);
    expect((await records.deliveries.observers()).map((o) => o.name)).toEqual(
      SOURCES.map(([key]) => `every-${key}`)
    );
    await records.close();
    await runStore.close();
  });
});

describe("an engine that does not record a source", () => {
  it("says at build which observers it hands nothing", async () => {
    const catalog = new Catalog();
    catalog.observe({
      handler: () => undefined,
      name: "notes",
      source: ARTIFACTS,
    });
    catalog.observe({ handler: () => undefined, name: "todo", source: TASKS });
    const lines: string[] = [];
    const engine = createEngine({
      artifacts: machine.root,
      catalog,
      marblesDir: machine.root,
      print: (line) => lines.push(line),
      providers: [],
      root: machine.root,
      workspaceId: "dry",
    });
    await engine.dispose();
    expect(lines.filter((line) => line.startsWith("[observe]"))).toEqual([
      "[observe] notes (artifacts) receives nothing here: this engine keeps its artifacts without recording their changes",
    ]);
  }, 30_000);
});

describe("a Run commit its recording refuses", () => {
  it("records no delivery: the refusal rolls the events back with the change", async () => {
    const state = machine.workspace();
    const scope = basename(state);
    const records = machine.records(state);
    await records.claimDelivery();
    await records.deliveries.syncObservers(
      [{ name: "runs-watch", source: "runs", types: null }],
      Date.now()
    );
    const { database } = machine.database;
    const owner = new DatabaseRunStore({ database, scope });
    const other = new DatabaseRunStore({ database, scope });
    const owned = await owner.open(() => undefined);
    const run = { id: "rn-refused" } as const;
    await putRun(owned, run.id, undefined, { step: "s" });
    const before = await machine.deliveries(state);
    expect(before.map((delivery) => delivery.event.type)).toEqual([
      "run.queued",
    ]);

    const elsewhere = await other.open(() => ({
      ledger: { cost: Number.NaN },
      session: { id: "run-session" },
    }));
    await expect(putRun(elsewhere, run.id, "running")).rejects.toThrow();

    expect(await machine.deliveries(state)).toEqual(before);
    expect((await readRun(owned, run.id))?.status).toBe("queued");
    await records.close();
    await owner.close();
    await other.close();
  });
});

describe("a commit carrying more events than one statement can bind", () => {
  it("records every delivery in the commit's own transaction", async () => {
    const state = machine.workspace();
    const scope = basename(state);
    const records = machine.records(state);
    await records.claimDelivery();
    await records.deliveries.syncObservers(
      [{ name: "art-watch", source: "artifacts", types: null }],
      Date.now()
    );
    const { artifacts } = workspaceStores(machine.database.database, scope, {
      changes: records.changes,
    });
    const manager = new Artifacts({ store: artifacts });
    const { id } = await manager.create({
      entries: { "a.md": { bytes: "# A" } },
      name: "Renamed",
      type: "text/markdown",
    });
    const before = (await machine.deliveries(state, "artifacts")).length;
    const renames = 5000;
    await manager.transaction(async (artifact) => {
      for (let index = 0; index < renames; index += 1) {
        await artifact.rename(id, `name ${String(index)}`);
      }
    });

    const recorded = await machine.deliveries(state, "artifacts");
    expect(recorded.length - before).toBeGreaterThanOrEqual(renames);
    expect((await manager.get(id))?.name).toBe(`name ${String(renames - 1)}`);
    await records.close();
  }, 60_000);
});
