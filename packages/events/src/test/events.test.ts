import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Events, observe, subscribe } from "@foundry/events";
import { MemoryEventStore } from "@foundry/events/store/memory";
import { SqliteEventStore } from "@foundry/events/store/sqlite";
import { eventTables } from "@foundry/events/store/tables";
import { libsqlDatabases } from "@foundry/lib/testing";
import { describe, expect, expectTypeOf, it, vi } from "vitest";

const files = libsqlDatabases("file", {
  name: "events",
  tables: [...eventTables],
});
const scope = "default";
interface Sync {
  "sync.finished": { count: number };
  "sync.started": undefined;
}

describe.each(["memory", "sqlite"] as const)("%s events", (backend) => {
  it("delivers one event to three consumers and retries only the failed delivery", async () => {
    const store =
      backend === "memory"
        ? new MemoryEventStore()
        : new SqliteEventStore({ database: await files.open(), scope });
    const warnings: string[] = [];
    const {
      emit,
      observe: watch,
      subscribe: listen,
    } = new Events<Sync>({
      onError: (message) => warnings.push(message),
      store,
    });
    const ids: string[] = [];
    let tries = 0;
    const off = listen(
      (event) => {
        ids.push(event.id);
        throw new Error("view closed");
      },
      { types: ["sync.finished"] }
    );
    const a = await watch(
      (event) => {
        expectTypeOf(event.data).toEqualTypeOf<{ count: number }>();
        expect(event.data.count).toBe(2);
        ids.push(event.id);
      },
      { name: "a", types: ["sync.finished"] }
    );
    const b = await watch(
      (event) => {
        ids.push(event.id);
        tries += 1;
        if (tries === 1) {
          throw new Error("retry");
        }
      },
      { name: "b", types: ["sync.finished"] }
    );
    try {
      await emit("sync.started");
      const data = { count: 2 };
      const accepted = emit("sync.finished", data);
      data.count = 4;
      await accepted;
      await vi.waitFor(() => expect(ids).toHaveLength(4), { timeout: 4000 });
      expect(new Set(ids).size).toBe(1);
      expect(tries).toBe(2);
      expect(warnings).toHaveLength(2);
      await vi.waitFor(async () =>
        expect((await store.status()).observers.map((o) => o.pending)).toEqual([
          0, 0,
        ])
      );
    } finally {
      off();
      await a.remove();
      await b.close();
    }
    expect((await store.listObservers()).map((o) => o.name)).toEqual(["b"]);
  });
  it("keeps concurrent writes distinct while observers are consuming them", async () => {
    const store =
      backend === "memory"
        ? new MemoryEventStore()
        : new SqliteEventStore({ database: await files.open(), scope });
    const events = new Events<Sync>({ store });
    const received: number[] = [];
    const handle = await events.observe(
      ({ data }) => {
        received.push(data.count);
      },
      { name: "totals", types: ["sync.finished"] }
    );
    try {
      const counts = Array.from({ length: 10 }, (_, index) => index);
      await Promise.all(
        counts.map((count) => events.emit("sync.finished", { count }))
      );
      await vi.waitFor(() => {
        expect(received).toHaveLength(counts.length);
        expect(received).toEqual(expect.arrayContaining(counts));
      });
    } finally {
      await handle.remove();
    }
  });

  it("keeps another handler's running and pending work during registration", async () => {
    const store =
      backend === "memory"
        ? new MemoryEventStore()
        : new SqliteEventStore({ database: await files.open(), scope });
    const events = new Events<Sync>({ store });
    const blocked = Promise.withResolvers<void>();
    let calls = 0;
    const a = await events.observe(
      async () => {
        calls += 1;
        await blocked.promise;
      },
      { name: "a" }
    );
    try {
      await events.emit("sync.started");
      await vi.waitFor(() => expect(calls).toBe(1));
      const b = await events.observe(() => undefined, { name: "b" });
      await events.emit("sync.started");
      await b.remove();
      blocked.resolve();
      await vi.waitFor(() => expect(calls).toBe(2));
      expect((await store.status()).failedDeliveries).toEqual([]);
    } finally {
      blocked.resolve();
      await a.close();
    }
  });
});

it("recovers a separate process’s committed work with no listener replay", async () => {
  const db = await files.open();
  const events = new Events<Sync>({
    store: new SqliteEventStore({ database: db, scope }),
  });
  const old = await events.observe(() => undefined, { name: "resume" });
  await old.close();
  const writer = fileURLToPath(
    new URL("./fixtures/writer.ts", import.meta.url)
  );
  execFileSync("bun", ["--no-env-file", writer, files.path(db)], {
    timeout: 10_000,
  });
  const database = await files.reopen(db);
  const next = new Events<Sync>({
    store: new SqliteEventStore({ database, scope }),
  });
  const seen: string[] = [];
  const off = next.subscribe(() => {
    seen.push("live");
  });
  const resumed = await next.observe(
    (event) => {
      seen.push(event.type);
    },
    { name: "resume" }
  );
  try {
    await vi.waitFor(() => expect(seen).toEqual(["sync.started"]));
    await old.remove();
  } finally {
    off();
    await resumed.remove();
  }
});

it("rejects invalid and oversized payloads", async () => {
  const database = await files.open();
  const events = new Events({
    maxBytes: 256,
    store: new SqliteEventStore({ database, scope }),
  });
  await expect(events.emit("x", Number.NaN)).rejects.toThrow();
  await expect(events.emit("x", "x".repeat(300))).rejects.toThrow();
});
it("shares registrations between instance and functional calls and distinguishes absent data from null", async () => {
  const events = new Events<{ empty: undefined; explicit: null }>();
  const received: unknown[] = [];
  const off = subscribe(events, (event) => {
    received.push(event.data);
  });
  const handle = await observe(
    events,
    (event) => {
      received.push(event.data);
    },
    { types: ["explicit"] }
  );
  try {
    await events.emit("empty");
    await events.emit("explicit", null);
    await vi.waitFor(() => expect(received).toEqual([undefined, null, null]));
  } finally {
    off();
    await handle.remove();
  }
});
