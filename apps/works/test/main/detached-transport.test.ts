import { link, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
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
import type { ThemeMode, ThemeSnapshot } from "~/shared/theme";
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

function createControllableTheme(initial: ThemeSnapshot) {
  let current = initial;
  const listeners = new Set<(snapshot: ThemeSnapshot) => void>();
  const publish = (next: ThemeSnapshot) => {
    current = next;
    for (const listener of [...listeners]) {
      listener(next);
    }
  };
  return {
    adopt(mode: ThemeMode | null): Promise<ThemeSnapshot> {
      const nextMode = mode ?? current.mode;
      const effective = nextMode === "auto" ? current.effective : nextMode;
      publish({ effective, mode: nextMode, revision: current.revision + 1 });
      return Promise.resolve(current);
    },
    push: publish,
    set(mode: ThemeMode): Promise<ThemeSnapshot> {
      const effective = mode === "auto" ? "light" : mode;
      publish({ effective, mode, revision: current.revision + 1 });
      return Promise.resolve(current);
    },
    async *watch(signal?: AbortSignal): AsyncGenerator<ThemeSnapshot, void> {
      yield current;
      while (!signal?.aborted) {
        const next = await new Promise<ThemeSnapshot | null>((resolve) => {
          const onAbort = () => {
            listeners.delete(onUpdate);
            resolve(null);
          };
          const onUpdate = (snapshot: ThemeSnapshot) => {
            signal?.removeEventListener("abort", onAbort);
            listeners.delete(onUpdate);
            resolve(snapshot);
          };
          listeners.add(onUpdate);
          signal?.addEventListener("abort", onAbort, { once: true });
        });
        if (next === null) {
          return;
        }
        yield next;
      }
    },
  };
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
        expect(() =>
          createDetachedWorksFetchHandler({
            context: { ...works.rpc, vault },
            token: "",
          })
        ).toThrow();
        expect(() =>
          createDetachedWorksFetchHandler({
            context: { ...works.rpc, vault },
            token: "bad-token ",
          })
        ).toThrow();

        const token = "detached-test-token-0123456789";
        const handler = createDetachedWorksFetchHandler({
          allowedOrigins: ["https://works.local"],
          context: { ...works.rpc, vault },
          desktopRelay,
          token,
        });

        const preflight = await handler(
          new Request(`http://works.local${DETACHED_RPC_PREFIX}/vault/watch`, {
            headers: { origin: "https://works.local" },
            method: "OPTIONS",
          })
        );
        expect(preflight.status).toBe(204);
        expect(preflight.headers.get("access-control-allow-headers")).toContain(
          "last-event-id"
        );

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

  it("relays desktop calls and theme streams over JSON frames, clears stale theme on detach, and surfaces provider errors", async () => {
    const host = new RemoteDesktopHost({ timeoutMs: 2000 });
    expect(host.available()).toBe(false);
    await expect(
      host.call("notifications.show", { title: "Offline" })
    ).rejects.toMatchObject({ code: "desktop-unavailable" });

    // Watching theme with no desktop attached rejects promptly instead of hanging
    const detachedThemeIter = host.theme.watch()[Symbol.asyncIterator]();
    await expect(detachedThemeIter.next()).rejects.toMatchObject({
      code: "desktop-unavailable",
    });

    const { client: clientTransport, host: hostTransport } =
      createMemoryDesktopRelayPair();
    const theme1 = createControllableTheme({
      effective: "dark",
      mode: "dark",
      revision: 1,
    });
    const dialogStarted = Promise.withResolvers<void>();
    let holdCallResolve: (() => void) | undefined;

    const detachHost = host.attach(hostTransport);
    onTestFinished(() => detachHost());
    const connected = connectRemoteDesktopClient(clientTransport, {
      handlers: {
        "clipboard.read": () =>
          Promise.resolve({ text: "remote clip", truncated: false }),
        "dialogs.open": () =>
          new Promise((resolve) => {
            dialogStarted.resolve();
            holdCallResolve = () => resolve({ canceled: true, files: [] });
          }),
        "notifications.show": (params) =>
          Promise.resolve({
            delivered: true,
            id: `remote:${(params as { title: string }).title}`,
          }),
      },
      theme: theme1,
    });
    onTestFinished(() => connected.close());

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
    theme1.push({ effective: "light", mode: "light", revision: 2 });
    expect((await nextTheme).value).toEqual({
      effective: "light",
      mode: "light",
      revision: 2,
    });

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

    // Disconnecting mid-call deterministically rejects in-flight work and clears cached theme
    const inflight = host.call("dialogs.open", {});
    await dialogStarted.promise;
    const endedOnDetach = themeIter.next();
    connected.close();
    await expect(inflight).rejects.toBeInstanceOf(RemoteDesktopError);
    await expect(inflight).rejects.toMatchObject({
      code: "desktop-unavailable",
    });
    expect(await endedOnDetach, "watcher ends cleanly on detach").toEqual({
      done: true,
      value: undefined,
    });
    expect(host.available()).toBe(false);
    expect(host.latestTheme()).toBeUndefined();
    holdCallResolve?.();
    detachHost();
    themeAbort.abort();

    // A replacement desktop whose local revision restarts at 1 establishes a fresh monotonic host revision
    const pair2 = createMemoryDesktopRelayPair();
    const theme2 = createControllableTheme({
      effective: "dark",
      mode: "dark",
      revision: 1,
    });
    const detachHost2 = host.attach(pair2.host);
    onTestFinished(() => detachHost2());
    const connected2 = connectRemoteDesktopClient(pair2.client, {
      handlers: {},
      theme: theme2,
    });
    onTestFinished(() => connected2.close());

    const reconnectIter = host.theme.watch()[Symbol.asyncIterator]();
    const reconnected = await reconnectIter.next();
    expect(reconnected.done).toBe(false);
    if (!reconnected.done) {
      expect(reconnected.value.mode).toBe("dark");
      expect(reconnected.value.revision).toBeGreaterThan(2);
    }
    await reconnectIter.return();
    connected2.close();
    detachHost2();

    // Unexpected theme provider errors surface through onError and detach waiting watchers
    const pair3 = createMemoryDesktopRelayPair();
    const providerError = Promise.withResolvers<unknown>();
    const detachHost3 = host.attach(pair3.host);
    onTestFinished(() => detachHost3());
    const waitingTheme = host.theme.watch()[Symbol.asyncIterator]().next();
    const connected3 = connectRemoteDesktopClient(pair3.client, {
      handlers: {},
      onError: (error) => {
        providerError.resolve(error);
      },
      theme: {
        // biome-ignore lint/correctness/useYield: intentionally fails before yielding
        async *watch() {
          throw new Error("theme provider boom");
        },
      },
    });
    onTestFinished(() => connected3.close());
    await expect(providerError.promise).resolves.toMatchObject({
      message: "theme provider boom",
    });
    await expect(waitingTheme).rejects.toMatchObject({
      code: "desktop-unavailable",
    });
    expect(host.available()).toBe(false);
    connected3.close();
    detachHost3();
  });

  it(
    "runs a headless Works daemon over a 0600 Unix Domain Socket with remote theme RPCs, socket ownership, persistent vault, and live-stream shutdown",
    async () => {
      const directory = await tempDir("works-uds-daemon-");
      const socketPath = path.join(directory, "works.sock");
      const moduleRoot = path.join(directory, "modules");

      // Leave a real stale Unix socket behind before starting to verify clean recovery
      const staleOrigin = path.join(directory, "stale.sock");
      const staleServer = createNetServer();
      await new Promise<void>((resolve, reject) => {
        staleServer.once("error", reject);
        staleServer.listen(staleOrigin, () => {
          staleServer.off("error", reject);
          resolve();
        });
      });
      try {
        await link(staleOrigin, socketPath);
      } finally {
        await new Promise<void>((resolve) =>
          staleServer.close(() => resolve())
        );
      }

      const printed: string[] = [];
      const daemon = await startWorksDaemon({
        listen: { kind: "unix", socketPath },
        moduleRoot,
        print: (line) => {
          printed.push(line);
        },
        userData: directory,
      });

      const udsFetch = createUnixSocketFetch(socketPath);
      const client = createDetachedWorksClient({
        fetch: udsFetch,
        token: daemon.token,
        url: daemon.rpcUrl,
      });

      let activeDaemon: { close(): Promise<void> } | undefined = daemon;
      onTestFinished(async () => {
        await activeDaemon?.close();
      });

      const info = await stat(socketPath);
      expect(info.mode % 0o1000).toBe(0o600);

      // Pre-aborted UDS fetch rejects immediately without hanging
      const preAborted = new AbortController();
      preAborted.abort(new Error("already cancelled"));
      await expect(
        udsFetch("http://works.local/health", { signal: preAborted.signal })
      ).rejects.toThrow("already cancelled");

      // OPTIONS 204 returns a null-body Fetch Response over UDS instead of throwing
      const optionsRes = await udsFetch("http://works.local/health", {
        method: "OPTIONS",
      });
      expect(optionsRes.status).toBe(204);
      expect(optionsRes.body).toBeNull();

      // Health endpoint reflects desktop attachment
      const healthBefore = await udsFetch("http://works.local/health");
      expect(await healthBefore.json()).toEqual({
        desktopAttached: false,
        ok: true,
      });

      // Remote theme RPCs return SERVICE_UNAVAILABLE while detached
      await expect(client.theme.adopt({ mode: "dark" })).rejects.toMatchObject({
        code: "SERVICE_UNAVAILABLE",
      });
      await expect(client.theme.set({ mode: "light" })).rejects.toMatchObject({
        code: "SERVICE_UNAVAILABLE",
      });
      await expect(client.theme.watch()).rejects.toMatchObject({
        code: "SERVICE_UNAVAILABLE",
      });

      // Attaching a remote desktop enables theme adopt/set/watch over detached oRPC
      const { client: clientTransport, host: hostTransport } =
        createMemoryDesktopRelayPair();
      const remoteTheme = createControllableTheme({
        effective: "dark",
        mode: "dark",
        revision: 1,
      });
      const detach = daemon.desktopRelay.attach(hostTransport);
      onTestFinished(() => detach());
      const desktopClient = connectRemoteDesktopClient(clientTransport, {
        handlers: {},
        theme: remoteTheme,
      });
      onTestFinished(() => desktopClient.close());

      const healthAttached = await udsFetch("http://works.local/health");
      expect(await healthAttached.json()).toEqual({
        desktopAttached: true,
        ok: true,
      });

      const adopted = await client.theme.adopt({ mode: "dark" });
      expect(adopted.mode).toBe("dark");
      const themeWatchController = new AbortController();
      const themeStream = await client.theme.watch(undefined, {
        signal: themeWatchController.signal,
      });
      expect((await themeStream.next()).value).toMatchObject({
        effective: "dark",
        mode: "dark",
      });
      const updated = await client.theme.set({ mode: "light" });
      expect(updated).toMatchObject({ effective: "light", mode: "light" });
      expect((await themeStream.next()).value).toMatchObject({
        effective: "light",
        mode: "light",
      });
      themeWatchController.abort();
      await themeStream.return();

      // Module RPCs and bearer auth over UDS
      const created = await client.modules.create({ name: "UDS Daemon App" });
      expect(created.name).toBe("UDS Daemon App");
      expect(
        (await client.modules.list()).map((entry) => entry.name)
      ).toContain("UDS Daemon App");

      const unauth = await udsFetch(
        `http://works.local${DETACHED_RPC_PREFIX}/modules/list`,
        { method: "POST" }
      );
      expect(unauth.status).toBe(401);

      // Starting a second daemon at the same live Unix socket is refused without disrupting the first
      await expect(
        startWorksDaemon({
          listen: { kind: "unix", socketPath },
          moduleRoot,
          print: () => undefined,
          userData: directory,
        })
      ).rejects.toThrow("already in use");
      expect(
        (await client.modules.list()).map((entry) => entry.name)
      ).toContain("UDS Daemon App");

      // Default headless vault persists settings across restart and refuses unencrypted secrets
      const vaultStatus = await client.vault.status();
      expect(vaultStatus.encryption).toBe("unavailable");
      await client.vault.set({
        key: "baseURL",
        owner: "gateway",
        value: "http://localhost:4123",
      });
      await expect(
        client.vault.set({
          key: "apiKey",
          owner: "gateway",
          value: "sk-should-fail",
        })
      ).rejects.toThrow();
      expect(
        printed.some(
          (line) =>
            line.includes("EncryptionUnavailableError") && line.includes("\n")
        ),
        "RPC error log preserves stack trace"
      ).toBe(true);

      // Open a live vault.watch stream and close the daemon while it is still active:
      // daemon shutdown completes promptly and the interrupted UDS stream rejects instead of hanging
      const liveVaultStream = await client.vault.watch();
      const firstVault = await liveVaultStream.next();
      expect(firstVault.done).toBe(false);
      const interruptedNext = expect(liveVaultStream.next()).rejects.toThrow();

      desktopClient.close();
      detach();
      await daemon.close();
      activeDaemon = undefined;

      await interruptedNext;
      await expect(stat(socketPath)).rejects.toThrow();

      // Restarting the daemon over the same userData preserves saved vault settings
      const restarted = await startWorksDaemon({
        listen: { kind: "unix", socketPath },
        moduleRoot,
        print: () => undefined,
        userData: directory,
      });
      onTestFinished(() => restarted.close());
      const restartedClient = createDetachedWorksClient({
        fetch: createUnixSocketFetch(socketPath),
        token: restarted.token,
        url: restarted.rpcUrl,
      });
      const persistedStatus = await restartedClient.vault.status();
      expect(persistedStatus.fields.gateway.baseURL).toEqual({
        isSet: true,
        source: "store",
      });
    },
    COMPOSED_WORKS_TIMEOUT_MS
  );
});
