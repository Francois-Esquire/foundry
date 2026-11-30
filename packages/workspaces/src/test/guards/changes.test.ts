import { join } from "node:path";
import type {
  StorageObserver,
  StorageSubscription,
} from "@foundry/core/storage";
import { ReentrantCallError } from "@foundry/lib/turns";
import {
  type ObservedFacts,
  polling,
  directory as portableDirectory,
  Workspaces,
} from "@foundry/workspaces";
import { nodeObserver } from "@foundry/workspaces/node/watch";
import { MemoryWorkspaceStore } from "@foundry/workspaces/store/memory";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeRoot, tempDirectory } from "../helpers/disk";
import {
  createConfinedMemoryFs,
  delegate,
  directoryFacts,
  hosted,
  memory,
  nextChange,
  one,
  recordChanges,
  scriptedMemory,
} from "../helpers/host";

afterEach(() => {
  vi.useRealTimers();
});

function watchedMemory() {
  let signal: () => void = () => undefined;
  let entries: readonly ObservedFacts[] = [];
  const planned: (() => Promise<readonly ObservedFacts[]>)[] = [];
  const scans: string[] = [];
  const log: string[] = [];
  const errors: unknown[] = [];
  let onScan: () => void = () => undefined;
  let onClose: () => void = () => undefined;
  const workspaces = new Workspaces({
    observe: true,
    onError: (error) => {
      errors.push(error);
    },
  }).extend(
    memory(() => ({
      scan() {
        scans.push("scan");
        onScan();
        return planned.shift()?.() ?? Promise.resolve(entries);
      },
      watch(changed: () => void): Promise<StorageSubscription> {
        signal = changed;
        log.push("subscribed");
        return Promise.resolve({
          close: () => {
            log.push("unsubscribed");
            onClose();
            return Promise.resolve();
          },
        });
      },
    }))
  );
  return {
    errors,
    hold() {
      const started = Promise.withResolvers<void>();
      const result = Promise.withResolvers<readonly ObservedFacts[]>();
      planned.push(() => {
        started.resolve();
        return result.promise;
      });
      return { result, started: started.promise };
    },
    load: () => workspaces.load({ memory: "watched" }),
    log,
    plan(scan: () => Promise<readonly ObservedFacts[]>) {
      planned.push(scan);
    },
    scans,
    set: (next: readonly ObservedFacts[]) => {
      entries = next;
    },
    setOnClose(callback: () => void) {
      onClose = callback;
    },
    setOnScan(callback: () => void) {
      onScan = callback;
    },
    signal: () => {
      signal();
    },
    workspaces,
  };
}

