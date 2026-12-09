import {
  CONTAINER_ENVIRONMENT_ID_LABEL,
  CONTAINER_ID_LABEL,
  CONTAINER_INSTANCE_LABEL,
  CONTAINER_MANAGED_BY_LABEL,
  CONTAINER_MANAGED_BY_VALUE,
  CONTAINER_STORE_LABEL,
  type ContainerSpec,
  type ContainerSpecInput,
  createContainers,
} from "@foundry/sandbox";
import type { ContainerStore } from "@foundry/sandbox/store";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import {
  createCloudFakeDriver,
  createFakeDriver,
  type FakeDriver,
  type FakeDriverOptions,
} from "@foundry/sandbox/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  byName,
  containerStores,
  engine,
  relabel,
  remaining,
} from "../helpers/containers";
import { RecordingStore } from "../helpers/recording-store";
import { libsqlDatabases } from "../helpers/sqlite";

const memory = libsqlDatabases("memory");
const files = libsqlDatabases("file");

const STORES = containerStores(memory, files);

const SPEC: ContainerSpecInput = {
  expose: [{ port: 3000 }],
  image: "docker.io/oven/bun:1",
};

let open: () => Promise<ContainerStore> = () =>
  Promise.resolve(new MemoryContainerStore());

async function fixture(options: FakeDriverOptions = {}) {
  const runtime = createFakeDriver(options);
  const store = new RecordingStore(await open());
  return { containers: engine(store, runtime), runtime, store };
}

function nativeSpec(
  name: string,
  labels: Record<string, string>
): ContainerSpec {
  return {
    cpus: 1,
    env: {},
    expose: [],
    image: "x",
    labels,
    memoryMib: 1,
    mounts: [],
    name,
    network: "open",
    pull: "missing",
    secrets: [],
    workdir: "/w",
  };
}

function bootNative(
  runtime: FakeDriver,
  name: string,
  labels: Record<string, string>
) {
  return runtime.create({
    containerId: name,
    labels,
    name,
    spec: nativeSpec(name, labels),
  });
}

function ownLabels(id: string, store?: string) {
  return {
    [CONTAINER_MANAGED_BY_LABEL]: CONTAINER_MANAGED_BY_VALUE,
    [CONTAINER_INSTANCE_LABEL]: "instance-a",
    [CONTAINER_ID_LABEL]: id,
    ...(store === undefined ? {} : { [CONTAINER_STORE_LABEL]: store }),
  };
}

async function stuckClose(options: FakeDriverOptions = {}) {
  const { containers, runtime, store } = await fixture(options);
  const handle = await containers.start(SPEC);
  const [instance] = runtime.handles;
  if (instance === undefined) {
    throw new Error("expected a booted instance");
  }
  const remove = instance.remove.bind(instance);
  let failing = true;
  instance.remove = () => {
    if (failing) {
      failing = false;
      return Promise.reject(new Error("stuck"));
    }
    return remove();
  };
  await expect(handle.close()).rejects.toThrow("stuck");
  return { containers, handle, instance, runtime, store };
}

