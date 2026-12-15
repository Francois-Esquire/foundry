import type { ContainerSpecInput } from "@foundry/sandbox";
import type { ContainerStore } from "@foundry/sandbox/store";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import {
  createFakeDriver,
  type FakeDriverOptions,
} from "@foundry/sandbox/testing";
import { describe, expect, it } from "vitest";
import { engine, remaining } from "../helpers/containers";
import { RecordingStore } from "../helpers/recording-store";

const SPEC: ContainerSpecInput = {
  expose: [{ port: 3000 }],
  image: "docker.io/oven/bun:1",
};
const ALPINE = "docker.io/library/alpine:3";

const open: () => Promise<ContainerStore> = () =>
  Promise.resolve(new MemoryContainerStore());

async function fixture(options: FakeDriverOptions = {}) {
  const runtime = createFakeDriver(options);
  const store = new RecordingStore(await open());
  return { containers: engine(store, runtime), runtime, store };
}

async function gatedBoot() {
  const { containers, runtime, store } = await fixture();
  const create = runtime.create.bind(runtime);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  runtime.create = async (request) => {
    entered.resolve();
    await resume.promise;
    return await create(request);
  };
  const started = containers.start(SPEC);
  await entered.promise;
  const [row] = await containers.list();
  if (row === undefined) {
    throw new Error("expected an inserted row");
  }
  return {
    containers,
    id: row.id,
    resume: resume.resolve,
    runtime,
    started,
    store,
  };
}

describe("a commit that fails after a boot", () => {
  const recordsRunning = (write: {
    putContainers?: readonly { status: string }[];
  }) => (write.putContainers ?? []).some((row) => row.status === "running");

  it("removes the VM that start, open or restart booted, and boots anew on the next attempt", async () => {
    const store = new RecordingStore(new MemoryContainerStore());
    const runtime = createFakeDriver();
    const containers = engine(store, runtime);
    store.refuse(recordsRunning);
    await expect(containers.start(SPEC), "start").rejects.toThrow(
      "commit refused"
    );
    const [failed] = await store.list();
    expect([failed?.status, remaining(runtime)], "start left nothing").toEqual([
      "failed",
      [],
    ]);
    store.refuse(undefined);
    const first = await containers.start(SPEC);
    await first.close();
    store.refuse(recordsRunning);
    await expect(containers.open(first.id), "open").rejects.toThrow(
      "commit refused"
    );
    expect(
      [(await store.get(first.id))?.nativeId, remaining(runtime)],
      "open left nothing"
    ).toEqual([`${first.id}-2`, []]);
    store.refuse(undefined);
    const again = await containers.open(first.id);
    expect(remaining(runtime), "the next open").toEqual([`${first.id}-3`]);
    store.refuse(recordsRunning);
    await expect(containers.restart(first.id), "restart").rejects.toThrow(
      "commit refused"
    );
    expect(
      [(await store.get(first.id))?.status, remaining(runtime)],
      "restart left nothing"
    ).toEqual(["failed", []]);
    store.refuse(undefined);
    await again.close();
    expect(await containers.sweep(), "nothing to sweep").toEqual([]);
    await containers.shutdown();
  });

  it("keeps a VM it could not remove for a later sweep or shutdown, which retry until it goes", async () => {
    const failRemove: string[] = [];
    const runtime = createFakeDriver({ inventory: { failRemove } });
    const create = runtime.create.bind(runtime);
    let stubborn = 1;
    runtime.create = async (request) => {
      const instance = await create(request);
      if (stubborn > 0) {
        stubborn -= 1;
        instance.remove = () => Promise.reject(new Error("remove failed"));
      }
      return instance;
    };
    const store = new RecordingStore(new MemoryContainerStore());
    const containers = engine(store, runtime);
    store.refuse((write) =>
      (write.putContainers ?? []).some((row) => row.status === "running")
    );
    await expect(containers.start(SPEC)).rejects.toThrow("commit refused");
    const [name] = remaining(runtime);
    store.refuse(undefined);
    failRemove.push(name ?? "");
    await expect(containers.shutdown(), "will not go").rejects.toThrow(
      "could not remove"
    );
    expect(remaining(runtime), "kept").toEqual([name]);
    failRemove.length = 0;
    await containers.shutdown();
    expect(remaining(runtime), "removed when called again").toEqual([]);
  });

  it("keeps a VM abandoned while a sweep reads the inventory for the next sweep or shutdown", async () => {
    const store = new RecordingStore(new MemoryContainerStore());
    const runtime = createFakeDriver();
    const create = runtime.create.bind(runtime);
    runtime.create = async (request) => {
      const instance = await create(request);
      instance.remove = () => Promise.reject(new Error("remove failed"));
      return instance;
    };
    const list = runtime.listResources?.bind(runtime);
    const read = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let gated = true;
    runtime.listResources = async (query) => {
      const page = await (list?.(query) ?? Promise.resolve({ resources: [] }));
      if (gated) {
        gated = false;
        read.resolve();
        await resume.promise;
      }
      return page;
    };
    const containers = engine(store, runtime);
    const sweeping = containers.sweep();
    await read.promise;
    store.refuse((write) =>
      (write.putContainers ?? []).some((row) => row.status === "running")
    );
    await expect(containers.start(SPEC)).rejects.toThrow("commit refused");
    const [name] = remaining(runtime);
    resume.resolve();
    expect(await sweeping, "not seen by that sweep").toEqual([]);
    store.refuse(undefined);
    expect(remaining(runtime), "not forgotten").toEqual([name]);
    await containers.shutdown();
    expect(remaining(runtime), "removed at shutdown").toEqual([]);
  });
});

