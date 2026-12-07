import {
  CONTAINER_STORE_LABEL,
  type ContainerSpecInput,
  createContainers,
} from "@foundry/sandbox";
import type { ContainerStore } from "@foundry/sandbox/store";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import {
  createFakeDriver,
  type FakeDriver,
  type FakeDriverOptions,
} from "@foundry/sandbox/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  byName,
  containerStores,
  engine,
  relabel,
  remaining,
} from "../helpers/containers";
import { fakeFetch } from "../helpers/fetch";
import { RecordingStore } from "../helpers/recording-store";
import { libsqlDatabases } from "../helpers/sqlite";

const memory = libsqlDatabases("memory");
const files = libsqlDatabases("file");

const STORES = containerStores(memory, files);

const SPEC: ContainerSpecInput = {
  expose: [{ port: 3000 }],
  image: "docker.io/oven/bun:1",
};
const ALPINE = "docker.io/library/alpine:3";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

let open: () => Promise<ContainerStore> = () =>
  Promise.resolve(new MemoryContainerStore());

async function fixture(options: FakeDriverOptions = {}) {
  const runtime = createFakeDriver(options);
  const store = new RecordingStore(await open());
  return { containers: engine(store, runtime), runtime, store };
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

describe.each(STORES)("containers over the %s store", (_name, opener) => {
  beforeEach(() => {
    open = opener;
  });

  describe("races", () => {
    it("shares one start between concurrent opens of a stopped row", async () => {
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

    it("boots anew on an open during the last close, once the stop finishes", async () => {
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

    it("keeps a spec recorded, here or by another instance, while a reopen writes its native name", async () => {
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

    it("boots two instances reopening one row under different native names", async () => {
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

    it("refuses a new row whose generated id is taken, changing nothing", async () => {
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

    it("refuses an open or restart that begins while the row is being removed", async () => {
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

    it("stops a restart whose last handle closes, while it writes or while it boots, leaving no VM", async () => {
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

    it("boots the spec a queued restart left stored when the next gives none", async () => {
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

    it("leaves a row to the instance that opened it while a recovery was judging it", async () => {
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

  describe("store records", () => {
    it("commits a new row once, under its first native name, before the VM boots", async () => {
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

    it("carries each event in the write that enters its status, once, with unique ids", async () => {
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

    it("carries sandbox.destroyed once, and nothing for a claim that changes only its holder", async () => {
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

    it("refuses to write back a row deleted under a live handle", async () => {
      const { containers, store } = await fixture();
      const c = await containers.start(SPEC);
      await store.commit({ deleteContainers: [c.id] });
      await expect(c.close(), "gone").rejects.toThrow("does not exist");
      expect(await store.get(c.id), "not written back").toBeNull();
    });
  });

  describe("reports", () => {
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

describe("services and watchers over time", () => {
  it("waits for readiness, gives up on time, settles exits, and stops polling when the container goes", async () => {
    vi.useFakeTimers();
    let listening = false;
    const containers = createContainers({
      driver: createFakeDriver({ probePort: () => listening }),
      fetch: fakeFetch(() => Promise.reject(new Error("connection refused"))),
      instanceLabel: "clock",
    });
    const container = await containers.start({ expose: [{ port: 3000 }] });
    const { services } = container;
    if (services === undefined) {
      throw new Error("expected services");
    }

    const slow = services.start({
      argv: ["serve"],
      id: "slow",
      readiness: { intervalMs: 100, kind: "tcp", port: 3000, timeoutMs: 1000 },
    });
    await vi.advanceTimersByTimeAsync(250);
    expect((await services.list())[0]?.status, "still starting").toBe(
      "starting"
    );
    listening = true;
    await vi.advanceTimersByTimeAsync(100);
    const ready = await slow;
    expect(
      [ready.status, typeof ready.readyAt],
      "ready once it listens"
    ).toEqual(["ready", "number"]);

    const late = services.start({
      argv: ["serve"],
      id: "late",
      readiness: { kind: "http", port: 3000, timeoutMs: 300 },
      terminationGraceMs: 0,
    });
    const refused = expect(late, "never ready").rejects.toThrow(
      "did not become ready before timeout"
    );
    await vi.advanceTimersByTimeAsync(1000);
    await refused;
    expect(
      (await services.list()).map((each) => each.id),
      "a service that never came up is forgotten"
    ).toEqual(["slow"]);

    let changes = 0;
    await container.files.watch?.(
      ".",
      () => {
        changes += 1;
      },
      () => undefined
    );
    const closed = await container.files.watch?.(
      ".",
      () => {
        changes += 100;
      },
      () => undefined
    );
    await closed?.close();
    await vi.advanceTimersByTimeAsync(2000);
    expect(changes, "guest storage is polled").toBe(2);
    await container.close();
    await vi.advanceTimersByTimeAsync(5000);
    expect(changes, "polling ends with the container").toBe(2);

    const settling = createContainers({
      driver: createFakeDriver({
        process: (argv) => {
          if (argv[0] === "lost") {
            throw new Error("exec session ended without exit event");
          }
          return argv[0] === "crash"
            ? { exitCode: 1, stderr: "boom", stdout: "" }
            : new Promise<never>(() => undefined);
        },
      }),
      instanceLabel: "settling",
    });
    const host = await settling.start({ expose: [{ port: 3000 }] });
    const crashing = host.services?.start({
      argv: ["crash"],
      id: "crash",
      readiness: { kind: "http", port: 3000, timeoutMs: 1000 },
    });
    const exited = expect(crashing, "exits before readiness").rejects.toThrow(
      "exited before readiness"
    );
    await vi.advanceTimersByTimeAsync(10);
    await exited;
    const lost = await host.services?.start({
      argv: ["lost"],
      id: "lost",
      readiness: { kind: "started" },
    });
    expect(
      await lost?.wait(),
      "a lost session settles as killed"
    ).toMatchObject({
      exitCode: 137,
      terminationRequested: false,
    });
    expect(lost?.status, "lost").toBe("exited");
    expect(
      await lost?.terminate(),
      "terminating a settled service"
    ).toMatchObject({ exitCode: 137 });
    const done = await host.services?.start({
      argv: ["crash"],
      id: "done",
      readiness: { kind: "started" },
    });
    expect(await done?.wait(), "output kept apart from control").toMatchObject({
      exitCode: 1,
      stderr: "boom",
      terminationRequested: false,
    });
    const quick = await host.processes?.start(["crash"]);
    expect(
      [await quick?.wait(), quick?.status],
      "a process that exits"
    ).toEqual([{ exitCode: 1, stderr: "boom", stdout: "" }, "exited"]);
    await quick?.terminate();
    await settling.shutdown();
    await containers.shutdown();
  });
});