describe.each(STORES)("containers over the %s store", (_name, opener) => {
  beforeEach(() => {
    open = opener;
  });

  describe("VM ownership", () => {
    it("removes every VM of a row it deletes, so a start cut short leaves none", async () => {
      for (const via of ["recover", "delete"] as const) {
        const store = new RecordingStore(await open());
        const runtime = createFakeDriver();
        const left = await engine(store, runtime).start(SPEC);
        const row = await store.get(left.id);
        if (row === null) {
          throw new Error("no row");
        }
        await store.commit({
          putContainers: [
            { ...row, nativeId: `${left.id}-2`, status: "starting" },
          ],
        });
        const next = engine(store, runtime);
        if (via === "recover") {
          const dies = new AbortController();
          await expect(
            next.recover(() => {
              dies.abort();
              return true;
            }, dies.signal),
            "cut short"
          ).rejects.toThrow("cancelled");
        } else {
          await runtime.stopResource(`${left.id}-1`);
          const stop = runtime.stopResource.bind(runtime);
          runtime.stopResource = (name) =>
            name === `${left.id}-1`
              ? Promise.reject(new Error("already stopped"))
              : stop(name);
          await next.delete(left.id);
        }
        expect(await store.list(), via).toEqual([]);
        expect(
          byName(runtime, `${left.id}-1`)?.removed,
          `${via} removed the old VM`
        ).toBe(true);
        await next.shutdown();
      }
    });

    it("keeps a VM another row records, whatever its label: the row kept, removing, the conflict named", async () => {
      const store = new RecordingStore(await open());
      const runtime = createFakeDriver();
      const gone = engine(store, runtime);
      const left = await gone.start(SPEC);
      const other = await gone.start(SPEC);
      const vm = `${left.id}-1`;
      const leftRow = await store.get(left.id);
      const otherRow = await store.get(other.id);
      if (leftRow === null || otherRow === null) {
        throw new Error("no rows");
      }
      await store.commit({
        putContainers: [
          { ...leftRow, nativeId: `${left.id}-2` },
          { ...otherRow, holder: "alive", nativeId: vm, status: "running" },
        ],
      });
      const next = engine(store, runtime);
      expect(
        await next.recover((row) => row.id === left.id),
        "recovered"
      ).toEqual({
        conflicts: [vm],
        kept: [left.id],
        passedOver: [],
        removed: [],
        swept: [],
      });
      expect(
        [byName(runtime, vm)?.removed, byName(runtime, vm)?.stopped],
        "left alone"
      ).toEqual([false, false]);
      expect((await store.get(left.id))?.status, "kept, removing").toBe(
        "removing"
      );
      await expect(next.delete(left.id), "delete names it").rejects.toThrow(vm);
      await store.commit({ deleteContainers: [left.id] });
      expect(await next.sweep(), "sweep leaves it").not.toContain(vm);
      expect(byName(runtime, vm)?.removed, "still there").toBe(false);
      await next.shutdown();
    });

    it("asks afresh, right before each VM it removes, whether another row records it", async () => {
      const store = new RecordingStore(await open());
      const runtime = createFakeDriver();
      const gone = engine(store, runtime);
      const left = await gone.start(SPEC);
      const other = await gone.start(SPEC);
      const row = await store.get(left.id);
      const otherRow = await store.get(other.id);
      if (row === null || otherRow === null) {
        throw new Error("no rows");
      }
      await store.commit({
        putContainers: [
          { ...row, nativeId: `${left.id}-2`, status: "starting" },
        ],
      });
      await bootNative(runtime, `${left.id}-2`, ownLabels(left.id));
      const names = [`${left.id}-1`, `${left.id}-2`];
      const stop = runtime.stopResource.bind(runtime);
      let claimed: string | undefined;
      runtime.stopResource = async (name) => {
        if (claimed === undefined && names.includes(name)) {
          claimed = names.find((each) => each !== name);
          await store.commit({
            putContainers: [
              {
                ...otherRow,
                holder: "alive",
                nativeId: claimed,
                status: "running",
              },
            ],
          });
        }
        await stop(name);
      };
      const recovered = await engine(store, runtime).recover(
        (each) => each.id === left.id
      );
      expect(recovered, "recovered").toMatchObject({
        conflicts: [claimed],
        kept: [left.id],
        passedOver: [claimed],
        removed: [],
      });
      expect(
        [
          byName(runtime, claimed ?? "")?.removed,
          byName(runtime, claimed ?? "")?.stopped,
        ],
        "the claimed VM left"
      ).toEqual([false, false]);
    });

    it("refuses to act on a VM whose name or label belongs to another row, or to write a row recording another's", async () => {
      const store = new RecordingStore(await open());
      const runtime = createFakeDriver();
      const gone = engine(store, runtime);
      const left = await gone.start(SPEC);
      const other = await gone.start(SPEC);
      relabel(runtime, (name, labels) =>
        name === `${other.id}-1`
          ? { ...labels, [CONTAINER_ID_LABEL]: left.id }
          : labels
      );
      await store.commit({ deleteContainers: [other.id] });
      const next = engine(store, runtime);
      expect(
        await next.recover((each) => each.id === left.id),
        "another's name"
      ).toMatchObject({ conflicts: [`${other.id}-1`], kept: [left.id] });
      expect(await next.sweep(), "not swept").not.toContain(`${other.id}-1`);
      expect(byName(runtime, `${other.id}-1`)?.removed, "left").toBe(false);
      const row = await store.get(left.id);
      if (row === null) {
        throw new Error("no row");
      }
      await store.commit({
        putContainers: [
          { ...row, nativeId: `${other.id}-1`, status: "stopped" },
        ],
      });
      await expect(
        next.restart(left.id, SPEC),
        "a row recording another's VM"
      ).rejects.toThrow("records the native name");
      await next.shutdown();

      const runtime2 = createFakeDriver();
      const store2 = new RecordingStore(await open());
      const gone2 = engine(store2, runtime2);
      const mine = await gone2.start(SPEC);
      const theirs = await gone2.start(SPEC);
      relabel(runtime2, (name, labels) =>
        name === `${mine.id}-1`
          ? { ...labels, [CONTAINER_ID_LABEL]: theirs.id }
          : labels
      );
      expect(
        await engine(store2, runtime2).recover((each) => each.id === mine.id),
        "labelled with another's id"
      ).toMatchObject({
        conflicts: [`${mine.id}-1`],
        kept: [mine.id],
        passedOver: [`${mine.id}-1`],
        removed: [],
      });
      expect(byName(runtime2, `${mine.id}-1`)?.stopped, "left").toBe(false);
    });

    it("ignores a previous VM that is not the reopened row's own, neither abandoning nor reclaiming it", async () => {
      const store = new RecordingStore(await open());
      const runtime = createFakeDriver();
      const holder = engine(store, runtime);
      const held = await holder.start(SPEC);
      const heldName = held.row.nativeId ?? "";
      const stray = "33333333-3333-4333-8333-333333333333";
      await store.commit({
        putContainers: [
          {
            createdAt: 1,
            holder: "dead",
            id: stray,
            nativeId: heldName,
            spec: JSON.stringify(SPEC),
            status: "running",
            updatedAt: 1,
          },
        ],
      });
      const stop = runtime.stopResource.bind(runtime);
      let failed = false;
      runtime.stopResource = (name) => {
        if (!failed && name === heldName) {
          failed = true;
          return Promise.reject(new Error("transient"));
        }
        return stop(name);
      };
      const next = engine(store, runtime);
      const reopened = await next.open(stray);
      await next.sweep();
      await next.shutdown().catch(() => undefined);
      expect(
        [
          byName(runtime, heldName)?.removed,
          byName(runtime, heldName)?.stopped,
        ],
        "the other row's VM untouched"
      ).toEqual([false, false]);
      expect((await store.get(held.id))?.status, "still running").toBe(
        "running"
      );
      await reopened.close().catch(() => undefined);
      await held.close();
    });

    it("sweeps only VMs carrying this instance's labels and this store's identity, and no row", async () => {
      const store = new RecordingStore(await open());
      const runtime = createFakeDriver();
      const other = createContainers({
        driver: runtime,
        instanceLabel: "instance-b",
        store: new MemoryContainerStore(),
      });
      const theirs = engine(new MemoryContainerStore(), runtime);
      const mine = engine(store, runtime);
      const kept = await mine.start(SPEC);
      const orphan = await mine.start(SPEC);
      await store.commit({ deleteContainers: [orphan.id] });
      const foreign = await other.start(SPEC);
      const sameLabel = await theirs.start(SPEC);
      await bootNative(runtime, "harness-vm", {
        [CONTAINER_MANAGED_BY_LABEL]: CONTAINER_MANAGED_BY_VALUE,
        [CONTAINER_ENVIRONMENT_ID_LABEL]: "harness-vm",
      });
      await bootNative(runtime, "unlabelled", {
        [CONTAINER_MANAGED_BY_LABEL]: CONTAINER_MANAGED_BY_VALUE,
        [CONTAINER_INSTANCE_LABEL]: "instance-a",
      });
      const swept = await mine.sweep();
      expect([...swept], "the orphan").toEqual([`${orphan.id}-1`]);
      expect([...swept.passedOver].sort(), "another store's VM named").toEqual(
        ["unlabelled", `${sameLabel.id}-1`].sort()
      );
      expect(remaining(runtime).sort(), "everything else kept").toEqual(
        [
          `${kept.id}-1`,
          `${foreign.id}-1`,
          `${sameLabel.id}-1`,
          "harness-vm",
          "unlabelled",
        ].sort()
      );
      expect(
        [...(await mine.recover(() => false)).passedOver].sort(),
        "recovery names them too"
      ).toEqual(["unlabelled", `${sameLabel.id}-1`].sort());
      await Promise.all([kept.close(), foreign.close(), sameLabel.close()]);
    });

    it.each(["created", "starting", "paused"] as const)(
      "sweeps an orphan in the %s state",
      async (status) => {
        const { containers, runtime, store } = await fixture();
        const id = globalThis.crypto.randomUUID();
        const created = await bootNative(
          runtime,
          `${id}-1`,
          ownLabels(id, await store.identity())
        );
        const instance = byName(runtime, created.id);
        if (instance === undefined) {
          throw new Error("expected a handle");
        }
        instance.nativeStatus = status;
        expect(await containers.sweep(), "swept").toEqual([instance.id]);
        expect(
          [instance.removed, instance.stopped],
          "stopped only if it ran"
        ).toEqual([true, status !== "created"]);
        await containers.shutdown();
      }
    );

    it("recovers what a gone process left, once, and keeps what it could not remove for the next recovery", async () => {
      const store = new RecordingStore(await open());
      const runtime = createFakeDriver();
      const gone = engine(store, runtime);
      const running = await gone.start(SPEC);
      const vanished = await gone.start(SPEC);
      const unrowed = await gone.start(SPEC);
      await runtime.stopResource(`${vanished.id}-1`);
      await runtime.removeResource(`${vanished.id}-1`);
      await store.commit({ deleteContainers: [unrowed.id] });
      const next = engine(store, runtime);
      const mine = await next.start(SPEC);
      const asked: string[] = [];
      expect(
        await next.recover((row) => {
          asked.push(row.id);
          return row.id !== mine.id;
        }),
        "recovered"
      ).toEqual({
        conflicts: [],
        kept: [],
        passedOver: [],
        removed: [running.id, vanished.id],
        swept: [`${unrowed.id}-1`],
      });
      expect(asked, "its own live row is not asked about").toEqual([
        running.id,
        vanished.id,
      ]);
      expect(await next.recover(() => true), "once").toEqual({
        conflicts: [],
        kept: [],
        passedOver: [],
        removed: [],
        swept: [],
      });
      await mine.close();

      const left = await engine(store, runtime).start(SPEC);
      const stop = runtime.stopResource.bind(runtime);
      const runtimeState: { down: boolean } = { down: true };
      runtime.stopResource = (name) =>
        runtimeState.down
          ? Promise.reject(new Error("runtime offline"))
          : stop(name);
      expect(
        (await engine(store, runtime).recover((row) => row.id === left.id))
          .kept,
        "kept to retry"
      ).toEqual([left.id]);
      expect((await store.get(left.id))?.status, "removing").toBe("removing");
      runtimeState.down = false;
      expect(
        (await engine(store, runtime).recover((row) => row.id === left.id))
          .removed,
        "taken over and removed"
      ).toEqual([left.id]);
      await next.shutdown();
    });
  });
});