describe("a boot that goes wrong", () => {
  it("keeps a VM whose guest setup failed and could not be removed, and keeps nothing otherwise", async () => {
    for (const cleanupFails of [true, false]) {
      const runtime = createFakeDriver();
      const create = runtime.create.bind(runtime);
      runtime.create = async (request) => {
        const instance = await create(request);
        instance.ensureDirectory = () =>
          Promise.reject(new Error("guest setup failed"));
        if (cleanupFails) {
          instance.remove = () => Promise.reject(new Error("remove failed"));
        }
        return instance;
      };
      if (!cleanupFails) {
        runtime.listResources = () =>
          Promise.reject(new Error("inventory read"));
      }
      const containers = engine(new MemoryContainerStore(), runtime);
      await expect(containers.start(SPEC), "setup").rejects.toThrow(
        "guest setup failed"
      );
      const [row] = await containers.list();
      expect(row?.status, "failed").toBe("failed");
      expect(remaining(runtime), `cleanup fails: ${cleanupFails}`).toEqual(
        cleanupFails ? [`${row?.id}-1`] : []
      );
      if (cleanupFails) {
        expect(await containers.sweep(), "swept").toEqual([`${row?.id}-1`]);
      }
      await containers.shutdown();
    }
  });

  it("keeps nothing when no VM exists, so shutdown reads no inventory; the failed row can be stopped and deleted", async () => {
    const runtime = createFakeDriver();
    runtime.create = () => Promise.reject(new Error("no hypervisor"));
    runtime.listResources = () => Promise.reject(new Error("inventory read"));
    const containers = engine(new MemoryContainerStore(), runtime);
    await expect(containers.start(SPEC)).rejects.toThrow("no hypervisor");
    await containers.shutdown();

    const later = createFakeDriver();
    const create = later.create.bind(later);
    const nextBoot: { refuses: boolean } = { refuses: true };
    later.create = (request) =>
      nextBoot.refuses ? Promise.reject(new Error("no boot")) : create(request);
    const next = engine(new MemoryContainerStore(), later);
    await expect(next.start(SPEC)).rejects.toThrow("no boot");
    nextBoot.refuses = false;
    const [row] = await next.list();
    await next.stop(row?.id ?? "");
    await next.delete(row?.id ?? "");
    expect(await next.list(), "forgotten").toEqual([]);
    await next.shutdown();
  });

  it("marks the row failed, evicts it and keeps the VM to retry when a restart's old VM will not go", async () => {
    const { containers, runtime, store } = await fixture();
    const handle = await containers.start(SPEC);
    const [old] = runtime.handles;
    if (old !== undefined) {
      old.remove = () => Promise.reject(new Error("stuck"));
    }
    await expect(containers.restart(handle.id), "restart").rejects.toThrow(
      "stuck"
    );
    expect((await store.get(handle.id))?.status, "failed").toBe("failed");
    expect(runtime.handles, "no new VM").toHaveLength(1);
    expect(await containers.sweep(), "swept").toEqual([`${handle.id}-1`]);
    expect((await containers.open(handle.id)).row.nativeId, "reopens").toBe(
      `${handle.id}-2`
    );
    await containers.shutdown();
  });
});

describe("a first boot in flight", () => {
  it.each(["stop", "delete"] as const)(
    "refuses %s during a first boot",
    async (method) => {
      const { containers, id, resume, runtime, started } = await gatedBoot();
      await expect(containers[method](id), method).rejects.toThrow("is live");
      resume();
      await expect(started, "boots anyway").resolves.toMatchObject({ id });
      expect(remaining(runtime), "running").toEqual([`${id}-1`]);
      await containers.shutdown();
    }
  );

  it("joins the boot on open, passes over it on recover, and only records the next spec on restart", async () => {
    const { containers, id, resume, runtime, started } = await gatedBoot();
    const opened = containers.open(id);
    expect(await containers.recover(() => true), "passed over").toMatchObject({
      kept: [],
      removed: [],
    });
    await containers.restart(id, { ...SPEC, image: ALPINE });
    resume();
    const [first, second] = await Promise.all([started, opened]);
    expect([second.id, runtime.handles.length], "joined").toEqual([
      first.id,
      1,
    ]);
    expect(runtime.handles[0]?.spec.image, "booted the first spec").toBe(
      SPEC.image
    );
    expect(
      JSON.parse((await containers.get(id))?.spec ?? "").image,
      "the next spec recorded"
    ).toBe(ALPINE);
    await first.close();
    expect(runtime.handles[0]?.removed, "kept for the other handle").toBe(
      false
    );
    await second.close();
    await containers.shutdown();
  });

  it("waits for the boot at shutdown, from before its row is written", async () => {
    const store = new RecordingStore(new MemoryContainerStore());
    const runtime = createFakeDriver();
    const containers = engine(store, runtime);
    const insert = store.hold(
      (write) => write.events?.[0]?.type === "sandbox.created"
    );
    const started = containers.start(SPEC);
    await insert.caught;
    const stopped = containers.shutdown();
    insert.release();
    await expect(started, "rejected after shutdown").rejects.toMatchObject({
      code: "invalid_transition",
    });
    await stopped;
    expect(
      runtime.handles.map((each) => each.removed),
      "stopped"
    ).toEqual([true]);
    expect(
      (await store.list()).map((row) => row.status),
      "recorded stopped"
    ).toEqual(["stopped"]);
  });
});
