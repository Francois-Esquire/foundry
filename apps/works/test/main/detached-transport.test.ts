import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  connectRemoteDesktopClient,
  createMemoryDesktopRelayPair,
  RemoteDesktopError,
  RemoteDesktopHost,
} from "~/main/api/desktop-relay";
import {
  createDetachedWorksClient,
  createUnixSocketFetch,
} from "~/main/api/detached-client";
import {
  createDetachedWorksFetchHandler,
  DETACHED_RPC_PREFIX,
} from "~/main/api/detached-server";
import { startWorksDaemon } from "~/main/daemon";
import type { ThemeSnapshot } from "~/shared/theme";
import { openFakeVault } from "../helpers/fake-api";
import { COMPOSED_WORKS_TIMEOUT_MS, composeTestWorks } from "../helpers/works";

const ELECTRON_IMPORT = /from\s+["']electron["']/;
const ELECTRON_REQUIRE = /require\(["']electron["']\)/;

async function tempDir(prefix: string) {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  onTestFinished(() =>
    rm(directory, { force: true, maxRetries: 5, recursive: true })
  );
  return directory;
}

describe("Detached Works Control-Plane Transport and Remote Desktop Relay", () => {
  it("keeps daemon, detached transport, and remote desktop relay free of electron imports", async () => {
    for (const rel of [
      "../../src/main/daemon.ts",
      "../../src/main/api/detached-server.ts",
      "../../src/main/api/detached-client.ts",
      "../../src/main/api/desktop-relay.ts",
    ]) {
      const source = await readFile(
        path.resolve(import.meta.dirname, rel),
        "utf8"
      );
      expect(source, rel).not.toMatch(ELECTRON_IMPORT);
      expect(source, rel).not.toMatch(ELECTRON_REQUIRE);
    }
  });

  it(
    "serves unary and streaming Works oRPC over Fetch transport with bearer auth and CORS allowlists",
    async () => {
      const directory = await tempDir("works-detached-fetch-");
      const vault = await openFakeVault();
      const desktopRelay = new RemoteDesktopHost();
      const { works } = await composeTestWorks(directory, {
        theme: desktopRelay.theme,
      });
      try {
        const token = "detached-test-token-0123456789";
        const handler = createDetachedWorksFetchHandler({
          allowedOrigins: ["https://works.local"],
          context: { ...works.rpc, vault },
          desktopRelay,
          token,
        });

        // Health endpoint reports desktop attachment status and respects CORS allowlist
        const health = await handler(
          new Request("http://works.local/health", {
            headers: { origin: "https://works.local" },
          })
        );
        expect(health.status).toBe(200);
        expect(health.headers.get("access-control-allow-origin")).toBe(
          "https://works.local"
        );
        expect(await health.json()).toEqual({
          desktopAttached: false,
          ok: true,
        });

        // Unlisted origin receives no CORS header
        const unlisted = await handler(
          new Request("http://works.local/health", {
            headers: { origin: "https://evil.example" },
          })
        );
        expect(unlisted.headers.get("access-control-allow-origin")).toBeNull();

        // Missing or wrong bearer token is refused with 401
        const missingAuth = await handler(
          new Request(`http://works.local${DETACHED_RPC_PREFIX}/modules/list`, {
            method: "POST",
          })
        );
        expect(missingAuth.status).toBe(401);
        const wrongAuth = await handler(
          new Request(`http://works.local${DETACHED_RPC_PREFIX}/modules/list`, {
            headers: { authorization: "Bearer wrong-token" },
            method: "POST",
          })
        );
        expect(wrongAuth.status).toBe(401);

        // Typed oRPC client drives unary + streaming procedures end-to-end
        const client = createDetachedWorksClient({
          fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
            handler(new Request(input, init))) as typeof fetch,
          token,
          url: `http://works.local${DETACHED_RPC_PREFIX}`,
        });

        const created = await client.modules.create({
          name: "Detached Fetch App",
        });
        expect(created.name).toBe("Detached Fetch App");
        const listed = await client.modules.list();
        expect(listed.map((entry) => entry.id)).toContain(created.id);

        const power = await client.power.set({ id: created.id, on: false });
        expect(power.on).toBe(false);

        const controller = new AbortController();
        const vaultStream = await client.vault.watch(undefined, {
          signal: controller.signal,
        });
        const firstStatus = await vaultStream.next();
        expect(firstStatus.done).toBe(false);
        if (!firstStatus.done) {
          expect(firstStatus.value.fields.gateway).toBeDefined();
        }
        controller.abort();
        await vaultStream.return();
      } finally {
        desktopRelay.detach();
        await works.close();
      }
    },
    COMPOSED_WORKS_TIMEOUT_MS
  );

  it("relays desktop calls and theme streams over JSON frames and rejects cleanly on disconnect", async () => {
    const host = new RemoteDesktopHost({ timeoutMs: 2000 });
    expect(host.available()).toBe(false);
    await expect(
      host.call("notifications.show", { title: "Offline" })
    ).rejects.toMatchObject({ code: "desktop-unavailable" });

    const { client: clientTransport, host: hostTransport } =
      createMemoryDesktopRelayPair();
    let emitTheme: ((snapshot: ThemeSnapshot) => void) | undefined;
    const themeQueue: ThemeSnapshot[] = [
      { effective: "dark", mode: "dark", revision: 1 },
    ];
    let holdCallResolve: (() => void) | undefined;

    const detachHost = host.attach(hostTransport);
    const connected = connectRemoteDesktopClient(clientTransport, {
      handlers: {
        "clipboard.read": () =>
          Promise.resolve({ text: "remote clip", truncated: false }),
        "dialogs.open": () =>
          new Promise((resolve) => {
            holdCallResolve = () => resolve({ canceled: true, files: [] });
          }),
        "notifications.show": (params) =>
          Promise.resolve({
            delivered: true,
            id: `remote:${(params as { title: string }).title}`,
          }),
      },
      theme: {
        async *watch(signal?: AbortSignal) {
          while (!signal?.aborted) {
            const next = themeQueue.shift();
            if (next !== undefined) {
              yield next;
              continue;
            }
            const pushed = await new Promise<ThemeSnapshot | null>(
              (resolve) => {
                const onAbort = () => resolve(null);
                signal?.addEventListener("abort", onAbort, { once: true });
                emitTheme = (snapshot) => {
                  signal?.removeEventListener("abort", onAbort);
                  resolve(snapshot);
                };
              }
            );
            if (pushed === null) {
              return;
            }
            yield pushed;
          }
        },
      },
    });

    expect(host.available()).toBe(true);

    // Theme stream relays snapshots pushed from the remote client
    const themeAbort = new AbortController();
    const themeIter = host.theme
      .watch(themeAbort.signal)
      [Symbol.asyncIterator]();
    expect((await themeIter.next()).value).toEqual({
      effective: "dark",
      mode: "dark",
      revision: 1,
    });
    const nextTheme = themeIter.next();
    emitTheme?.({ effective: "light", mode: "light", revision: 2 });
    expect((await nextTheme).value).toEqual({
      effective: "light",
      mode: "light",
      revision: 2,
    });
    themeAbort.abort();

    // JSON-serialized RPC calls succeed across the relay
    expect(await host.call("notifications.show", { title: "Hello" })).toEqual({
      delivered: true,
      id: "remote:Hello",
    });
    expect(await host.call("clipboard.read", {})).toEqual({
      text: "remote clip",
      truncated: false,
    });

    // Unsupported desktop surface fails with desktop-unavailable
    await expect(
      host.call("clipboard.write", { text: "nope" })
    ).rejects.toMatchObject({ code: "desktop-unavailable" });

    // Disconnecting mid-call immediately rejects in-flight work
    const inflight = host.call("dialogs.open", {});
    await new Promise((resolve) => setTimeout(resolve, 10));
    connected.close();
    await expect(inflight).rejects.toBeInstanceOf(RemoteDesktopError);
    await expect(inflight).rejects.toMatchObject({
      code: "desktop-unavailable",
    });
    expect(host.available()).toBe(false);
    holdCallResolve?.();
    detachHost();
  });

  it(
    "runs a headless Works daemon over a 0600 Unix Domain Socket and serves authenticated oRPC clients",
    async () => {
      const directory = await tempDir("works-uds-daemon-");
      const socketPath = path.join(directory, "works.sock");
      const daemon = await startWorksDaemon({
        listen: { kind: "unix", socketPath },
        moduleRoot: path.join(directory, "modules"),
        print: () => undefined,
        userData: directory,
      });

      try {
        const info = await stat(socketPath);
        expect(info.mode % 0o1000).toBe(0o600);

        const udsFetch = createUnixSocketFetch(socketPath);
        const healthBefore = await udsFetch("http://works.local/health");
        expect(await healthBefore.json()).toEqual({
          desktopAttached: false,
          ok: true,
        });

        const { client: clientTransport, host: hostTransport } =
          createMemoryDesktopRelayPair();
        const detach = daemon.desktopRelay.attach(hostTransport);
        const healthAttached = await udsFetch("http://works.local/health");
        expect(await healthAttached.json()).toEqual({
          desktopAttached: true,
          ok: true,
        });

        const client = createDetachedWorksClient({
          fetch: udsFetch,
          token: daemon.token,
          url: daemon.rpcUrl,
        });
        const created = await client.modules.create({ name: "UDS Daemon App" });
        expect(created.name).toBe("UDS Daemon App");
        expect(
          (await client.modules.list()).map((entry) => entry.name)
        ).toContain("UDS Daemon App");

        // Unauthenticated client over UDS is still rejected
        const unauth = await udsFetch(
          `http://works.local${DETACHED_RPC_PREFIX}/modules/list`,
          { method: "POST" }
        );
        expect(unauth.status).toBe(401);

        clientTransport.close();
        detach();
      } finally {
        await daemon.close();
      }

      // Closing the daemon removes the Unix socket file cleanly
      await expect(stat(socketPath)).rejects.toThrow();
    },
    COMPOSED_WORKS_TIMEOUT_MS
  );
});