describe("retained VMs", () => {
  it.each(["starting", "running", "paused", "draining"] as const)(
    "stops and removes a %s VM and keeps its row",
    async (status) => {
      const { containers, handle, instance, store } = await stuckClose();
      instance.nativeStatus = status;
      await containers.stop(handle.id);
      expect([instance.stopped, instance.removed], "gone").toEqual([
        true,
        true,
      ]);
      expect(await containers.get(handle.id), "row kept").toMatchObject({
        nativeId: `${handle.id}-1`,
        status: "stopped",
      });
      expect(
        store.events().map(([type]) => type),
        "events"
      ).toEqual(["sandbox.created", "sandbox.started", "sandbox.stopped"]);
      await containers.stop(handle.id);
      await containers.shutdown();
    }
  );

  it.each([
    ["a foreign store", "foreign-store"],
    ["no store", undefined],
  ])(
    "leaves alone a VM with the row's id and name from %s",
    async (_name, value) => {
      const { containers, handle, instance } = await stuckClose();
      (instance.spec.labels as Record<string, string | undefined>)[
        CONTAINER_STORE_LABEL
      ] = value;
      await expect(containers.stop(handle.id), "refused").rejects.toThrow(
        `remove container resource "${handle.id}-1"`
      );
      expect([instance.stopped, instance.removed], "untouched").toEqual([
        false,
        false,
      ]);
      expect((await containers.get(handle.id))?.status, "still running").toBe(
        "running"
      );
    }
  );

  it("keeps a VM that will not go and retries it at shutdown; rejects while the inventory cannot be read", async () => {
    const failRemove: string[] = [];
    const failListCalls: number[] = [];
    const { containers, handle, instance, runtime } = await stuckClose({
      inventory: { failListCalls, failRemove },
    });
    failListCalls.push(runtime.listed.length + 1);
    await expect(
      containers.stop(handle.id),
      "inventory down"
    ).rejects.toMatchObject({ code: "provider_failed" });
    expect(instance.removed, "untouched").toBe(false);
    failRemove.push(instance.id);
    await expect(
      containers.stop(handle.id),
      "will not go"
    ).rejects.toMatchObject({ code: "provider_failed" });
    expect((await containers.get(handle.id))?.status, "still running").toBe(
      "running"
    );
    await expect(
      containers.shutdown(),
      "shutdown retries"
    ).rejects.toMatchObject({ code: "provider_failed" });
    failRemove.length = 0;
    await containers.shutdown();
    expect(instance.removed, "removed").toBe(true);
    expect((await containers.get(handle.id))?.status).toBe("stopped");
  });

  it("refuses to stop a live row, an unknown one, and one another holder is removing", async () => {
    const { containers, runtime, store } = await fixture();
    const handle = await containers.start(SPEC);
    await expect(containers.stop(handle.id), "live").rejects.toThrow("is live");
    await expect(containers.stop("unknown"), "unknown").rejects.toThrow(
      "does not exist"
    );
    await handle.close();
    const row = await store.get(handle.id);
    if (row === null) {
      throw new Error("expected a row");
    }
    const claimed = { ...row, holder: "another", status: "removing" } as const;
    await store.commit({ putContainers: [claimed] });
    await expect(
      containers.stop(handle.id),
      "removing elsewhere"
    ).rejects.toThrow("is being removed");
    for (const spec of [SPEC, undefined]) {
      await expect(
        containers.restart(handle.id, spec),
        "restart"
      ).rejects.toThrow("is being removed");
    }
    await expect(containers.open(handle.id), "open").rejects.toThrow(
      "is being removed"
    );
    expect(await store.get(handle.id), "the claim as it was").toEqual(claimed);
    expect(
      runtime.handles.every((each) => each.removed),
      "nothing booted"
    ).toBe(true);
    await containers.shutdown();
  });

  it("finishes a stop before a reopen of the same row boots", async () => {
    const { containers, handle, instance, runtime } = await stuckClose();
    const stopping = containers.stop(handle.id);
    const reopened = containers.open(handle.id);
    await stopping;
    await expect(reopened, "reopened").resolves.toMatchObject({
      id: handle.id,
    });
    expect(
      [instance.removed, runtime.handles[1]?.removed],
      "old gone, new running"
    ).toEqual([true, false]);
    await containers.shutdown();
  });
});

