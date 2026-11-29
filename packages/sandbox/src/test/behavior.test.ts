import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  CONTAINER_ENVIRONMENT_ID_LABEL,
  CONTAINER_ID_LABEL,
  CONTAINER_INSTANCE_LABEL,
  CONTAINER_MANAGED_BY_LABEL,
  CONTAINER_MANAGED_BY_VALUE,
  CONTAINER_STORE_LABEL,
  type ContainerSpec,
  type ContainerSpecInput,
  containerRowSchema,
  containerSpecSchema,
  createContainers,
  isAbsoluteGuestPath,
} from "@foundry/sandbox";
import {
  ProcessController,
  prepareSandboxProcess,
} from "@foundry/sandbox/node";
import type { ContainerStore } from "@foundry/sandbox/store";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { SqliteContainerStore } from "@foundry/sandbox/store/sqlite";
import {
  createCloudFakeDriver,
  createFakeDriver,
  type FakeDriver,
  type FakeDriverOptions,
} from "@foundry/sandbox/testing";
import {
  createSandboxToolkit,
  MAX_EDIT_RESULT_CHARS,
  SandboxRateLimitError,
  type SandboxToolEvent,
} from "@foundry/sandbox/tools";
import { createVirtualSandbox } from "@foundry/sandbox/virtual";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import packageJson from "../../package.json";
import { fakeFetch } from "./helpers/fetch";
import { RecordingStore } from "./helpers/recording-store";
import { libsqlDatabases } from "./helpers/sqlite";

const memory = libsqlDatabases("memory");
const files = libsqlDatabases("file");

const STORES: [string, () => Promise<ContainerStore>][] = [
  ["memory", () => Promise.resolve(new MemoryContainerStore())],
  [
    "SQLite in memory",
    async () =>
      new SqliteContainerStore({ database: await memory.open(), scope: "s" }),
  ],
  [
    "SQLite on a file",
    async () =>
      new SqliteContainerStore({ database: await files.open(), scope: "s" }),
  ],
];

const SPEC: ContainerSpecInput = {
  expose: [{ port: 3000 }],
  image: "docker.io/oven/bun:1",
};
const ALPINE = "docker.io/library/alpine:3";
const execute = promisify(execFile);
const EDIT_LIMIT = /past the \d+-character limit/;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

let open: () => Promise<ContainerStore> = () =>
  Promise.resolve(new MemoryContainerStore());

function engine(
  store: ContainerStore,
  runtime: FakeDriver = createFakeDriver(),
  extra: Partial<Parameters<typeof createContainers>[0]> = {}
) {
  return createContainers({
    driver: runtime,
    instanceLabel: "instance-a",
    store,
    ...extra,
  });
}

async function fixture(options: FakeDriverOptions = {}) {
  const runtime = createFakeDriver(options);
  const store = new RecordingStore(await open());
  return { containers: engine(store, runtime), runtime, store };
}

function remaining(runtime: FakeDriver): string[] {
  return runtime.handles
    .filter((handle) => !handle.removed)
    .map((handle) => handle.id);
}

