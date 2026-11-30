import { createContainers } from "@foundry/sandbox";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import {
  createCloudFakeDriver,
  createFakeDriver,
} from "@foundry/sandbox/testing";
import { describe, expect, it } from "vitest";
import { text } from "./helpers/containers";
import { fakeFetch } from "./helpers/fetch";
import { RecordingStore } from "./helpers/recording-store";

describe("drivers that declare less", () => {
  it("refuses every start when a driver omits capabilities or a capability field", async () => {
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

  it("refuses a live pause with no pause to call, and never replaces a paused container on resume", async () => {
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

describe("containers on a cloud driver", () => {
  it("hands a container between stateless workers, reaches it through private endpoints, and cleans up without an inventory", async () => {
    const store = new RecordingStore(new MemoryContainerStore());
    const failStop: string[] = [];
    const failRemove: string[] = [];
    const driver = createCloudFakeDriver({
      inventory: { failRemove, failStop },
    });
    const requests: { headers: unknown; redirect: unknown; url: string }[] = [];
    const fetch = fakeFetch((input, init) => {
      requests.push({
        headers: init?.headers,
        redirect: init?.redirect,
        url: String(input),
      });
      return Promise.resolve(new Response("ok"));
    });
    const worker = (holder: string) =>
      createContainers({
        driver,
        fetch,
        holder,
        instanceLabel: "cloud",
        store,
      });
    const a = worker("worker-a");
    expect(a.capabilities, "declared capabilities").toMatchObject({
      listing: false,
      mounts: ["volume"],
    });

    const first = await a.start({
      expose: [
        { access: "private", port: 3000, protocol: "https" },
        { access: "public", port: 80, protocol: "http" },
      ],
      image: "ghcr.io/foundry/agent:v1",
      lifetime: {
        idleTimeoutMs: 300_000,
        ttlMs: 3_600_000,
        whenReleased: "keep",
      },
      network: "internet",
      secrets: [{ hosts: ["api.anthropic.com"], name: "ANTHROPIC_API_KEY" }],
    });
    expect(first.row.nativeId, "the driver's own resource name").toBe("sbx-1");
    expect(
      [first.shell, first.storage, first.processes?.spawn],
      "facets the driver lacks"
    ).toEqual([undefined, undefined, undefined]);
    await first.files.writeFile("hello.txt", "persisted in cloud");
    await first.close();
    expect(
      [driver.handles[0]?.disconnected, driver.handles[0]?.removed],
      "released, kept"
    ).toEqual([true, false]);
    await a.shutdown();

    const b = worker("worker-b");
    const writes = store.writes.length;
    const second = await b.open(first.id);
    expect(driver.handles, "reconnected, not recreated").toHaveLength(1);
    expect((await b.get(first.id))?.holder, "claimed by the new worker").toBe(
      "worker-b"
    );
    expect(
      store.writes.slice(writes).flatMap((write) => write.events ?? []),
      "no second start"
    ).toEqual([]);
    expect(
      text(await second.files.readFile("hello.txt")),
      "its files survived"
    ).toBe("persisted in cloud");
    expect(
      await second.ports?.endpoint(3000),
      "a private endpoint carries its credential"
    ).toEqual({
      access: "private",
      headers: { authorization: "Bearer token-sbx-1" },
      protocol: "https",
      url: "https://3000-sbx-1.cloud.sandbox.test",
    });
    expect(
      await second.ports?.endpoint(80),
      "a public endpoint carries none"
    ).toEqual({
      access: "public",
      protocol: "http",
      url: "http://80-sbx-1.cloud.sandbox.test",
    });
    const web = await second.services?.start({
      argv: ["bun", "server.ts"],
      id: "web",
      readiness: {
        intervalMs: 10,
        kind: "http",
        path: "/healthz",
        port: 3000,
        timeoutMs: 1000,
      },
    });
    expect(web?.status, "ready over HTTP").toBe("ready");
    expect(
      requests,
      "the probe stays on the endpoint's origin with its headers"
    ).toEqual([
      {
        headers: { authorization: "Bearer token-sbx-1" },
        redirect: "manual",
        url: "https://3000-sbx-1.cloud.sandbox.test/healthz",
      },
    ]);

    await b.pause(first.id);
    expect(
      (await b.list({ status: "paused" })).map((row) => row.id),
      "paused"
    ).toEqual([first.id]);
    const resumed = await b.resume(first.id);
    expect(
      [resumed.row.status, driver.handles.length],
      "resumed in place"
    ).toEqual(["running", 1]);
    await resumed.close();
    await second.close();

    await b.restart(first.id, {
      image: "ghcr.io/foundry/agent:v2",
      lifetime: { whenReleased: "keep" },
    });
    expect(
      (await b.get(first.id))?.status,
      "a changed spec marks it for replacement"
    ).toBe("restarting");
    const replaced = await b.open(first.id);
    expect(
      driver.handles.map((handle) => [
        handle.id,
        handle.spec.image,
        handle.removed,
      ]),
      "replaced on open"
    ).toEqual([
      ["sbx-1", "ghcr.io/foundry/agent:v1", true],
      ["sbx-2", "ghcr.io/foundry/agent:v2", false],
    ]);
    await replaced.close();

    failStop.push("sbx-2");
    failRemove.push("sbx-2");
    await expect(
      b.stop(first.id),
      "a resource that will not go"
    ).rejects.toMatchObject({ code: "provider_failed" });
    await expect(b.sweep(), "still stuck").rejects.toThrow(
      "could not remove sbx-2"
    );
    failStop.length = 0;
    failRemove.length = 0;
    expect(await b.sweep(), "swept once it goes").toEqual(["sbx-2"]);
    await b.stop(first.id);
    await b.delete(first.id);
    const extra = await b.start({ lifetime: { whenReleased: "keep" } });
    await extra.close();
    await b.stop(extra.id);
    expect(
      [driver.handles.at(-1)?.removed, (await b.get(extra.id))?.status],
      "a kept resource stopped directly"
    ).toEqual([true, "stopped"]);
    await b.delete(extra.id);
    expect(await b.list(), "gone").toEqual([]);
    expect(
      driver.handles.every((handle) => handle.removed),
      "every resource removed"
    ).toBe(true);
    await b.shutdown();
  });
});