describe("a handle whose close failed", () => {
  it("leaves a VM reattached by another holder running through cleanup retries and shutdown", async () => {
    const { containers, handle, instance, runtime, store } = await stuckClose({
      connect: true,
    });
    const successor = engine(store, runtime);
    const active = await successor.open(handle.id);
    try {
      await handle.close();
      await containers.shutdown();
      expect(instance.removed).toBe(false);
      expect((await active.commands.exec(["true"])).exitCode).toBe(0);
    } finally {
      await active.close();
      await successor.shutdown();
    }
  });

  it.each([false, true])(
    "blocks another holder from reattaching while sweep removes an abandoned VM (inventory disabled: %s)",
    async (disabled) => {
      const { containers, handle, instance, runtime, store } = await stuckClose(
        {
          connect: true,
          inventory: { disabled },
        }
      );
      const successor = engine(store, runtime);
      const stopResource = runtime.stopResource.bind(runtime);
      const stopping = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      vi.spyOn(runtime, "stopResource").mockImplementation(async (name) => {
        stopping.resolve();
        await release.promise;
        return stopResource(name);
      });
      try {
        const sweeping = containers.sweep();
        await stopping.promise;
        await expect(
          successor.open(handle.id),
          "reattach refused while sweep is removing"
        ).rejects.toMatchObject({ code: "invalid_transition" });
        release.resolve();
        expect(await sweeping, "abandoned VM swept").toContain(instance.id);
        expect(instance.removed, "VM removed").toBe(true);
        expect((await containers.get(handle.id))?.status, "row stopped").toBe(
          "stopped"
        );
      } finally {
        release.resolve();
        await successor.shutdown();
        await containers.shutdown();
      }
    }
  );

  it("passes over an abandoned VM that another holder reattaches while sweep is listing", async () => {
    const { containers, handle, instance, runtime, store } = await stuckClose({
      connect: true,
    });
    const successor = engine(store, runtime);
    const listResources = runtime.listResources?.bind(runtime);
    if (listResources === undefined) {
      throw new Error("expected inventory listing");
    }
    const listed = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    vi.spyOn(runtime, "listResources").mockImplementation(async (query) => {
      const page = await listResources(query);
      listed.resolve();
      await proceed.promise;
      return page;
    });
    let active: Awaited<ReturnType<typeof successor.open>> | undefined;
    try {
      const sweeping = containers.sweep();
      await listed.promise;
      active = await successor.open(handle.id);
      proceed.resolve();
      const swept = await sweeping;
      expect(swept, "reattached VM not swept").not.toContain(instance.id);
      expect(swept.passedOver, "reattached VM passed over").toContain(
        instance.id
      );
      expect(instance.removed, "VM still live").toBe(false);
      expect((await active.commands.exec(["true"])).exitCode).toBe(0);
    } finally {
      proceed.resolve();
      await active?.close();
      await successor.shutdown();
      await containers.shutdown();
    }
  });

  it("propagates cancellation without removing a VM when aborted while sweep waits for a turn", async () => {
    const { containers, handle, instance, runtime } = await stuckClose();
    const blocking = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const removeSpy = vi
      .spyOn(runtime, "removeResource")
      .mockImplementationOnce(async () => {
        blocking.resolve();
        await release.promise;
        throw new Error("still busy");
      });
    const controller = new AbortController();
    try {
      const retrying = expect(handle.close()).rejects.toMatchObject({
        code: "provider_failed",
      });
      await blocking.promise;
      const sweeping = containers.sweep(controller.signal);
      await Promise.resolve();
      controller.abort();
      release.resolve();
      await retrying;
      await expect(sweeping, "sweep cancelled").rejects.toMatchObject({
        code: "cancelled",
      });
      expect(removeSpy, "sweep did not retry removal").toHaveBeenCalledTimes(1);
      expect(instance.removed, "VM still present").toBe(false);
    } finally {
      release.resolve();
      await containers.shutdown();
    }
  });

  it("settles a removing claim on the next sweep when the VM is already gone", async () => {
    const { containers, handle, instance, store } = await stuckClose();
    const transaction = store.transaction.bind(store);
    let failStoppedCommit = true;
    const txSpy = vi.spyOn(store, "transaction").mockImplementation((work) =>
      transaction((view) =>
        work({
          commit(write) {
            if (
              failStoppedCommit &&
              write.putContainers?.some((row) => row.status === "stopped")
            ) {
              failStoppedCommit = false;
              return Promise.reject(new Error("store write failed"));
            }
            return view.commit(write);
          },
          get: (id) => view.get(id),
          identity: () => view.identity(),
          list: () => view.list(),
        })
      )
    );
    try {
      await expect(
        containers.sweep(),
        "first sweep fails on stopped commit"
      ).rejects.toMatchObject({ code: "provider_failed" });
      expect(instance.removed, "VM already removed").toBe(true);
      expect(
        (await containers.get(handle.id))?.status,
        "row still removing"
      ).toBe("removing");
      await containers.sweep();
      expect(
        (await containers.get(handle.id))?.status,
        "next sweep settles row"
      ).toBe("stopped");
    } finally {
      txSpy.mockRestore();
      await containers.shutdown();
    }
  });

  it("settles a same-holder removing claim when explicit stop succeeds after a failed sweep", async () => {
    const { containers, handle, instance, runtime, store } = await stuckClose({
      connect: true,
    });
    const successor = engine(store, runtime);
    vi.spyOn(runtime, "removeResource").mockRejectedValueOnce(
      new Error("transient removal failure")
    );
    let reopened: Awaited<ReturnType<typeof successor.open>> | undefined;
    try {
      await expect(
        containers.sweep(),
        "sweep fails after claiming"
      ).rejects.toMatchObject({ code: "provider_failed" });
      expect(
        (await containers.get(handle.id))?.status,
        "row left removing"
      ).toBe("removing");
      await containers.stop(handle.id);
      expect(instance.removed, "VM removed by stop").toBe(true);
      expect(
        (await containers.get(handle.id))?.status,
        "row settled to stopped"
      ).toBe("stopped");
      reopened = await successor.open(handle.id);
      expect((await reopened.commands.exec(["true"])).exitCode).toBe(0);
    } finally {
      await reopened?.close();
      await successor.shutdown();
      await containers.shutdown();
    }
  });

  it("retries the removal on a second close, then keeps rejecting while the VM will not go", async () => {
    const { containers, handle, instance } = await stuckClose();
    await expect(
      handle.commands.exec(["true"]),
      "no use once removal began"
    ).rejects.toThrow("has been removed");
    await handle.close();
    await handle.close();
    expect(
      [instance.removed, (await containers.get(handle.id))?.status],
      "removed, stopped"
    ).toEqual([true, "stopped"]);
    await containers.delete(handle.id);

    const failRemove: string[] = [];
    const stuck = await stuckClose({ inventory: { failRemove } });
    failRemove.push(stuck.instance.id);
    await expect(stuck.handle.close(), "still stuck").rejects.toThrow(
      "could not be removed"
    );
    await expect(stuck.handle.close(), "and again").rejects.toThrow(
      "could not be removed"
    );
    await expect(
      stuck.containers.delete(stuck.handle.id),
      "delete keeps it"
    ).rejects.toThrow("kept to retry");
    expect(
      (await stuck.containers.get(stuck.handle.id))?.status,
      "removing"
    ).toBe("removing");
    failRemove.length = 0;
    await stuck.containers.delete(stuck.handle.id);
    await stuck.handle.close();
    expect(await stuck.containers.list(), "gone").toEqual([]);
  });

  it("avoids overlapping a reopen started in the same tick, and leaves a reopened row alone", async () => {
    const first = await stuckClose();
    const get = first.store.get.bind(first.store);
    const held = Promise.withResolvers<void>();
    let once = true;
    first.store.get = async (id) => {
      if (once) {
        once = false;
        await held.promise;
      }
      return await get(id);
    };
    const closing = first.handle.close();
    const reopened = first.containers.open(first.handle.id);
    held.resolve();
    await Promise.all([closing, reopened]);
    expect(
      [first.runtime.handles[1]?.removed, (await get(first.handle.id))?.status],
      "the reopen kept"
    ).toEqual([false, "running"]);

    const second = await stuckClose();
    await second.containers.open(second.handle.id);
    await second.handle.close();
    expect(
      [
        second.runtime.handles[1]?.removed,
        (await second.containers.get(second.handle.id))?.status,
      ],
      "left alone"
    ).toEqual([false, "running"]);
    await second.containers.shutdown();
  });

  it("retries each failed close while idle and finishes pending removals at shutdown", async () => {
    const failRemove: string[] = [];
    const driver = createFakeDriver({ inventory: { failRemove } });
    const report = vi.fn();
    const containers = engine(new MemoryContainerStore(), driver, { report });
    const first = await containers.start(SPEC);
    const second = await containers.start(SPEC);
    const [one, two] = driver.handles;
    if (!(one && two)) {
      throw new Error("expected two VMs");
    }
    const providerError = new Error("provider unavailable");
    for (const vm of [one, two]) {
      vi.spyOn(vm, "remove").mockRejectedValueOnce(providerError);
    }
    failRemove.push(two.id);
    vi.useFakeTimers();
    try {
      for (const handle of [first, second]) {
        await expect(handle.close()).rejects.toBe(providerError);
      }
      await vi.advanceTimersToNextTimerAsync();
      expect(
        [one.removed, two.removed],
        "only the available VM was removed"
      ).toEqual([true, false]);
      expect((await containers.get(first.id))?.status).toBe("stopped");
      expect((await containers.get(second.id))?.status).toBe("removing");
      expect(report).toHaveBeenCalledWith(
        expect.stringContaining("provider unavailable")
      );
      failRemove.length = 0;
      await Promise.all([containers.shutdown(), containers.shutdown()]);
      expect(two.removed, "shutdown drains the pending retry").toBe(true);
      expect((await containers.get(second.id))?.status).toBe("stopped");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])(
    "retains the provider cause when retrying removal (inventory disabled: %s)",
    async (disabled) => {
      const { containers, handle, runtime, instance } = await stuckClose({
        inventory: { disabled },
      });
      const failure = new Error("provider refused VM removal");
      vi.spyOn(runtime, "removeResource").mockRejectedValueOnce(failure);
      try {
        const error = await handle.close().catch((reason: unknown) => reason);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).cause).toBe(failure);
      } finally {
        await containers.shutdown();
      }
      expect(instance.removed).toBe(true);
    }
  );

  it("finishes releasing the same VM when its last handle closes during a failed restart", async () => {
    const driver = createFakeDriver();
    const containers = engine(new MemoryContainerStore(), driver);
    const handle = await containers.start(SPEC);
    const [vm] = driver.handles;
    if (!vm) {
      throw new Error("expected a VM");
    }
    const removing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const failure = new Error("provider unavailable");
    vi.spyOn(vm, "remove")
      .mockImplementationOnce(async () => {
        removing.resolve();
        await resume.promise;
        throw failure;
      })
      .mockRejectedValueOnce(failure);
    vi.useFakeTimers();
    try {
      const restarting = expect(containers.restart(handle.id)).rejects.toBe(
        failure
      );
      await removing.promise;
      const closing = expect(handle.close()).rejects.toBe(failure);
      resume.resolve();
      await Promise.all([restarting, closing]);
      await vi.advanceTimersToNextTimerAsync();
      expect(vm.removed).toBe(true);
      expect((await containers.get(handle.id))?.status).toBe("stopped");
    } finally {
      resume.resolve();
      await containers.shutdown();
      vi.useRealTimers();
    }
  });

  it("reports an ownership refusal once and leaves the VM alone through shutdown", async () => {
    const driver = createFakeDriver();
    const report = vi.fn();
    const containers = engine(new MemoryContainerStore(), driver, { report });
    const handle = await containers.start(SPEC);
    const [vm] = driver.handles;
    if (!vm) {
      throw new Error("expected a VM");
    }
    const providerError = new Error("provider unavailable");
    vi.spyOn(vm, "remove").mockRejectedValueOnce(providerError);
    vi.useFakeTimers();
    try {
      await expect(handle.close()).rejects.toBe(providerError);
      relabel(driver, (_name, labels) => ({
        ...labels,
        [CONTAINER_STORE_LABEL]: "foreign",
      }));
      report.mockClear();
      await vi.advanceTimersToNextTimerAsync();
      expect(report).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      await containers.shutdown();
      expect(report).toHaveBeenCalledTimes(1);
      expect([vm.stopped, vm.removed]).toEqual([false, false]);
      expect((await containers.get(handle.id))?.status).toBe("removing");
    } finally {
      vi.useRealTimers();
    }
  });

  it("disconnects a kept resource again without removing it when its disconnect failed once", async () => {
    const driver = createCloudFakeDriver();
    const containers = createContainers({
      driver,
      instanceLabel: "detach",
      store: new MemoryContainerStore(),
    });
    const handle = await containers.start({
      lifetime: { whenReleased: "keep" },
    });
    const [underlying] = driver.handles;
    const disconnect = underlying?.disconnect?.bind(underlying);
    let failing = true;
    if (underlying !== undefined) {
      underlying.disconnect = async () => {
        if (failing) {
          failing = false;
          throw new Error("transient detach error");
        }
        await disconnect?.();
      };
    }
    await expect(handle.close(), "failed once").rejects.toThrow(
      "transient detach error"
    );
    await handle.close();
    expect(
      [underlying?.disconnected, underlying?.removed, underlying?.stopped],
      "disconnected, kept"
    ).toEqual([true, false, false]);
    await containers.shutdown();
  });
});

