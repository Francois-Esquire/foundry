import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Tasks } from "@foundry/tasks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Catalog } from "~/authoring/catalog";
import { createEngine } from "~/create";
import { fileIdentity, queuedFiles } from "~/database/client";
import { openWorkspaceRecords } from "~/database/managed";
import { Engine } from "~/entries/engine";
import { Engine as PortableEngine } from "~/lib/engine";
import { MemoryWorkspaceRecords } from "~/lib/events/records";
import { Engine as LibEntryEngine } from "~/lib/index";
import { databasePath, settingsPath } from "~/paths";
import { claimProcess, readProcess } from "~/process/instance";
import { providerStoreAt } from "~/storage/providers";
import { saveSettings } from "~/storage/settings";
import { workspaceStorage } from "~/storage/workspace";
import { testInstances } from "./helpers/engine";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "marbles-entry-"));
  roots.push(root);
  return root;
}

function published(
  state: string | undefined,
  workspaceId: string,
  extra: Partial<ConstructorParameters<typeof Engine>[0]> = {}
): Engine {
  const root = extra.root ?? scratch();
  return new Engine({
    ...testInstances({ root }),
    root,
    workspaceId,
    ...(state === undefined ? {} : { dataDir: state }),
    ...extra,
  });
}

async function across(
  make: () => Engine
): Promise<{ readonly id: string; readonly read: string | undefined }> {
  const first = make();
  const { id } = await new Tasks({ store: first.taskStore }).create({
    title: "Kept",
  });
  await first.dispose();
  const second = make();
  try {
    const read = (await new Tasks({ store: second.taskStore }).get(id))?.title;
    return { id, read };
  } finally {
    await second.dispose();
  }
}

