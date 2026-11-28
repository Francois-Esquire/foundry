import type { SandboxEndpoint } from "@foundry/sandbox";
import { describe, expect, it, vi } from "vitest";
import { createModuleGateway } from "../gateway/module-gateway";
import {
  createModuleProgramRuntime,
  MODULE_PROGRAM_PORT,
  ModuleProgramRuntimeError,
  resolveProgramEndpoint,
} from "../platform/program-runtime";
import { createModuleProgramSupervisor } from "../platform/program-supervisor";
import {
  createCloudModuleFixture,
  createIdleTransport,
  createStubFiles,
} from "./helpers/cloud-runtime";

describe("Remote SandboxEndpoint resolution, proxied paths, IPv6, and viewEndpoint expiry", () => {
  it("preserves proxied path prefixes and query strings for health and websocket gateway URLs", () => {
    const withSlash = resolveProgramEndpoint({
      access: "private",
      expiresAt: "2099-01-01T00:00:00.000Z",
      headers: { authorization: "Bearer token-123" },
      protocol: "https",
      url: "https://h.example/sb/abc/p/3000/?token=x",
    });
    expect(withSlash.origin.toString()).toBe(
      "https://h.example/sb/abc/p/3000/?token=x"
    );
    expect(withSlash.healthUrl.toString()).toBe(
      "https://h.example/sb/abc/p/3000/_foundry/health?token=x"
    );
    expect(withSlash.gatewayUrl.toString()).toBe(
      "wss://h.example/sb/abc/p/3000/_foundry/module-gateway?token=x"
    );
    expect(withSlash.headers).toEqual({ authorization: "Bearer token-123" });

    const withoutSlash = resolveProgramEndpoint({
      access: "public",
      protocol: "http",
      url: "http://edge.example.com:8080/sb/abc/p/3000?token=y",
    });
    expect(withoutSlash.healthUrl.toString()).toBe(
      "http://edge.example.com:8080/sb/abc/p/3000/_foundry/health?token=y"
    );
    expect(withoutSlash.gatewayUrl.toString()).toBe(
      "ws://edge.example.com:8080/sb/abc/p/3000/_foundry/module-gateway?token=y"
    );
  });

  it("handles IPv6 endpoints and enforces loopback strictly for loopback access", () => {
    const privateIpv6 = resolveProgramEndpoint({
      access: "private",
      protocol: "http",
      url: "http://[fd00::5]:3000",
    });
    expect(privateIpv6.origin.toString()).toBe("http://[fd00::5]:3000/");
    expect(privateIpv6.gatewayUrl.toString()).toBe(
      "ws://[fd00::5]:3000/_foundry/module-gateway"
    );

    const loopbackIpv6 = resolveProgramEndpoint({
      access: "loopback",
      protocol: "http",
      url: "http://[::1]:3000",
    });
    expect(loopbackIpv6.origin.toString()).toBe("http://[::1]:3000/");

    expect(() =>
      resolveProgramEndpoint({
        access: "loopback",
        protocol: "http",
        url: "http://[fd00::5]:3000",
      })
    ).toThrow("loopback");

    expect(() =>
      resolveProgramEndpoint({
        access: "loopback",
        protocol: "http",
        url: "http://192.0.2.10:3000",
      })
    ).toThrow("loopback");

    expect(() =>
      resolveProgramEndpoint(
        {
          access: "private",
          expiresAt: "2020-01-01T00:00:00.000Z",
          protocol: "https",
          url: "https://expired.example.com",
        },
        Date.parse("2026-01-01T00:00:00.000Z")
      )
    ).toThrow("expired");
  });

  it("passes endpoint headers and proxied health/gateway URLs and supports TCP readiness override", async () => {
    const fixture = await createCloudModuleFixture({
      installationName: "inst-remote",
      moduleName: "remote",
    });
    const startService = vi.fn(() =>
      Promise.resolve({
        startedAt: Date.now(),
        wait: () => new Promise<never>(() => undefined),
      })
    );
    const stopService = vi.fn(() => Promise.resolve());
    const closeContainer = vi.fn(() => Promise.resolve());
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response("ok", { status: 200 }))
    );
    const connectMock = vi.fn(() =>
      Promise.resolve(createIdleTransport().transport)
    );

    const runtime = createModuleProgramRuntime({
      acquire: () =>
        Promise.resolve({
          close: closeContainer,
          id: "sbx-remote-1",
          ports: {
            endpoint: () =>
              Promise.resolve({
                access: "private",
                headers: { authorization: "Bearer secret-hdr" },
                protocol: "https",
                url: "https://h.example/sb/abc/p/3000/?token=x",
              }),
          },
          services: { start: startService, stop: stopService },
        }),
      fetch: fetchMock,
      transport: { connect: connectMock },
    });

    const handle = await runtime.start({
      files: { installationId: fixture.installationId },
      generation: 1,
      installationId: fixture.installationId,
      launch: {
        files: "none",
        resources: { cpus: 1, memoryBytes: 256 * 1024 * 1024 },
      },
      version: fixture.version,
    });

    expect(startService).toHaveBeenCalledWith(
      expect.objectContaining({
        readiness: {
          intervalMs: 50,
          kind: "http",
          path: "/_foundry/health",
          port: MODULE_PROGRAM_PORT,
          timeoutMs: 30_000,
        },
      })
    );
    expect(fetchMock).toHaveBeenCalledWith(
      new URL("https://h.example/sb/abc/p/3000/_foundry/health?token=x"),
      expect.objectContaining({
        headers: {
          authorization: "Bearer secret-hdr",
          connection: "close",
        },
      })
    );
    expect(connectMock).toHaveBeenCalledWith({
      headers: { authorization: "Bearer secret-hdr" },
      url: new URL(
        "wss://h.example/sb/abc/p/3000/_foundry/module-gateway?token=x"
      ),
    });
    expect(handle.programOrigin).toBe(
      "https://h.example/sb/abc/p/3000/?token=x"
    );
    expect(handle.programHeaders).toEqual({
      authorization: "Bearer secret-hdr",
    });
    await handle.stop("done");

    const tcpRuntime = createModuleProgramRuntime({
      acquire: () =>
        Promise.resolve({
          close: closeContainer,
          id: "sbx-tcp-1",
          ports: {
            endpoint: () =>
              Promise.resolve({
                access: "loopback",
                protocol: "http",
                url: "http://127.0.0.1:43000",
              }),
          },
          services: { start: startService, stop: stopService },
        }),
      fetch: fetchMock,
      readiness: {
        intervalMs: 25,
        kind: "tcp",
        port: MODULE_PROGRAM_PORT,
        timeoutMs: 5000,
      },
      transport: { connect: connectMock },
    });
    const tcpHandle = await tcpRuntime.start({
      files: { installationId: fixture.installationId },
      generation: 1,
      installationId: fixture.installationId,
      launch: {
        files: "none",
        resources: { cpus: 1, memoryBytes: 256 * 1024 * 1024 },
      },
      version: fixture.version,
    });
    expect(startService).toHaveBeenLastCalledWith(
      expect.objectContaining({
        readiness: {
          intervalMs: 25,
          kind: "tcp",
          port: MODULE_PROGRAM_PORT,
          timeoutMs: 5000,
        },
      })
    );
    await tcpHandle.stop("done");
  });

  it("refreshes expired endpoints in viewEndpoint and rejects when still expired", async () => {
    const fixture = await createCloudModuleFixture({
      installationName: "inst-expiry",
      moduleName: "expiry",
    });
    let currentTimeMs = Date.parse("2026-11-28T12:00:00.000Z");
    const endpoints: SandboxEndpoint[] = [
      {
        access: "private",
        expiresAt: "2026-11-28T12:05:00.000Z",
        headers: { authorization: "Bearer token-1" },
        protocol: "https",
        url: "https://sbx.example.com/v1/",
      },
      {
        access: "private",
        expiresAt: "2026-11-28T12:15:00.000Z",
        headers: { authorization: "Bearer token-2" },
        protocol: "https",
        url: "https://sbx.example.com/v2/",
      },
      {
        access: "private",
        expiresAt: "2026-11-28T12:15:00.000Z",
        headers: { authorization: "Bearer token-2" },
        protocol: "https",
        url: "https://sbx.example.com/v2/",
      },
    ];
    let endpointCall = 0;
    const runtime = createModuleProgramRuntime({
      acquire: () =>
        Promise.resolve({
          close: () => Promise.resolve(),
          id: "sbx-exp-1",
          ports: {
            endpoint: () => {
              const next =
                endpoints[Math.min(endpointCall, endpoints.length - 1)];
              endpointCall += 1;
              return Promise.resolve(next);
            },
          },
          services: {
            start: () =>
              Promise.resolve({
                startedAt: currentTimeMs,
                wait: () => new Promise<never>(() => undefined),
              }),
            stop: () => Promise.resolve(),
          },
        }),
      fetch: vi.fn<typeof fetch>(() => Promise.resolve(new Response("ok"))),
      now: () => new Date(currentTimeMs),
      transport: {
        connect: () => Promise.resolve(createIdleTransport().transport),
      },
    });
    const gateway = createModuleGateway({
      heartbeat: false,
      store: fixture.store,
    });
    const supervisor = createModuleProgramSupervisor({
      files: createStubFiles(),
      gateway,
      now: () => new Date(currentTimeMs),
      removeContainer: () => Promise.resolve(),
      runtime,
      stopRetainedContainer: () => Promise.resolve(),
      store: fixture.store,
      versions: fixture.versions,
    });

    await supervisor.start({
      expectedGeneration: 0,
      installationId: fixture.installationId,
      launch: {
        files: "none",
        resources: { cpus: 1, memoryBytes: 256 * 1024 * 1024 },
      },
    });

    const initial = await supervisor.viewEndpoint({
      installationId: fixture.installationId,
    });
    expect(initial).toEqual({
      generation: 1,
      headers: { authorization: "Bearer token-1" },
      origin: "https://sbx.example.com/v1/",
    });

    currentTimeMs = Date.parse("2026-11-28T12:06:00.000Z");
    const refreshed = await supervisor.viewEndpoint({
      installationId: fixture.installationId,
    });
    expect(refreshed).toEqual({
      generation: 1,
      headers: { authorization: "Bearer token-2" },
      origin: "https://sbx.example.com/v2/",
    });

    currentTimeMs = Date.parse("2026-11-28T12:20:00.000Z");
    await expect(
      supervisor.viewEndpoint({ installationId: fixture.installationId })
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ModuleProgramRuntimeError &&
        error.code === "port-unavailable"
    );

    await supervisor.shutdown("done");
  });
});