describe("an old VM whose stop fails", () => {
  async function reopened() {
    const failStop: string[] = [];
    const runtime = createFakeDriver({ inventory: { failStop } });
    const store = new MemoryContainerStore();
    const { id } = await engine(store, runtime).start(SPEC);
    return { containers: engine(store, runtime), failStop, id, runtime, store };
  }

  it("keeps the VM through open and shutdown while it will not stop, and removes it once it does", async () => {
    const first = await reopened();
    first.failStop.push(`${first.id}-1`);
    const handle = await first.containers.open(first.id);
    expect(remaining(first.runtime), "both").toEqual([
      `${first.id}-1`,
      `${first.id}-2`,
    ]);
    first.failStop.length = 0;
    expect(await first.containers.sweep(), "swept").toEqual([`${first.id}-1`]);
    await expect(
      handle.commands.exec(["true"]),
      "the new one still works"
    ).resolves.toBeDefined();
    await first.containers.shutdown();

    const second = await reopened();
    second.failStop.push(`${second.id}-1`);
    await second.containers.open(second.id);
    await expect(second.containers.shutdown(), "will not stop").rejects.toThrow(
      "could not remove"
    );
    second.failStop.length = 0;
    await second.containers.shutdown();
    expect(remaining(second.runtime), "removed").toEqual([]);
  });

  it("keeps the VM and its row, removing, on delete until a later recovery confirms it gone", async () => {
    const { containers, failStop, id, runtime, store } = await reopened();
    failStop.push(`${id}-1`);
    await expect(containers.delete(id), "kept").rejects.toThrow(
      "kept to retry"
    );
    expect((await store.get(id))?.status, "removing").toBe("removing");
    failStop.length = 0;
    await containers.shutdown();
    expect(
      await engine(store, runtime).recover(() => true),
      "recovered"
    ).toEqual({
      conflicts: [],
      kept: [],
      passedOver: [],
      removed: [id],
      swept: [],
    });
    expect(remaining(runtime), "gone").toEqual([]);
  });
});