describe("observation", () => {
  it("coalesces a burst of signals into one scan and stops at close", async () => {
    vi.useFakeTimers();
    const watched = watchedMemory();
    const workspace = await watched.load();
    const changes = recordChanges(watched.workspaces);
    watched.scans.length = 0;

    watched.set([directoryFacts("empty")]);
    const added = nextChange(watched.workspaces);
    watched.signal();
    watched.signal();
    watched.signal();
    await vi.advanceTimersByTimeAsync(50);
    await added;
    expect(watched.scans, "one scan for the burst").toEqual(["scan"]);

    watched.signal();
    await vi.advanceTimersByTimeAsync(50);
    await workspace.refresh();
    expect(watched.scans, "watcher pass and barrier").toEqual([
      "scan",
      "scan",
      "scan",
    ]);
    expect(
      changes.map((change) => [change.action, change.entry.path]),
      "only the difference is published"
    ).toEqual([["add", "empty"]]);

    watched.signal();
    await watched.workspaces.closeAll();
    watched.signal();
    await vi.advanceTimersByTimeAsync(100);
    await workspace.refresh();
    expect(watched.scans, "nothing scans after close").toEqual([
      "scan",
      "scan",
      "scan",
      "scan",
    ]);
    expect(watched.log).toEqual(["subscribed", "unsubscribed"]);
  });

  it("rescans when a signal arrives during an external refresh", async () => {
    vi.useFakeTimers();
    const watched = watchedMemory();
    const workspace = await watched.load();
    const held = watched.hold();

    const refreshing = workspace.refresh();
    await held.started;
    watched.set([directoryFacts("late")]);
    const late = nextChange(watched.workspaces);
    watched.signal();
    await vi.advanceTimersByTimeAsync(50);
    held.result.resolve([]);
    await refreshing;
    await late;

    expect(await workspace.entries()).toEqual([
      expect.objectContaining({ path: "late" }),
    ]);
    await watched.workspaces.closeAll();
  });

  it("answers a refresh queued behind an older watcher scan from the current source", async () => {
    vi.useFakeTimers();
    const watched = watchedMemory();
    const workspace = await watched.load();
    const held = watched.hold();

    watched.signal();
    await vi.advanceTimersByTimeAsync(50);
    await held.started;
    watched.set([directoryFacts("late")]);
    const refreshing = workspace.refresh();
    held.result.resolve([]);

    expect((await refreshing).entries).toEqual([
      expect.objectContaining({ path: "late" }),
    ]);
    await watched.workspaces.closeAll();
  });

  it("keeps a signal that lands during its own scan and drains the last scan before close resolves", async () => {
    vi.useFakeTimers();
    const watched = watchedMemory();
    const workspace = await watched.load();
    const first = watched.hold();

    watched.signal();
    await vi.advanceTimersByTimeAsync(50);
    await first.started;
    watched.set([directoryFacts("socket")]);
    const socket = nextChange(watched.workspaces);
    watched.signal();
    first.result.resolve([]);
    await vi.advanceTimersByTimeAsync(50);
    await socket;
    expect(await workspace.entries(), "pending signal drained").toEqual([
      expect.objectContaining({ path: "socket" }),
    ]);

    const last = watched.hold();
    watched.signal();
    await vi.advanceTimersByTimeAsync(50);
    await last.started;
    watched.setOnClose(() => {
      last.result.resolve([directoryFacts("final")]);
    });
    watched.workspaces.on("change", (change) => {
      watched.log.push(`${change.action} ${change.entry.path}`);
    });
    await watched.workspaces.close(workspace.id);
    watched.log.push("closed");

    expect(watched.log).toEqual([
      "subscribed",
      "unsubscribed",
      "delete socket",
      "add final",
      "closed",
    ]);
  });

  it("reports a failed watcher scan and recovers on the next signal", async () => {
    vi.useFakeTimers();
    const watched = watchedMemory();
    watched.plan(() => Promise.resolve([]));
    watched.plan(() => Promise.reject(new Error("offline")));
    const workspace = await watched.load();
    expect(watched.errors, "initial watcher scan failed").toEqual([
      new Error("offline"),
    ]);

    watched.set([directoryFacts("back")]);
    const recovered = nextChange(watched.workspaces);
    watched.signal();
    await vi.advanceTimersByTimeAsync(50);
    await recovered;

    expect(await workspace.entries()).toEqual([
      expect.objectContaining({ path: "back" }),
    ]);
    await watched.workspaces.closeAll();
  });

  it("opens and closes while every scan receives another signal", async () => {
    vi.useFakeTimers();
    const watched = watchedMemory();
    watched.setOnScan(() => {
      watched.signal();
    });
    const workspace = await watched.load();
    watched.scans.length = 0;

    await vi.advanceTimersByTimeAsync(50);
    await workspace.refresh();
    expect(watched.scans, "watcher pass and barrier").toEqual(["scan", "scan"]);

    await watched.workspaces.closeAll();
    const closed = [...watched.scans];
    await vi.advanceTimersByTimeAsync(200);
    await workspace.refresh();
    expect(watched.scans, "stopped").toEqual([...closed, "scan"]);
  });

  it("stops polling at close and refuses an interval that is not positive and finite", async () => {
    vi.useFakeTimers();
    const ticks: string[] = [];
    const subscription = await polling(100).watch(
      "/root",
      () => {
        ticks.push("tick");
      },
      () => undefined
    );
    await vi.advanceTimersByTimeAsync(200);
    await subscription.close();
    await vi.advanceTimersByTimeAsync(200);

    expect(ticks).toEqual(["tick", "tick"]);
    for (const interval of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => polling(interval), String(interval)).toThrow(
        "Polling interval must be positive"
      );
    }
  });

  it("falls back to polling when the node watcher cannot start on its root", async () => {
    vi.useFakeTimers();
    const root = await makeRoot({});
    const ticks: string[] = [];
    const failures: unknown[] = [];

    const subscription = await nodeObserver.watch(
      join(root, "missing"),
      () => {
        ticks.push("tick");
      },
      (error) => {
        failures.push(error);
      }
    );
    await vi.advanceTimersByTimeAsync(1000);
    await subscription.close();
    await vi.advanceTimersByTimeAsync(2000);

    expect(failures).toMatchObject([{ code: "ENOENT" }]);
    expect(ticks).toEqual(["tick"]);
  });

  it("does not publish a save again from the watcher pass that follows it", async () => {
    vi.useFakeTimers();
    let signal: () => void = () => undefined;
    const observer: StorageObserver = {
      watch(_root, changed) {
        signal = changed;
        return Promise.resolve({ close: () => Promise.resolve() });
      },
    };
    const { workspace, workspaces, files } = await hosted(
      { "a.txt": "external" },
      { observe: true, observer }
    );
    const changes = recordChanges(workspaces);

    await workspace.save({
      expectedDigest: one(files).digest,
      fileId: one(files).id,
      text: "saved",
    });
    signal();
    await vi.advanceTimersByTimeAsync(50);
    await workspace.refresh();

    expect(changes.map((change) => change.action)).toEqual(["change"]);
    await workspaces.closeAll();
  });

  it("reports the failure, then polls a root that does not exist until closed", async () => {
    vi.useFakeTimers();
    try {
      const signals: string[] = [];
      const subscription = await nodeObserver.watch(
        join(await tempDirectory("watch"), "missing"),
        () => {
          signals.push("changed");
        },
        (error) => {
          signals.push(`failed ${(error as { code?: string }).code}`);
        }
      );
      await vi.advanceTimersByTimeAsync(1000);
      expect(signals, "polled after failing").toEqual([
        "failed ENOENT",
        "changed",
      ]);
      await subscription.close();
      await vi.advanceTimersByTimeAsync(5000);
      expect(signals.length, "closed").toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("change delivery", () => {
  it("publishes nothing when the registration commit fails", async () => {
    const store = delegate(new MemoryWorkspaceStore(), {
      commit: () => Promise.reject(new Error("refused")),
    });
    const scripted = scriptedMemory(store, () => undefined);
    const published = recordChanges(scripted.workspaces);

    await expect(scripted.load()).rejects.toThrow("refused");
    expect(published).toEqual([]);
  });

  it("isolates listener errors and payload mutation from the catalog and other listeners", async () => {
    const store = new MemoryWorkspaceStore();
    const errors: unknown[] = [];
    const asyncReported = Promise.withResolvers<void>();
    const scripted = scriptedMemory(store, (error) => {
      errors.push(error);
      if ((error as Error).message === "async listener") {
        asyncReported.resolve();
      }
    });
    scripted.workspaces.on("change", () => {
      throw new Error("sync listener");
    });
    scripted.workspaces.on("change", () =>
      Promise.reject(new Error("async listener"))
    );
    scripted.workspaces.on("change", ({ entry }) => {
      Object.assign(entry, { updatedAt: 0 });
    });
    const published = recordChanges(scripted.workspaces);

    const workspace = await scripted.load();
    await asyncReported.promise;

    expect(published).toEqual(
      (await store.listEntries(workspace.id)).map((entry) => ({
        action: "add",
        entry,
      }))
    );
    expect(published[0]?.entry.updatedAt).toBeGreaterThan(0);
    expect(errors).toEqual([
      new Error("sync listener"),
      new Error("async listener"),
    ]);
  });

  it("injects deterministic clock/id and drains async listeners via drain() and waitUntil", async () => {
    let tick = 1_700_000_000_000;
    let seq = 0;
    const tracked: Promise<unknown>[] = [];
    const { fs } = createConfinedMemoryFs(
      { "/det/readme.md": "hi" },
      { extraDirs: ["/det"] }
    );
    const workspaces = new Workspaces({
      clock: () => {
        tick += 1000;
        return tick;
      },
      id: () => {
        seq += 1;
        return `det-${seq}`;
      },
      observe: false,
      waitUntil: (promise) => {
        tracked.push(promise);
      },
    }).extend(portableDirectory({ filesystem: fs }));

    const listenerGate = Promise.withResolvers<void>();
    let finished = false;
    workspaces.on("change", async () => {
      await listenerGate.promise;
      finished = true;
    });

    const workspace = await workspaces.load({ path: "/det" });
    expect(workspace.id, "deterministic id").toBe("det-1");
    expect(
      (await workspace.registration()).createdAt,
      "deterministic clock"
    ).toBe(1_700_000_001_000);
    expect(tracked.length, "waitUntil tracked listener").toBeGreaterThan(0);
    expect(finished, "listener still pending").toBe(false);

    const draining = workspaces.drain();
    listenerGate.resolve();
    await draining;
    expect(finished, "drained async listener").toBe(true);
    await workspaces.closeAll();
  });

  it("reports throwing waitUntil without leaking acquired subscriptions or hanging shutdown", async () => {
    const errors: unknown[] = [];
    let closed = 0;
    const runtime = new Workspaces({
      observe: true,
      onError: (error) => {
        errors.push(error);
      },
      waitUntil: () => {
        throw new Error("waitUntil rejected");
      },
    }).extend(
      memory(() => ({
        scan: () => Promise.resolve([]),
        watch: (): Promise<StorageSubscription> =>
          Promise.resolve({
            close: () => {
              closed += 1;
              return Promise.resolve();
            },
          }),
      }))
    );

    const workspace = await runtime.load({ memory: "throwing-wait-until" });
    expect(workspace.id).toBeTruthy();
    await runtime.closeAll();
    expect(closed, "subscription closed cleanly").toBe(1);
    expect(
      errors.some(
        (error) =>
          error instanceof Error && error.message === "waitUntil rejected"
      ),
      "waitUntil failure reported"
    ).toBe(true);
  });

  it("rejects reentrant closeAll() and drain() from change listeners without deadlocking", async () => {
    const errors: unknown[] = [];
    const { fs } = createConfinedMemoryFs(
      { "/reenter/a.txt": "hi" },
      { extraDirs: ["/reenter"], omitRealpath: true }
    );
    const runtime = new Workspaces({
      observe: false,
      onError: (error) => {
        errors.push(error);
      },
    }).extend(portableDirectory({ filesystem: fs }));

    runtime.on("change", () => runtime.closeAll());
    runtime.on("change", async () => {
      await Promise.resolve();
      await runtime.drain();
    });

    await runtime.load({ path: "/reenter" });
    await runtime.drain();
    await runtime.closeAll();

    expect(errors, "reentrancy errors reported").toHaveLength(2);
    for (const error of errors) {
      expect(error).toBeInstanceOf(ReentrantCallError);
    }
  });
});