describe("the published Engine", () => {
  it("keeps the tasks of an engine given a state dir of its own in that dir's database", async () => {
    const state = join(scratch(), "app-state");
    const { read } = await across(() => published(state, "my-app"));
    expect(read).toBe("Kept");
    expect(existsSync(databasePath(state))).toBe(true);
  });

  it("keeps the tasks of an engine over a Marbles workspace dir in its state root's database, the CLI's", async () => {
    const base = scratch();
    const stateRoot = join(base, "marbles");
    const workspacesDir = join(base, "workspaces");
    const workspace = workspaceStorage(workspacesDir, scratch());
    mkdirSync(workspace.dir, { recursive: true });
    const { read } = await across(() =>
      published(workspace.dir, workspace.id, { root: workspace.root })
    );
    expect(read).toBe("Kept");
    expect(existsSync(databasePath(stateRoot))).toBe(true);
    expect(existsSync(databasePath(workspace.dir))).toBe(false);
  });

  it("saves an embedded workspace run's transcript beside the shared database", async () => {
    const base = scratch();
    const stateRoot = join(base, "marbles");
    const workspacesDir = join(base, "workspaces");
    const workspace = workspaceStorage(workspacesDir, scratch());
    const engine = published(workspace.dir, workspace.id, {
      root: workspace.root,
    });
    try {
      engine.define({ fn: () => "hello", kind: "step", name: "greet" });
      await engine.start();
      const run = await engine.launch("greet", {});
      expect(await run.result).toBe("hello");
      expect(existsSync(join(stateRoot, "output", `${run.id}.jsonl`))).toBe(
        true
      );
      expect(existsSync(join(workspace.dir, "output"))).toBe(false);
    } finally {
      await engine.dispose();
    }
  });

  it("extends the portable lib Engine", async () => {
    expect(LibEntryEngine).toBe(PortableEngine);
    const state = join(scratch(), "lib-state");
    const make = () => {
      const root = scratch();
      return new Engine({
        ...testInstances({ root }),
        dataDir: state,
        root,
        workspaceId: "lib-app",
      });
    };
    expect((await across(make)).read).toBe("Kept");
  });

  it("keeps Node-only stores off the portable lib entry", async () => {
    const lib: Record<string, unknown> = await import("~/lib/index");
    expect(Object.keys(lib)).not.toContain("DatabaseProviderStore");
    expect(Object.keys(lib)).not.toContain("FileRunOutputSink");
    const state = join(scratch(), "provider-state");
    await providerStoreAt(state).update(undefined, () => ({
      machine: { providers: [], version: 1 },
    }));
    expect((await providerStoreAt(state).read()).machine).toEqual({
      providers: [],
      version: 1,
    });
  });

  it("closes the database it opened when it is disposed", async () => {
    const state = join(scratch(), "closing");
    const engine = published(state, "closing");
    await new Tasks({ store: engine.taskStore }).create({ title: "Open" });
    const identity = fileIdentity(databasePath(state));
    expect(queuedFiles()).toContain(identity);
    await engine.dispose();
    expect(queuedFiles()).not.toContain(identity);
  });

  it("keeps its own database for a state dir merely named like its workspace id", async () => {
    const state = join(scratch(), "same-name");
    const { read } = await across(() => published(state, "same-name"));
    expect(read).toBe("Kept");
    expect(existsSync(databasePath(state))).toBe(true);
  });

  it("keeps tasks in memory when told to, or with no state", async () => {
    const state = join(scratch(), "memory");
    expect(
      (
        await across(() =>
          published(state, "memory", {
            records: new MemoryWorkspaceRecords({ scope: "memory" }),
          })
        )
      ).read
    ).toBeUndefined();
    expect(existsSync(databasePath(state))).toBe(false);
    expect(
      (await across(() => published(undefined, "none"))).read
    ).toBeUndefined();
  });

  it("takes the records a host opens for a state root and workspace id", async () => {
    const stateRoot = join(scratch(), "host-root");
    const make = () =>
      published(undefined, "hosted", {
        records: openWorkspaceRecords({
          marblesDir: stateRoot,
          workspaceId: "hosted",
        }),
      });
    expect((await across(make)).read).toBe("Kept");
    expect(existsSync(databasePath(stateRoot))).toBe(true);
  });

  it("keeps its tasks while the host holds its state dir's claim, as the docs say to", async () => {
    const state = join(scratch(), "claimed");
    const claim = claimProcess(state, { config: null, host: "worker" });
    try {
      const started = Date.now();
      const { read } = await across(() => published(state, "claimed"));
      expect(read).toBe("Kept");
      expect(Date.now() - started).toBeLessThan(4000);
      expect(readProcess(state)?.pid).toBe(process.pid);
    } finally {
      claim.release();
    }
  });

  it("is the class a hosted workspace's engine is built from", async () => {
    const engine = createEngine({
      catalog: new Catalog(),
      print: () => undefined,
      root: scratch(),
      workspaceId: "hosted-class",
    });
    try {
      expect(engine).toBeInstanceOf(Engine);
      expect(engine).toBeInstanceOf(LibEntryEngine);
    } finally {
      await engine.dispose();
    }
  });

  it("keeps and disposes the default price feed when options explicitly pass priceFeed: undefined", async () => {
    const seenUrls: string[] = [];
    const seenSignals: AbortSignal[] = [];
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input, init) => {
        seenUrls.push(String(input));
        const signal = init?.signal ?? undefined;
        if (signal) {
          seenSignals.push(signal);
        }
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      });
    try {
      const engine = published(undefined, "explicit-undefined-price-feed", {
        environment: {
          FOUNDRY_MODELS_DEV_URL: "https://prices.test/api.json",
        },
        priceFeed: undefined,
      });
      await vi.waitFor(() =>
        expect(seenUrls).toContain("https://prices.test/api.json")
      );
      expect(seenSignals).toHaveLength(1);
      expect(seenSignals[0]?.aborted).toBe(false);
      await engine.dispose();
      expect(seenSignals[0]?.aborted).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("gates default providerUsage fail-closed against settings for both state-backed and stateless engines", async () => {
    const foundryHome = join(scratch(), "foundry-home");
    const machineState = join(foundryHome, "marbles");
    mkdirSync(machineState, { recursive: true });
    saveSettings(settingsPath(machineState), { usageAccess: false });

    const stateRoot = join(scratch(), "ws-state-root");
    mkdirSync(stateRoot, { recursive: true });
    saveSettings(settingsPath(stateRoot), { usageAccess: false });
    const ws = workspaceStorage(stateRoot, scratch());
    mkdirSync(ws.dir, { recursive: true });

    const limitsSpy = vi.fn(async () => ({ limits: [] }));
    const historySpy = vi.fn(async () => undefined);
    const probeAccount = {
      history: historySpy,
      limits: limitsSpy,
      name: "probe",
    };

    const withState = published(ws.dir, ws.id, { root: ws.root });
    const stateless = published(undefined, "stateless", {
      environment: { FOUNDRY_ROOT: foundryHome },
    });
    try {
      for (const engine of [withState, stateless]) {
        engine.providerUsage.add(probeAccount);
        const snapshot = await engine.providerUsage.query("probe");
        expect(snapshot.unsupported).toContain("disabled");
      }
      expect(limitsSpy).not.toHaveBeenCalled();
      expect(historySpy).not.toHaveBeenCalled();
    } finally {
      await withState.dispose();
      await stateless.dispose();
    }
  });
});