function byName(runtime: FakeDriver, name: string) {
  return runtime.handles.find((handle) => handle.id === name);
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

function relabel(
  runtime: FakeDriver,
  change: (
    name: string,
    labels: Record<string, string>
  ) => Record<string, string>
): void {
  const list = runtime.listResources?.bind(runtime);
  if (list === undefined) {
    throw new Error("expected listResources");
  }
  runtime.listResources = async (query) => {
    const listed = await list(query);
    return {
      ...listed,
      resources: listed.resources.map((resource) => ({
        ...resource,
        labels: change(resource.name, { ...resource.labels }),
      })),
    };
  };
}

function failListingOnce(runtime: FakeDriver): void {
  const list = runtime.listResources?.bind(runtime);
  if (list === undefined) {
    throw new Error("expected listResources");
  }
  let failing = true;
  runtime.listResources = (query) => {
    if (failing) {
      failing = false;
      return Promise.reject(new Error("inventory down"));
    }
    return list(query);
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

describe.each(STORES)("containers over the %s store", (_name, opener) => {
  beforeEach(() => {
    open = opener;
  });

  describe("racing", () => {
    it("share one start between concurrent opens of a stopped row", async () => {
      const { containers, runtime } = await fixture();
      const c = await containers.start(SPEC);
      await c.close();
      const [a, b] = await Promise.all([
        containers.open(c.id),
        containers.open(c.id),
      ]);
      expect(a.files, "one sandbox").toBe(b.files);
      expect(runtime.handles, "one boot").toHaveLength(2);
      await a.close();
      expect(runtime.handles[1]?.removed, "kept for the other").toBe(false);
      await b.close();
      expect(runtime.handles[1]?.removed, "removed at the last close").toBe(
        true
      );
    });

    it("boot anew on an open during the last close, once the stop finishes", async () => {
      const { containers, runtime, store } = await fixture();
      const c = await containers.start(SPEC);
      const [vm] = runtime.handles;
      const remove = vm?.remove.bind(vm);
      const removing = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      if (vm !== undefined && remove !== undefined) {
        vm.remove = async () => {
          removing.resolve();
          await finish.promise;
          await remove();
        };
      }
      const closing = c.close();
      const reopening = containers.open(c.id);
      await removing.promise;
      expect(runtime.handles, "not yet").toHaveLength(1);
      finish.resolve();
      const reopened = await reopening;
      await closing;
      expect(
        runtime.handles.map((each) => each.removed),
        "the old one gone"
      ).toEqual([true, false]);
      expect((await store.get(c.id))?.status, "running again").toBe("running");
      await reopened.close();
      expect((await store.get(c.id))?.status, "then stopped").toBe("stopped");
    });

    it("keep a spec recorded, here or by another instance, while a reopen writes its native name", async () => {
      for (const elsewhere of [false, true]) {
        const store = new RecordingStore(await open());
        const runtime = createFakeDriver();
        const first = engine(store, runtime);
        const second = elsewhere ? engine(store, runtime) : first;
        const c = await first.start(SPEC);
        await c.close();
        const gate = store.hold(
          (write) => write.putContainers?.[0]?.nativeId === `${c.id}-2`
        );
        const reopening = first.open(c.id);
        await gate.caught;
        const restarting = second.restart(c.id, { ...SPEC, image: ALPINE });
        gate.release();
        await restarting;
        const reopened = await reopening;
        const row = await store.get(c.id);
        expect(
          [JSON.parse(row?.spec ?? "").image, row?.nativeId],
          `elsewhere: ${elsewhere}`
        ).toEqual([ALPINE, `${c.id}-2`]);
        await reopened.close();
      }
    });

    it("boot two instances reopening one row under different native names", async () => {
      const store = new RecordingStore(await open());
      const runtime = createFakeDriver();
      const first = engine(store, runtime);
      const second = engine(store, runtime);
      const c = await first.start(SPEC);
      await c.close();
      const handles = await Promise.all([first.open(c.id), second.open(c.id)]);
      expect(
        runtime.handles.map((each) => each.id),
        "distinct names"
      ).toEqual([`${c.id}-1`, `${c.id}-2`, `${c.id}-3`]);
      await Promise.all(handles.map((handle) => handle.close()));
    });

    it("refuse a new row whose generated id is taken, changing nothing", async () => {
      const { containers, store } = await fixture();
      const first = await containers.start(SPEC);
      await first.close();
      const before = await store.get(first.id);
      vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue(
        first.id as ReturnType<Crypto["randomUUID"]>
      );
      await expect(
        containers.start({ ...SPEC, image: ALPINE }),
        "taken"
      ).rejects.toThrow("already exists");
      vi.restoreAllMocks();
      expect(await store.get(first.id), "unchanged").toEqual(before);
      expect(await containers.list(), "no new row").toHaveLength(1);
    });

    it("refuse an open or restart that begins while the row is being removed", async () => {
      const { containers, runtime, store } = await fixture();
      const c = await containers.start(SPEC);
      await c.close();
      const gate = store.hold(
        (write) => write.deleteContainers?.includes(c.id) ?? false
      );
      const removing = containers.delete(c.id);
      await gate.caught;
      const opening = containers.open(c.id);
      const restarting = containers.restart(c.id, SPEC);
      const stopping = containers.stop(c.id);
      const deleting = containers.delete(c.id);
      gate.release();
      for (const [label, attempt] of [
        ["open", opening],
        ["restart", restarting],
        ["stop", stopping],
        ["delete", deleting],
      ] as const) {
        await expect(attempt, label).rejects.toThrow("being removed");
      }
      await removing;
      expect(await store.get(c.id), "removed").toBeNull();
      expect(runtime.handles, "no boot").toHaveLength(1);
    });

    it("stop a restart whose last handle closes, while it writes or while it boots, leaving no VM", async () => {
      for (const booting of [false, true]) {
        const { containers, runtime, store } = await fixture();
        const c = await containers.start(SPEC);
        const gate = store.hold((write) => {
          const put = write.putContainers?.[0];
          return (
            put?.nativeId === `${c.id}-2` &&
            (!booting || put.status === "running")
          );
        });
        const restarting = containers.restart(c.id);
        await gate.caught;
        const closing = c.close();
        gate.release();
        await expect(restarting, `booting: ${booting}`).rejects.toThrow(
          "closed before its restart finished"
        );
        await closing;
        expect(remaining(runtime), "no VM left").toEqual([]);
        expect((await store.get(c.id))?.status, "stopped").toBe("stopped");
      }
    });

    it("boot the spec a queued restart left stored when the next gives none", async () => {
      const { containers, runtime, store } = await fixture();
      const c = await containers.start(SPEC);
      await Promise.all([
        containers.restart(c.id, { ...SPEC, expose: [{ port: 5173 }] }),
        containers.restart(c.id),
      ]);
      expect(
        runtime.handles
          .slice(1)
          .map((each) => each.spec.expose.map((e) => e.port)),
        "both restarts"
      ).toEqual([[5173], [5173]]);
      expect(
        JSON.parse((await store.get(c.id))?.spec ?? "").expose,
        "stored"
      ).toEqual([{ port: 5173 }]);
      await c.close();
    });

    it("leave a row to the instance that opened it while a recovery was judging it", async () => {
      const store = new RecordingStore(await open());
      const runtime = createFakeDriver();
      const row = await engine(store, runtime).start(SPEC);
      const recovering = engine(store, runtime);
      const winner = engine(store, runtime);
      const judged = Promise.withResolvers<void>();
      const proceed = Promise.withResolvers<void>();
      const recovery = recovering.recover(async () => {
        judged.resolve();
        await proceed.promise;
        return true;
      });
      await judged.promise;
      const opened = await winner.open(row.id);
      proceed.resolve();
      expect(await recovery, "nothing taken").toEqual({
        conflicts: [],
        kept: [],
        passedOver: [],
        removed: [],
        swept: [],
      });
      expect(runtime.handles.at(-1)?.removed, "the winner's VM kept").toBe(
        false
      );
      const holders: (string | undefined)[] = [];
      await recovering.recover((seen) => {
        holders.push(seen.holder);
        return false;
      });
      expect(holders, "held by the winner").toEqual([opened.row.holder]);
      await opened.close();
    });
  });

  describe("records", () => {
    it("commit a new row once, under its first native name, before the VM boots", async () => {
      const { containers, store } = await fixture();
      const c = await containers.start(SPEC);
      expect(store.puts(), "on start").toEqual([
        { nativeId: `${c.id}-1`, status: "starting" },
        { nativeId: `${c.id}-1`, status: "running" },
      ]);
      await c.close();
      store.writes.length = 0;
      const reopened = await containers.open(c.id);
      expect(store.puts(), "on reopen").toEqual([
        { nativeId: `${c.id}-2`, status: "starting" },
        { nativeId: `${c.id}-2`, status: "running" },
      ]);
      store.writes.length = 0;
      await containers.restart(c.id);
      expect(store.puts(), "on restart").toEqual([
        { nativeId: `${c.id}-2`, status: "restarting" },
        { nativeId: `${c.id}-3`, status: "restarting" },
        { nativeId: `${c.id}-3`, status: "running" },
      ]);
      await reopened.close();
    });

    it("carry each event in the write that enters its status, once, with unique ids", async () => {
      const { containers, runtime, store } = await fixture();
      const create = runtime.create.bind(runtime);
      const boot: { refuses: boolean } = { refuses: false };
      runtime.create = (...args) =>
        boot.refuses
          ? Promise.reject(new Error("no hypervisor"))
          : create(...args);
      const c = await containers.start(SPEC);
      await containers.restart(c.id);
      await c.close();
      boot.refuses = true;
      await expect(containers.open(c.id), "a failed boot").rejects.toThrow(
        "no hypervisor"
      );
      await expect(containers.open(c.id), "and again").rejects.toThrow(
        "no hypervisor"
      );
      boot.refuses = false;
      const back = await containers.open(c.id);
      await back.close();
      await containers.delete(c.id);
      expect(
        store.events().map(([type]) => type),
        "events"
      ).toEqual([
        "sandbox.created",
        "sandbox.started",
        "sandbox.started",
        "sandbox.stopped",
        "sandbox.failed",
        "sandbox.failed",
        "sandbox.started",
        "sandbox.stopped",
        "sandbox.destroyed",
      ]);
      const status: Record<string, string> = {
        "sandbox.created": "starting",
        "sandbox.failed": "failed",
        "sandbox.started": "running",
        "sandbox.stopped": "stopped",
      };
      for (const write of store.writes.filter(
        (each) => each.putContainers !== undefined && each.events !== undefined
      )) {
        expect(write.putContainers?.[0]?.status, write.events?.[0]?.type).toBe(
          status[write.events?.[0]?.type ?? ""]
        );
      }
      const [created] = store.writes.flatMap((write) => write.events ?? []);
      expect(created?.at, "stamped with the row's creation").toBe(
        new Date(c.row.createdAt).toISOString()
      );
      const ids = store.writes
        .flatMap((write) => write.events ?? [])
        .map((event) => event.id);
      expect(new Set(ids).size, "unique ids").toBe(ids.length);
    });

    it("carry sandbox.destroyed once, and nothing for a claim that changes only its holder", async () => {
      const store = new RecordingStore(await open());
      const runtime = createFakeDriver();
      const left = await engine(store, runtime).start(SPEC);
      const stop = runtime.stopResource.bind(runtime);
      const runtimeState: { down: boolean } = { down: true };
      runtime.stopResource = (name) =>
        runtimeState.down
          ? Promise.reject(new Error("runtime offline"))
          : stop(name);
      const from = store.writes.length;
      await engine(store, runtime).recover(() => true);
      runtimeState.down = false;
      const second = engine(store, runtime);
      await second.recover(() => true);
      await second.recover(() => true);
      expect(
        store.writes
          .slice(from)
          .flatMap((write) => write.events ?? [])
          .map((event) => [event.type, event.containerId]),
        "events"
      ).toEqual([["sandbox.destroyed", left.id]]);
      expect(
        store.writes
          .slice(from)
          .filter((write) => write.putContainers !== undefined)
          .map((write) => [write.putContainers?.[0]?.status, write.events]),
        "claims carry no event"
      ).toEqual([
        ["removing", undefined],
        ["removing", undefined],
      ]);
      const c = await second.start(SPEC);
      await c.close();
      const removal = store.writes.length;
      await Promise.all([
        second.delete(c.id),
        engine(store, runtime)
          .delete(c.id)
          .catch(() => undefined),
      ]);
      expect(
        store.writes
          .slice(removal)
          .filter((write) => write.deleteContainers !== undefined),
        "deleted once"
      ).toHaveLength(1);
    });

    it("refuse to write back a row deleted under a live handle", async () => {
      const { containers, store } = await fixture();
      const c = await containers.start(SPEC);
      await store.commit({ deleteContainers: [c.id] });
      await expect(c.close(), "gone").rejects.toThrow("does not exist");
      expect(await store.get(c.id), "not written back").toBeNull();
    });
  });

  describe("ownership", () => {
    it("remove every VM of a row they delete, so a start cut short leaves none", async () => {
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

    it("never remove a VM another row records, whatever its label: the row kept, removing, the conflict named", async () => {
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

    it("ask afresh, right before each VM it removes, whether another row records it", async () => {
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

    it("never act on a VM whose name or label belongs to another row, nor write a row recording another's", async () => {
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

    it("never abandon, nor reclaim, a previous VM that is not the reopened row's own", async () => {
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

    it("sweep only VMs carrying this instance's labels and this store's identity, and no row", async () => {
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
      "sweep an orphan in the %s state",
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

    it("recover what a gone process left, once, and keep what it could not remove for the next recovery", async () => {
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

  describe("reporting", () => {
    it("keeps the old VM of a reopened row to retry, and says so, when the inventory cannot be read", async () => {
      for (const reporter of ["listening", "throwing"] as const) {
        const store = new RecordingStore(await open());
        const runtime = createFakeDriver();
        const left = await engine(store, runtime).start(SPEC);
        const lines: string[] = [];
        const next = engine(store, runtime, {
          report: (line) => {
            if (reporter === "throwing") {
              throw new Error("the reporter broke");
            }
            lines.push(line);
          },
        });
        failListingOnce(runtime);
        const reopened = await next.open(left.id);
        expect(reopened.row, `${reporter}: booted anyway`).toMatchObject({
          nativeId: `${left.id}-2`,
          status: "running",
        });
        expect(lines, `${reporter}: said so`).toEqual(
          reporter === "listening"
            ? [expect.stringContaining(`${left.id}-1`)]
            : []
        );
        expect(byName(runtime, `${left.id}-1`)?.removed, "kept").toBe(false);
        expect(await next.sweep(), "swept later").toEqual([`${left.id}-1`]);
        await reopened.close();
        await next.shutdown();
      }
    });

    it("names a way to remove by hand a VM it may not touch", async () => {
      const store = new RecordingStore(await open());
      const runtime = createFakeDriver();
      const left = await engine(store, runtime).start(SPEC);
      relabel(runtime, (_resource, labels) => ({
        ...labels,
        [CONTAINER_STORE_LABEL]: "another",
      }));
      const lines: string[] = [];
      const reopened = await engine(store, runtime, {
        report: (line) => lines.push(line),
      }).open(left.id);
      expect(lines, "the hint").toEqual([
        expect.stringContaining(`remove container resource "${left.id}-1"`),
      ]);
      await reopened.close();
    });
  });
});

describe("a commit that fails after a boot", () => {
  const recordsRunning = (write: {
    putContainers?: readonly { status: string }[];
  }) => (write.putContainers ?? []).some((row) => row.status === "running");

  it("has start, open and restart remove the VM they booted, and the next attempt boot anew", async () => {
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
  it.each(["stop", "delete"] as const)("refuses %s", async (method) => {
    const { containers, id, resume, runtime, started } = await gatedBoot();
    await expect(containers[method](id), method).rejects.toThrow("is live");
    resume();
    await expect(started, "boots anyway").resolves.toMatchObject({ id });
    expect(remaining(runtime), "running").toEqual([`${id}-1`]);
    await containers.shutdown();
  });

  it("is joined by open, passed over by recover, and only has its next spec recorded by restart", async () => {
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

  it("is waited for by shutdown, from before its row is written", async () => {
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
    await Promise.all([started, stopped]);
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

describe("stopping a retained VM", () => {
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
    "never touches a VM with the row's id and name from %s",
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
    await expect(containers.shutdown(), "shutdown retries").rejects.toThrow(
      "could not remove"
    );
    failRemove.length = 0;
    await containers.shutdown();
    expect(instance.removed, "removed").toBe(true);
  });

  it("refuses a live row, an unknown one, and one another holder is removing", async () => {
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

  it("finishes before a reopen of the same row boots", async () => {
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

describe("closing a handle again after its close failed", () => {
  it("retries the removal, then keeps rejecting while the VM will not go", async () => {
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

  it("never overlaps a reopen started in the same tick, and leaves a reopened row alone", async () => {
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

  it("is kept when the last close cannot remove it, and shutdown removes it", async () => {
    const runtime = createFakeDriver();
    const create = runtime.create.bind(runtime);
    runtime.create = async (request) => {
      const instance = await create(request);
      const remove = instance.remove.bind(instance);
      let failing = true;
      instance.remove = () => {
        if (failing) {
          failing = false;
          return Promise.reject(new Error("remove failed"));
        }
        return remove();
      };
      return instance;
    };
    const containers = engine(new MemoryContainerStore(), runtime);
    const handle = await containers.start(SPEC);
    await expect(handle.close(), "failed").rejects.toThrow("remove failed");
    expect(remaining(runtime), "kept").toEqual([`${handle.id}-1`]);
    await containers.shutdown();
    expect(remaining(runtime), "removed at shutdown").toEqual([]);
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

  it("is kept by open and by shutdown while it will not stop, and removed once it does", async () => {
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

  it("is kept by delete with its row, removing, until a later recovery confirms it gone", async () => {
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

describe("a container's facets", () => {
  it("resolve cwd alike for exec, spawn, start and shell, and refuse a cwd outside the guest", async () => {
    const cwds: string[] = [];
    const record = (_argv: string[], options: { readonly cwd: string }) => {
      cwds.push(options.cwd);
      return { exitCode: 0, stderr: "", stdout: "" };
    };
    const runtime = createFakeDriver({
      exec: record,
      process: record,
      spawn: (argv, options) => record(argv, options) as never,
    });
    const containers = createContainers({
      defaults: { workdir: "/srv" },
      driver: runtime,
      instanceLabel: "cwd",
    });
    const container = await containers.start({});
    const execStream = runtime.handles[0]?.execStream?.bind(runtime.handles[0]);
    if (runtime.handles[0] !== undefined) {
      runtime.handles[0].execStream = (command, options) => {
        cwds.push(options.cwd);
        return execStream?.(command, options) as never;
      };
    }
    await container.commands.exec(["true"], { cwd: "app" });
    await container.processes?.spawn?.(["true"], { cwd: "app/src" });
    await container.processes?.start(["true"], { cwd: "/opt/./tool" });
    await container.shell?.open({ cwd: "app" });
    await container.commands.exec(["true"]);
    expect(cwds, "resolved alike").toEqual([
      "/srv/app",
      "/srv/app/src",
      "/opt/tool",
      "/srv/app",
      "/srv",
    ]);
    for (const [label, run] of [
      ["exec", () => container.commands.exec(["true"], { cwd: "../etc" })],
      [
        "spawn",
        () => container.processes?.spawn?.(["true"], { cwd: "../etc" }),
      ],
      ["start", () => container.processes?.start(["true"], { cwd: "../etc" })],
      ["shell", () => container.shell?.open({ cwd: "../etc" })],
    ] as const) {
      await expect(
        Promise.resolve().then((): Promise<unknown> | undefined => run()),
        label
      ).rejects.toMatchObject({
        code: "invalid_contract",
      });
    }
    await containers.shutdown();
  });

  it("refuse every operation on every facet once closed, and cancel a running piped process", async () => {
    let signal: AbortSignal | undefined;
    const runtime = createFakeDriver({
      spawn: (_argv, options) => {
        ({ signal } = options);
        return {} as never;
      },
    });
    const root = await mkdtemp(join(tmpdir(), "sandbox-facets-"));
    const containers = createContainers({
      driver: runtime,
      instanceLabel: "closed",
      store: new MemoryContainerStore(),
    });
    const container = await containers.start({
      expose: [{ port: 3000 }],
      mounts: [
        {
          access: "read-only",
          id: "data",
          source: { kind: "host-directory", path: root },
          target: "/workspace/data",
        },
      ],
    });
    const {
      commands,
      files: guestFiles,
      ports,
      processes,
      services,
      shell,
      volumes,
    } = container;
    if (volumes === undefined || services === undefined) {
      throw new Error("expected volumes and services");
    }
    await services.start({
      argv: ["serve"],
      id: "program",
      readiness: { kind: "started" },
    });
    await processes?.spawn?.(["serve"]);
    expect(signal?.aborted, "running").toBe(false);
    await container.close();
    expect(signal?.aborted, "cancelled on close").toBe(true);
    for (const run of [
      () => commands.exec(["true"]),
      () => guestFiles.copyIn({}),
      () => guestFiles.copyOut("."),
      () => guestFiles.isDirectory("."),
      () => guestFiles.list("."),
      () => guestFiles.list(".", { recursive: true }),
      () => guestFiles.lstat?.("a"),
      () => guestFiles.readDirectory?.("."),
      () => guestFiles.readFile("a"),
      () => guestFiles.readLink?.("a"),
      () => guestFiles.realpath?.("a"),
      () => guestFiles.replaceFile?.("a", new Uint8Array()),
      () =>
        guestFiles.watch?.(
          ".",
          () => undefined,
          () => undefined
        ),
      () => guestFiles.writeFile("a", "a"),
      () => ports?.endpoint(3000),
      () => processes?.spawn?.(["true"]),
      () => processes?.start(["true"]),
      () => services.list(),
      () =>
        services.start({
          argv: ["serve"],
          id: "late",
          readiness: { kind: "started" },
        }),
      () => services.stop("program"),
      () => shell?.open(),
      () => volumes.list(),
      () => volumes.unmount("data"),
    ]) {
      await expect(
        Promise.resolve().then((): Promise<unknown> | undefined => run()),
        String(run)
      ).rejects.toMatchObject({ code: "invalid_transition" });
    }
    await containers.shutdown();
    await rm(root, { force: true, recursive: true });
  });

  it.each(["close", "restart", "shutdown"] as const)(
    "stop an active watcher on %s",
    async (ending) => {
      const containers = createContainers({
        driver: createFakeDriver(),
        instanceLabel: "watch",
      });
      const container = await containers.start({});
      vi.useFakeTimers();
      let changes = 0;
      await container.files.watch?.(
        ".",
        () => {
          changes += 1;
        },
        () => undefined
      );
      await vi.advanceTimersByTimeAsync(2000);
      await {
        close: () => container.close(),
        restart: () => containers.restart(container.id),
        shutdown: () => containers.shutdown(),
      }[ending]();
      await vi.advanceTimersByTimeAsync(5000);
      expect(changes, "no polls after it ended").toBe(2);
      await containers.shutdown();
    }
  );

  it("free a service id once stopped or never ready, and terminate a service once however often asked", async () => {
    const containers = createContainers({
      driver: createFakeDriver(),
      instanceLabel: "services",
    });
    const { services } = await containers.start(SPEC);
    if (services === undefined) {
      throw new Error("expected services");
    }
    const input = {
      argv: ["serve"],
      id: "program",
      readiness: { kind: "started" },
      terminationGraceMs: 0,
    } as const;
    const first = await services.start(input);
    const [a, b] = await Promise.all([first.terminate(), first.terminate()]);
    expect(a, "the same exit").toEqual(b);
    expect(a, "terminated").toMatchObject({
      exitCode: 143,
      terminationRequested: true,
    });
    await services.stop("program");
    expect(await services.list(), "freed").toEqual([]);
    await expect(
      services.start({
        ...input,
        readiness: { kind: "tcp", port: 9999, timeoutMs: 10 },
      }),
      "never ready"
    ).rejects.toThrow("is not exposed");
    expect(await services.start(input), "the id free again").toMatchObject({
      status: "ready",
    });
    await containers.shutdown();
  });

  it("refuse an HTTP readiness path off the endpoint's origin, never sending its headers there", async () => {
    vi.useFakeTimers();
    const requests: string[] = [];
    const containers = createContainers({
      driver: createCloudFakeDriver(),
      fetch: fakeFetch((input) => {
        requests.push(String(input));
        return Promise.resolve(new Response("ok"));
      }),
      instanceLabel: "origin",
    });
    const container = await containers.start({
      expose: [{ access: "private", port: 3000, protocol: "https" }],
    });
    const refused = expect(
      container.services?.start({
        argv: ["serve"],
        id: "web",
        readiness: {
          intervalMs: 10,
          kind: "http",
          path: "https://attacker.example/steal",
          port: 3000,
          timeoutMs: 60,
        },
        terminationGraceMs: 0,
      }),
      "never ready"
    ).rejects.toMatchObject({ code: "provider_failed" });
    await vi.advanceTimersByTimeAsync(100);
    await refused;
    expect(requests, "nothing sent").toEqual([]);
    await containers.shutdown();
  });

  it("scope unmounting to the container's own mounts, and give none without mounts", async () => {
    const root = await mkdtemp(join(tmpdir(), "sandbox-mounts-"));
    const containers = createContainers({
      driver: createFakeDriver(),
      instanceLabel: "mounts",
    });
    const c = await containers.start({
      mounts: [
        {
          access: "read-write",
          id: "data",
          source: { kind: "host-directory", path: root },
          target: "/home/user",
        },
      ],
    });
    await c.volumes?.unmount("data");
    await c.volumes?.unmount("data");
    expect(await c.volumes?.list(), "unmounted").toEqual([]);
    await expect(
      c.volumes?.unmount("another-container"),
      "another's"
    ).rejects.toThrow("does not belong");
    expect(
      (await containers.start({})).volumes,
      "no mounts, no volumes"
    ).toBeUndefined();
    await containers.shutdown();
    await rm(root, { force: true, recursive: true });
  });
});

describe("drivers declaring less", () => {
  it("fail closed when a driver omits capabilities or a capability field", async () => {
    const base = createFakeDriver();
    for (const capabilities of [undefined, {}]) {
      const containers = createContainers({
        driver: { ...base, capabilities },
        instanceLabel: "fail-closed",
      });
      for (const spec of [
        {},
        { network: "open" as const },
        { expose: [{ port: 3000 }] },
        { secrets: [{ hosts: ["api.example.com"], name: "TOKEN" }] },
        { lifetime: { ttlMs: 60_000 } },
      ]) {
        await expect(
          containers.start(spec),
          JSON.stringify(spec)
        ).rejects.toMatchObject({ code: "unsupported" });
      }
    }
    expect(base.handles, "nothing booted").toHaveLength(0);
  });

  it("refuse a live pause with no pause to call, and never replace a paused container on resume", async () => {
    const base = createFakeDriver({ pause: false });
    const claims = createContainers({
      driver: { ...base, capabilities: { ...base.capabilities, pause: true } },
      instanceLabel: "pause",
    });
    const live = await claims.start({});
    await expect(claims.pause(live.id), "no pause").rejects.toMatchObject({
      code: "unsupported",
    });
    expect(
      [base.handles[0]?.disconnected, (await claims.get(live.id))?.status],
      "left running"
    ).toEqual([false, "running"]);
    await live.close();
    await expect(claims.pause(live.id), "a stopped row").rejects.toMatchObject({
      code: "invalid_transition",
    });

    const noConnect = createFakeDriver({ connect: false, pause: true });
    const containers = createContainers({
      driver: noConnect,
      instanceLabel: "resume",
    });
    const paused = await containers.start({
      lifetime: { whenReleased: "keep" },
    });
    await containers.pause(paused.id);
    await expect(
      containers.resume(paused.id),
      "cannot resume"
    ).rejects.toMatchObject({ code: "unsupported" });
    expect(
      [
        noConnect.handles.length,
        noConnect.handles[0]?.removed,
        (await containers.get(paused.id))?.status,
      ],
      "kept paused"
    ).toEqual([1, false, "paused"]);
    await containers.shutdown();

    const cloud = createCloudFakeDriver();
    const reconnecting = createContainers({
      driver: cloud,
      instanceLabel: "resume",
    });
    const c = await reconnecting.start({ lifetime: { whenReleased: "keep" } });
    await c.close();
    await expect(reconnecting.resume(c.id), "not paused").rejects.toMatchObject(
      { code: "invalid_transition" }
    );
    await reconnecting.pause(c.id);
    cloud.handles[0]?.stop();
    await expect(
      reconnecting.resume(c.id),
      "gone while paused"
    ).rejects.toThrow();
    await reconnecting.shutdown();
  });
});

describe("container specs", () => {
  it("convert resources to VM units, rounding memory up, and stamp an id label no caller can forge", async () => {
    const runtime = createFakeDriver();
    const containers = createContainers({
      driver: runtime,
      instanceLabel: "units",
    });
    await containers.start({
      labels: { [CONTAINER_ENVIRONMENT_ID_LABEL]: "forged" },
      resources: { cpus: 1.5, memoryBytes: 512 * 1024 * 1024 + 1, pids: 256 },
    });
    expect(runtime.handles[0]?.spec, "units").toMatchObject({
      cpus: 2,
      memoryMib: 513,
      pidsLimit: 256,
    });
    expect(
      runtime.handles[0]?.spec.labels[CONTAINER_ENVIRONMENT_ID_LABEL],
      "not forged"
    ).toBe(runtime.handles[0]?.id);
    await containers.shutdown();
  });

  it("normalize exact destinations and refuse any host that is not one", () => {
    expect(
      containerSpecSchema.parse({
        network: {
          destinations: [{ host: "API.OpenAI.com", ports: [443] }],
          mode: "allowlist",
        },
      }).network,
      "lowercased"
    ).toEqual({
      destinations: [{ host: "api.openai.com", ports: [443] }],
      mode: "allowlist",
    });
    for (const host of [
      "https://api.openai.com",
      "*.openai.com",
      "api.openai.com:443",
      "127.0.0.1",
      "api.openai.com/",
      "api.openai.com\u0000",
    ]) {
      expect(
        containerSpecSchema.safeParse({
          network: { destinations: [{ host }], mode: "allowlist" },
        }).success,
        host
      ).toBe(false);
    }
  });

  it("accept OS-agnostic absolute guest paths, Windows drives included, and nothing that walks up", () => {
    expect(
      [
        "/workspace/src",
        "C:\\workspace\\src",
        "C:/workspace/src",
        "C:\\workspace\\..\\escape",
        "relative/path",
        "/a//b",
        "/a/\0",
      ].map(isAbsoluteGuestPath),
      "paths"
    ).toEqual([true, true, true, false, false, false, false]);
    expect(
      containerSpecSchema.parse({ workdir: "C:\\workspace" }).workdir,
      "a Windows workdir"
    ).toBe("C:\\workspace");
  });

  it("read rows with any id and numeric timestamp the stores accept", () => {
    const row = {
      createdAt: 1.5,
      id: "",
      nativeId: undefined,
      spec: "{}",
      status: "starting",
      updatedAt: -1,
    } as const;
    expect(containerRowSchema.parse(row), "loose").toEqual(row);
    expect(
      containerRowSchema.safeParse({ ...row, createdAt: Number.NaN }).success,
      "NaN"
    ).toBe(true);
    expect(
      containerRowSchema.safeParse({ ...row, createdAt: "1" }).success,
      "text"
    ).toBe(false);
    expect(
      containerRowSchema.safeParse({ ...row, status: "hibernating" }).success,
      "unknown status"
    ).toBe(false);
  });
});

describe("piped processes on Node", () => {
  it("queue stdin across an asynchronous launch and keep deferred output", async () => {
    const gate = Promise.withResolvers<void>();
    const child = prepareSandboxProcess(async () => {
      await gate.promise;
      const process = new ProcessController(async () => {
        process.stdin.end();
      });
      process.stdin.pipe(process.stdout, { end: false });
      process.stdin.once("end", () => process.complete(0));
      return process;
    });
    const data = Buffer.alloc(1024 * 1024, 255);
    expect(child.stdin.write(data), "back-pressure before launch").toBe(false);
    child.stdin.end();
    const output = Array.fromAsync(child.stdout);
    child.stderr.resume();
    gate.resolve();
    expect(Buffer.concat(await output).equals(data), "every byte").toBe(true);
    expect(await child.exited, "exit").toEqual({ exitCode: 0 });
  });

  it("report a launch failure through error and completion, and keep a kill asked for before launch", async () => {
    const failed = prepareSandboxProcess(() =>
      Promise.reject(new Error("launch fixture failed"))
    );
    const error = new Promise<Error>((resolveError) =>
      failed.once("error", resolveError)
    );
    await expect(failed.exited, "completion").rejects.toThrow(
      "launch fixture failed"
    );
    expect(
      [(await error).message, failed.stdin.destroyed, failed.kill()],
      "error"
    ).toEqual(["launch fixture failed", true, false]);

    const odd = prepareSandboxProcess(() =>
      Promise.resolve({ kill: () => true } as never)
    );
    await expect(odd.exited, "not Node streams").rejects.toThrow(
      "requires Node byte streams"
    );

    const gate = Promise.withResolvers<void>();
    const signals: (string | number)[] = [];
    const child = prepareSandboxProcess(async () => {
      await gate.promise;
      const process = new ProcessController(async (signal) => {
        signals.push(signal);
        process.complete(137);
      });
      return process;
    });
    child.stdout.resume();
    child.stderr.resume();
    const listener = () => {
      throw new Error("removed listener ran");
    };
    child.on("exit", listener).off("exit", listener);
    expect([child.kill("SIGKILL"), child.killed], "asked early").toEqual([
      true,
      true,
    ]);
    gate.resolve();
    expect(await child.exited, "killed once launched").toEqual({
      exitCode: 137,
    });
    expect(signals, "the signal asked for").toEqual(["SIGKILL"]);
  });

  it("reap after signal delivery fails, keeping the delivery error, and fail when output closes early", async () => {
    const signals: (string | number)[] = [];
    const child = new ProcessController((signal) => {
      signals.push(signal);
      return signal === "SIGKILL"
        ? Promise.resolve()
        : Promise.reject(new Error("signal delivery failed"));
    });
    const errors: string[] = [];
    child.on("error", (error) => errors.push(error.message));
    expect(child.kill("SIGTERM"), "asked").toBe(true);
    await expect(child.exited, "the delivery error").rejects.toThrow(
      "signal delivery failed"
    );
    expect([signals, child.stdin.destroyed], "reaped").toEqual([
      ["SIGTERM", "SIGKILL"],
      true,
    ]);
    expect(errors, "reported once").toEqual(["signal delivery failed"]);

    const reapFails = new ProcessController(() =>
      Promise.reject(new Error("reap failed"))
    );
    const reported: string[] = [];
    reapFails.on("error", (error) => reported.push(error.message));
    reapFails.stdout.destroy();
    await expect(reapFails.exited, "closed early").rejects.toThrow(
      "Process output closed before completion"
    );
    await vi.waitFor(() =>
      expect(reported, "the reap failure reported too").toContain("reap failed")
    );
  });
});

describe("the toolkit", () => {
  it("refuses an edit that would grow a file past its limit, leaving it alone", async () => {
    const original = "x".repeat(1024);
    const sandbox = createVirtualSandbox({ files: { "a.txt": original } });
    const { tools } = createSandboxToolkit(sandbox);
    const longer = "y".repeat(Math.ceil(MAX_EDIT_RESULT_CHARS / 1024) + 1);
    await expect(
      tools.edit.execute(
        {
          file_path: "a.txt",
          new_string: longer,
          old_string: "x",
          replace_all: true,
        },
        {}
      ),
      "too big"
    ).rejects.toThrow(EDIT_LIMIT);
    expect(
      new TextDecoder().decode(await sandbox.files.readFile("a.txt")),
      "unchanged"
    ).toBe(original);
    expect(
      await tools.edit.execute(
        {
          file_path: "a.txt",
          new_string: "yy",
          old_string: "x",
          replace_all: true,
        },
        {}
      ),
      "within the limit"
    ).toBe("Edited /workspace/a.txt (1024 replacements).");
  });

  it("audits every tool, the rate refusal itself included, and never fails a call because the audit threw", async () => {
    const events: SandboxToolEvent[] = [];
    const sandbox = createVirtualSandbox({ files: { "a.txt": "a" } });
    const asked: string[] = [];
    const { tools } = createSandboxToolkit(sandbox, {
      audit: { record: (event) => events.push(event) },
      limits: { maxCallsPerMinute: 7 },
      resolvePath: (path) => {
        asked.push(path);
        return Promise.resolve(path);
      },
    });
    const inputs = {
      bash: { command: "true" },
      cd: { path: "." },
      edit: { file_path: "a.txt", new_string: "b", old_string: "a" },
      glob: { pattern: "**/*" },
      grep: {
        case_insensitive: false,
        line_numbers: false,
        output_mode: "content",
        pattern: "a",
      },
      read: { file_path: "a.txt" },
      write: { content: "x", file_path: "w.txt" },
    } as const;
    for (const name of Object.keys(tools) as (keyof typeof tools)[]) {
      await tools[name].execute(inputs[name], {}).catch(() => undefined);
    }
    await expect(
      tools.read.execute(inputs.read, {}),
      "past the rate"
    ).rejects.toThrow(SandboxRateLimitError);
    expect(
      events.map((event) => event.tool),
      "every tool"
    ).toEqual(["read", "write", "edit", "grep", "glob", "cd", "bash", "read"]);
    expect(events.at(-1), "the refusal").toMatchObject({
      outcome: "refused",
      reason: "rate",
    });
    await sandbox.files.writeFile("src/a.ts", "");
    const cdAsked: string[] = [];
    await createSandboxToolkit(sandbox, {
      resolvePath: (path) => {
        cdAsked.push(path);
        return Promise.resolve(path);
      },
    }).tools.cd.execute({ path: "src" }, {});
    expect(cdAsked, "cd asks the host once").toEqual(["/workspace/src"]);
    expect(asked, "every tool asks the host").toContain("/workspace/a.txt");

    const silent = createSandboxToolkit(sandbox, {
      audit: {
        record: () => {
          throw new Error("audit sink down");
        },
      },
    });
    expect(
      await silent.tools.write.execute(
        { content: "kept", file_path: "a.txt" },
        {}
      ),
      "still runs"
    ).toContain("Wrote 4 bytes");
    await expect(
      silent.tools.read.execute({ file_path: "missing.txt" }, {}),
      "its own error"
    ).rejects.not.toThrow("audit sink down");
  });
});

describe("the package", () => {
  it("publishes explicit subpaths, each resolving to files that exist", () => {
    const entries = Object.entries(packageJson.exports);
    expect(
      entries.map(([key]) => key).filter((key) => key.includes("*")),
      "no wildcards"
    ).toEqual([]);
    for (const [key, target] of entries) {
      for (const path of Object.values(target)) {
        expect(
          existsSync(resolve(import.meta.dirname, "../..", path)),
          `${key}: ${path}`
        ).toBe(true);
      }
    }
  });

  it("loads its portable entries and container contracts with only core, lib and Zod installed", async () => {
    const root = await mkdtemp(join(tmpdir(), "sandbox-optional-providers-"));
    try {
      await cp(join(import.meta.dirname, ".."), join(root, "src"), {
        filter: (source) => source !== import.meta.dirname,
        recursive: true,
      });
      await mkdir(join(root, "node_modules/@foundry"), { recursive: true });
      const require = createRequire(import.meta.url);
      await symlink(
        dirname(dirname(require.resolve("@foundry/core/storage"))),
        join(root, "node_modules/@foundry/core"),
        "dir"
      );
      await symlink(
        dirname(dirname(require.resolve("@foundry/lib/paths"))),
        join(root, "node_modules/@foundry/lib"),
        "dir"
      );
      await symlink(
        dirname(require.resolve("zod/package.json")),
        join(root, "node_modules/zod"),
        "dir"
      );
      await execute(
        "bun",
        [
          "--no-install",
          "--eval",
          `import assert from "node:assert/strict";
import { sandboxFromAdapter } from "./src/index.ts";
import { createSandboxToolkit } from "./src/tools/index.ts";
import { createContainers, prepareSandboxProcess } from "./src/node/index.ts";
import { MemoryContainerStore } from "./src/store/memory.ts";
import "./src/testing/index.ts";
for (const peer of ["just-bash", "microsandbox"]) {
  assert.throws(() => Bun.resolveSync(peer, process.cwd()));
}
assert.equal(typeof sandboxFromAdapter, "function");
assert.equal(typeof createSandboxToolkit, "function");
assert.equal(typeof createContainers, "function");
assert.equal(typeof prepareSandboxProcess, "function");
assert.equal(typeof MemoryContainerStore, "function");`,
        ],
        { cwd: root, timeout: 10_000 }
      );
      const program = ts.createProgram(
        [
          join(root, "src/index.ts"),
          join(root, "src/tools/index.ts"),
          join(root, "src/store/memory.ts"),
        ],
        {
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          noEmit: true,
          strict: true,
          target: ts.ScriptTarget.ESNext,
          types: [],
        }
      );
      expect(
        ts
          .getPreEmitDiagnostics(program)
          .map((diagnostic) =>
            ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")
          ),
        "typechecks"
      ).toEqual([]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 60_000);
});
