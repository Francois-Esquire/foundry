import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { PORTABLE_SCHEMA_DIALECT } from "@foundry/modules";
import {
  createModuleCapabilityCatalog,
  createModuleGateway,
  createModuleGatewayRuntimeDispatcher,
  generateModuleGatewayClient,
  type ModuleCapabilityDescriptor,
} from "@foundry/modules/gateway";
import {
  assertModuleSdkPack,
  buildModuleSdkPack,
  MODULE_SDK_PACKAGE_NAME,
  MODULE_SDK_VERSION,
} from "@foundry/modules/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  arrivals,
  RecordingTransport,
  runningInstallation,
  streamProvider,
  unaryProvider,
  untilAborted,
} from "./helpers/gateway-host";
import {
  type GatewayClient,
  importPackedModuleSdk,
  type ModuleTheme,
  packFile,
} from "./helpers/gateway-sdk";
import { type ScriptedHost, startScriptedHost } from "./helpers/scripted-host";

const LIGHT: ModuleTheme = { effective: "light", mode: "auto", revision: 1 };
const DARK: ModuleTheme = { effective: "dark", mode: "dark", revision: 2 };
const SHA256 = /^[0-9a-f]{64}$/;
const THEME_URL = "http://program/_module/theme";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function themeBroadcast() {
  const subscribers = new Set<ReturnType<typeof arrivals<ModuleTheme>>>();
  let current = LIGHT;
  const provider = streamProvider(
    "works.system.theme",
    async function* theme(_input, context) {
      const queue = arrivals<ModuleTheme>();
      subscribers.add(queue);
      const stopped = untilAborted(context.signal).catch(() => null);
      try {
        yield current;
        for (;;) {
          const next = await Promise.race([queue.next(), stopped]);
          if (next === null) {
            return;
          }
          yield next;
        }
      } finally {
        subscribers.delete(queue);
      }
    }
  );
  return {
    provider,
    publish(theme: ModuleTheme) {
      current = theme;
      for (const queue of subscribers) {
        queue.push(theme);
      }
    },
    subscribers: () => subscribers.size,
  };
}

async function readEvent(
  reader: ReadableStreamDefaultReader<Uint8Array>
): Promise<unknown> {
  const { done, value } = await reader.read();
  if (done) {
    return "end";
  }
  const text = new TextDecoder().decode(value);
  return text.endsWith("\n\n")
    ? JSON.parse(text.slice("data: ".length))
    : `unframed: ${text}`;
}

describe("the Module SDK a Program ships", () => {
  it("is a verifiable pack whose runtime talks to the host Gateway, relays the theme, and follows it in a View", async () => {
    const pack = await buildModuleSdkPack();
    expect(
      {
        files: Object.keys(pack.files).sort(),
        name: pack.packageName,
        version: pack.version,
      },
      "pack"
    ).toEqual({
      files: [
        "dist/generate.d.ts",
        "dist/generate.js",
        "dist/index.d.ts",
        "dist/index.js",
        "package.json",
        "scripts/generate.ts",
        "src/generate.ts",
        "src/index.ts",
        "tsconfig.json",
      ],
      name: MODULE_SDK_PACKAGE_NAME,
      version: MODULE_SDK_VERSION,
    });
    expect(pack.digest, "digest").toMatch(SHA256);
    expect((await buildModuleSdkPack()).digest, "stable digest").toBe(
      pack.digest
    );
    expect(
      JSON.parse(packFile(pack, "package.json")),
      "package manifest"
    ).toMatchObject({
      exports: {
        ".": { import: "./dist/index.js", types: "./dist/index.d.ts" },
        "./generate": {
          import: "./dist/generate.js",
          types: "./dist/generate.d.ts",
        },
      },
      name: MODULE_SDK_PACKAGE_NAME,
      scripts: {
        check: "biome check --no-errors-on-unmatched .",
        format: "biome format --no-errors-on-unmatched .",
        "format:fix": "biome format --write --no-errors-on-unmatched .",
        generate: "bun scripts/generate.ts",
        lint: "biome lint --no-errors-on-unmatched src scripts",
        "lint:fix": "biome lint --write --no-errors-on-unmatched src scripts",
        typecheck: "tsc --noEmit -p tsconfig.json",
      },
      type: "module",
      version: MODULE_SDK_VERSION,
    });
    await expect(assertModuleSdkPack(pack), "verified").resolves.toBe(
      undefined
    );
    await expect(
      assertModuleSdkPack({ ...pack, packageName: "@other/sdk" }),
      "renamed"
    ).rejects.toThrow(`SDK package must be named ${MODULE_SDK_PACKAGE_NAME}`);
    await expect(
      assertModuleSdkPack({
        ...pack,
        files: { ...pack.files, "dist/index.js": "export {};" },
      }),
      "tampered"
    ).rejects.toThrow("digest does not match");

    const sdk = await importPackedModuleSdk();
    const theme = themeBroadcast();
    const host = await runningInstallation([
      { alias: "weather", capability: "platform.weather" },
      { alias: "theme", capability: "works.system.theme" },
    ]);
    const gateway = createModuleGateway({
      runtimeDispatcher: createModuleGatewayRuntimeDispatcher({
        providers: [
          unaryProvider("platform.weather", (input) =>
            Promise.resolve({
              city: (input as { city: string }).city,
              high: 21,
            })
          ),
          theme.provider,
        ],
        store: host.store,
      }),
      store: host.store,
    });
    const program = sdk.createProgramGateway();
    expect(program.client, "no host yet").toBeUndefined();
    expect(
      (await sdk.relayModuleTheme(program, new Request(THEME_URL))).status,
      "relay before the host connects"
    ).toBe(503);

    const socket = {
      close: () => undefined,
      readyState: 1,
      send: (data: string) => transport.push(JSON.parse(data)),
    };
    const transport = new RecordingTransport({
      deliver: (frame) =>
        program.websocket.message(socket, JSON.stringify(frame)),
      onClose: () => {
        socket.readyState = 3;
        program.websocket.close(socket);
      },
    });
    program.websocket.open(socket);
    const session = await gateway.connect({
      capabilities: host.capabilities,
      runtime: host.runtime,
      transport,
    });
    const client = program.client as GatewayClient;
    expect(client, "client bound").toBeDefined();

    expect(
      await client.call("weather", { city: "Oslo" }),
      "unary through the Gateway"
    ).toEqual({ city: "Oslo", high: 21 });
    await expect(
      client.call("nowhere", {}),
      "undeclared alias"
    ).rejects.toMatchObject({ code: "unknown-alias" });

    const relayed = await sdk.relayModuleTheme(program, new Request(THEME_URL));
    expect(
      [relayed.status, relayed.headers.get("content-type")],
      "relay opened"
    ).toEqual([200, "text/event-stream"]);
    const reader = relayed.body?.getReader();
    if (reader === undefined) {
      throw new Error("Relay has no body");
    }
    expect(await readEvent(reader), "first snapshot").toEqual(LIGHT);

    const seen: (ModuleTheme | null)[] = [];
    const watched = arrivals<ModuleTheme | null>();
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
      sdk.relayModuleTheme(
        program,
        new Request(new URL(url, "http://program"), init)
      )
    );
    const view = new AbortController();
    const watching = sdk.watchModuleTheme(
      (snapshot) => {
        seen.push(snapshot);
        watched.push(snapshot);
      },
      { signal: view.signal }
    );
    expect(await watched.next(), "View sees the snapshot").toEqual(LIGHT);

    theme.publish(DARK);
    expect(await readEvent(reader), "relayed change").toEqual(DARK);
    expect(await watched.next(), "View follows the change").toEqual(DARK);

    view.abort();
    await watching;
    expect(seen, "View stopped without clearing").toEqual([LIGHT, DARK]);

    await host.revoke("works.system.theme");
    expect(await readEvent(reader), "revoked theme ends the relay").toBe("end");
    expect(
      (await sdk.relayModuleTheme(program, new Request(THEME_URL))).status,
      "relay after revocation"
    ).toBe(403);

    await session.close("host stopping");
    expect(await session.closed, "host closed").toEqual({
      code: "requested",
      reason: "host stopping",
    });
    expect(program.client, "client released").toBeUndefined();
    await expect(
      client.call("weather", { city: "Oslo" }),
      "calls after close"
    ).rejects.toMatchObject({ code: "transport-closed" });
  });

  it("ships a generator that agrees byte for byte with the host's", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "module-sdk-generate-"));
    try {
      const pack = await buildModuleSdkPack();
      await writeFile(
        path.join(root, "generate.js"),
        packFile(pack, "dist/generate.js")
      );
      await writeFile(
        path.join(root, "run.mjs"),
        `import { readFile } from "node:fs/promises";
import { generateModuleGatewayClient } from "./generate.js";

const input = JSON.parse(await readFile(process.argv[2], "utf8"));
try {
  process.stdout.write(generateModuleGatewayClient(input));
} catch (error) {
  process.stdout.write("error: " + error.message);
}
`
      );
      const shipped = async (input: object) => {
        const inputPath = path.join(root, "input.json");
        await writeFile(inputPath, JSON.stringify(input));
        const { stdout } = await promisify(execFile)(process.execPath, [
          path.join(root, "run.mjs"),
          inputPath,
        ]);
        return stdout;
      };
      const string = { $schema: PORTABLE_SCHEMA_DIALECT, type: "string" };
      const catalog = createModuleCapabilityCatalog({
        generation: 1,
        registrations: [
          unaryProvider("platform.notifications", () => Promise.resolve({}))
            .registration,
          streamProvider("platform.activity", async function* none() {
            yield* [];
          }).registration,
        ],
      });
      const manifest = {
        capabilities: [
          {
            alias: "notify",
            capability: "platform.notifications",
            reason: "Notify.",
            version: 1,
          },
          {
            alias: "events",
            capability: "platform.activity",
            reason: "Events.",
            version: 1,
          },
        ],
        compatibility: { gateway: "1", runtime: "bun@1" },
        format: "foundry.module/1",
        program: { entry: "outputs/program/index.js" },
        views: {},
      };
      expect(await shipped({ catalog, manifest }), "same client").toBe(
        generateModuleGatewayClient({ catalog, manifest })
      );
      expect(
        await shipped({
          catalog,
          manifest: {
            ...manifest,
            format: "foundry.module-manifest/1",
            network: {
              destinations: [{ host: "api.example.com" }],
              reason: "Fetch",
            },
            persistence: { files: "installation" },
            resources: { memoryBytes: 268_435_456 },
          },
        }),
        "strict manifest"
      ).toBe(generateModuleGatewayClient({ catalog, manifest }));
      const unsupported = {
        ...catalog,
        capabilities: [
          { ...catalog.capabilities[0], input: { ...string, format: "email" } },
          catalog.capabilities[1],
        ] as ModuleCapabilityDescriptor[],
      };
      expect(() =>
        generateModuleGatewayClient({ catalog: unsupported, manifest })
      ).toThrow('unsupported member "format"');
      expect(
        await shipped({ catalog: unsupported, manifest }),
        "same refusal"
      ).toBe(
        'error: Development catalog portable schema has an unsupported member "format"'
      );
      expect(
        await shipped({
          catalog,
          manifest: {
            ...manifest,
            capabilities: [manifest.capabilities[0], manifest.capabilities[0]],
          },
        }),
        "shipped generator checks the raw manifest"
      ).toBe(
        'error: foundry.module.json capability alias "notify" is duplicated'
      );
      expect(
        await shipped({ catalog, manifest: { capabilities: [{}] } }),
        "invalid selection"
      ).toBe("error: foundry.module.json capability at index 0 is invalid");
      expect(await shipped({ catalog, manifest: {} }), "no capabilities").toBe(
        "error: foundry.module.json must contain a capabilities array"
      );
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 30_000);
});

describe("the SDK WebSocket transport against a scripted host", () => {
  const HELLO = {
    binding: { developmentId: "transport-test" },
    kind: "hello",
    mode: "runtime",
    protocol: 1,
  };

  async function connect(host: ScriptedHost) {
    const sdk = await importPackedModuleSdk();
    const socket = new WebSocket(host.url);
    const client = sdk.createGatewayClient(
      sdk.createWebSocketGatewayTransport(socket)
    );
    expect(await host.next(), "socket opened").toEqual({ event: "open" });
    host.send(HELLO);
    expect(await host.frame(), "ready").toEqual({
      kind: "ready",
      mode: "runtime",
      protocol: 1,
    });
    return { client, socket };
  }

  it("streams, cancels returned and aborted streams, ignores late frames, and answers heartbeats", async () => {
    await using host = await startScriptedHost();
    const { client, socket } = await connect(host);

    const events = client.observe("theme", {})[Symbol.asyncIterator]();
    const first = events.next();
    const invoke = await host.frame();
    expect(invoke, "stream invoke").toMatchObject({
      alias: "theme",
      input: {},
      kind: "invoke",
      mode: "stream",
    });
    host.send({ event: { revision: 1 }, id: invoke.id, kind: "next" });
    host.send({ event: { revision: 2 }, id: invoke.id, kind: "next" });
    host.send({ id: invoke.id, kind: "complete" });
    expect(await first, "first event").toEqual({
      done: false,
      value: { revision: 1 },
    });
    expect(await events.next(), "second event").toEqual({
      done: false,
      value: { revision: 2 },
    });
    expect(await events.next(), "complete").toEqual({
      done: true,
      value: undefined,
    });

    const returned = client.observe("theme", {})[Symbol.asyncIterator]();
    const waiting = returned.next();
    const returnedInvoke = await host.frame();
    await returned.return?.();
    expect(await waiting, "returned stream ends").toEqual({
      done: true,
      value: undefined,
    });
    expect(await host.frame(), "cancel sent").toEqual({
      id: returnedInvoke.id,
      kind: "cancel",
    });
    host.send({ event: { revision: 9 }, id: returnedInvoke.id, kind: "next" });
    host.send({ id: returnedInvoke.id, kind: "complete" });
    host.send({
      code: "cancelled",
      id: returnedInvoke.id,
      kind: "failure",
      message: "Gateway request was cancelled",
    });
    expect(await returned.next(), "late frames ignored").toEqual({
      done: true,
      value: undefined,
    });

    const controller = new AbortController();
    const aborted = client
      .observe("theme", {}, { signal: controller.signal })
      [Symbol.asyncIterator]();
    const read = aborted.next();
    const abortedInvoke = await host.frame();
    controller.abort();
    await expect(read, "aborted stream").rejects.toMatchObject({
      code: "cancelled",
    });
    expect(await host.frame(), "cancel on abort").toEqual({
      id: abortedInvoke.id,
      kind: "cancel",
    });

    host.send({ kind: "heartbeat", sequence: 3 });
    expect(await host.frame(), "heartbeat answered").toEqual({
      kind: "heartbeat",
      sequence: 3,
    });

    const call = client.call("weather", {});
    const unary = await host.frame();
    host.send({ id: unary.id, kind: "result", output: { ok: true } });
    expect(await call, "still serving").toEqual({ ok: true });
    expect(socket.readyState, "socket open").toBe(WebSocket.OPEN);
    socket.close();
  });

  it("rejects pending work when the socket closes, then serves a fresh handshake on a new socket", async () => {
    await using host = await startScriptedHost();
    const first = await connect(host);
    const events = first.client.observe("theme", {})[Symbol.asyncIterator]();
    const read = events.next();
    await host.frame();
    const call = first.client.call("weather", { city: "Oslo" });
    await host.frame();
    host.close(1011, "host failed");
    await expect(read, "pending read").rejects.toMatchObject({
      code: "transport-closed",
    });
    await expect(call, "pending call").rejects.toMatchObject({
      code: "transport-closed",
    });
    await expect(
      first.client.call("weather", {}),
      "call after close"
    ).rejects.toMatchObject({ code: "transport-closed" });
    expect(await host.next(), "closed").toMatchObject({ event: "close" });

    const second = await connect(host);
    const fresh = second.client.observe("theme", {})[Symbol.asyncIterator]();
    const next = fresh.next();
    const invoke = await host.frame();
    host.send({ event: { revision: 1 }, id: invoke.id, kind: "next" });
    expect(await next, "fresh session").toEqual({
      done: false,
      value: { revision: 1 },
    });
    second.socket.close();
  });
});

function scriptedThemeClient() {
  const values: unknown[] = [];
  let wake: (() => void) | undefined;
  let failure: Error | undefined;
  let ended = false;
  let parked = Promise.withResolvers<void>();
  const observed: { alias: string; signal?: AbortSignal }[] = [];
  const client: GatewayClient = {
    call: () => Promise.reject(new Error("unused")),
    observe(alias, _input, options) {
      observed.push({ alias, signal: options?.signal });
      return {
        async *[Symbol.asyncIterator]() {
          for (;;) {
            while (values.length === 0 && failure === undefined && !ended) {
              parked.resolve();
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
            }
            if (values.length > 0) {
              yield values.shift();
            } else if (failure) {
              throw failure;
            } else {
              return;
            }
          }
        },
      };
    },
  };
  return {
    client,
    end() {
      ended = true;
      wake?.();
    },
    fail(error: Error) {
      failure = error;
      wake?.();
    },
    observed,
    parked: () => parked.promise,
    push(...next: unknown[]) {
      parked = Promise.withResolvers<void>();
      values.push(...next);
      wake?.();
    },
  };
}

describe("the theme relay a Program serves its View", () => {
  it("answers only a GET from a connected Program with a valid first snapshot", async () => {
    const sdk = await importPackedModuleSdk();
    const failing = (code: string) => {
      const host = scriptedThemeClient();
      host.fail(new sdk.GatewayFailure(code, "Gateway request failed"));
      return host;
    };
    const opening = (...values: unknown[]) => {
      const host = scriptedThemeClient();
      host.push(...values);
      host.end();
      return host;
    };
    const cases = [
      ["POST", opening(LIGHT), "POST", 405],
      ["no host", { client: undefined, observed: [] }, "GET", 503],
      ["unauthorized", failing("unauthorized"), "GET", 403],
      ["unknown alias", failing("unknown-alias"), "GET", 404],
      ["unknown capability", failing("unknown-capability"), "GET", 404],
      ["transport closed", failing("transport-closed"), "GET", 503],
      ["provider failure", failing("provider-failure"), "GET", 502],
      [
        "plain error",
        (() => {
          const host = scriptedThemeClient();
          host.fail(new Error("boom"));
          return host;
        })(),
        "GET",
        502,
      ],
      ["invalid snapshot", opening({ ...LIGHT, secret: "x" }), "GET", 502],
      ["no snapshot", opening(), "GET", 502],
    ] as const;
    for (const [name, host, method, status] of cases) {
      const response = await sdk.relayModuleTheme(
        host,
        new Request(THEME_URL, { method })
      );
      expect(response.status, name).toBe(status);
      if (status !== 405 && host.observed.length > 0) {
        expect(host.observed[0]?.signal?.aborted, `${name} stops`).toBe(true);
      }
    }
    const custom = scriptedThemeClient();
    custom.push(LIGHT);
    await sdk.relayModuleTheme(custom, new Request(THEME_URL), "appearance");
    expect(custom.observed[0]?.alias, "custom alias").toBe("appearance");
    expect([sdk.MODULE_THEME_PATH, sdk.MODULE_THEME_ALIAS], "defaults").toEqual(
      ["/_module/theme", "theme"]
    );
  });

  it("coalesces snapshots the View has not read, ends with the host, and cancels when the View leaves", async () => {
    const sdk = await importPackedModuleSdk();
    const host = scriptedThemeClient();
    host.push(LIGHT);
    const response = await sdk.relayModuleTheme(host, new Request(THEME_URL));
    expect(response.headers.get("cache-control"), "no-store").toBe("no-store");
    const reader = response.body?.getReader();
    if (reader === undefined) {
      throw new Error("Relay has no body");
    }
    expect(await readEvent(reader), "first").toEqual(LIGHT);
    host.push(
      { ...DARK, revision: 2 },
      { ...DARK, revision: 3 },
      { ...LIGHT, revision: 4 }
    );
    await host.parked();
    expect(await readEvent(reader), "newest only").toEqual({
      ...LIGHT,
      revision: 4,
    });
    host.end();
    expect(await readEvent(reader), "host ended").toBe("end");
    expect(host.observed[0]?.signal?.aborted, "stream released").toBe(true);

    const leaving = scriptedThemeClient();
    leaving.push(LIGHT);
    const left = await sdk.relayModuleTheme(leaving, new Request(THEME_URL));
    await left.body?.cancel();
    expect(leaving.observed[0]?.signal?.aborted, "View left").toBe(true);

    const disconnecting = scriptedThemeClient();
    disconnecting.push(LIGHT);
    const view = new AbortController();
    await sdk.relayModuleTheme(
      disconnecting,
      new Request(THEME_URL, { signal: view.signal })
    );
    view.abort();
    expect(disconnecting.observed[0]?.signal?.aborted, "request aborted").toBe(
      true
    );
  });
});

describe("the theme helper a View runs", () => {
  function eventStream(...chunks: string[]) {
    const encoder = new TextEncoder();
    let push: ((chunk: string | null) => void) | undefined;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk));
        }
        push = (chunk) => {
          if (chunk === null) {
            controller.close();
          } else {
            controller.enqueue(encoder.encode(chunk));
          }
        };
      },
    });
    return {
      get cancelled() {
        return cancelled;
      },
      push: (chunk: string | null) => push?.(chunk),
      response: () =>
        new Response(body, {
          headers: { "content-type": "text/event-stream" },
        }),
    };
  }

  function scriptedFetch(responses: (() => Response)[]) {
    const requests: { signal?: AbortSignal | null; url: string }[] = [];
    const arrived = arrivals<number>();
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      requests.push({ signal: init?.signal, url });
      arrived.push(requests.length);
      const next = responses.shift();
      return next
        ? Promise.resolve(next())
        : new Promise<Response>(() => undefined);
    });
    return { arrived, requests };
  }

  const event = (theme: unknown) => `data: ${JSON.stringify(theme)}\n\n`;

  it("reports framed snapshots once per revision and clears when the relay ends", async () => {
    const sdk = await importPackedModuleSdk();
    const stream = eventStream(event(LIGHT).slice(0, 10));
    const { requests } = scriptedFetch([stream.response]);
    const seen = arrivals<ModuleTheme | null>();
    const controller = new AbortController();
    const watching = sdk.watchModuleTheme((theme) => seen.push(theme), {
      retryMs: 60_000,
      signal: controller.signal,
    });
    stream.push(event(LIGHT).slice(10));
    expect(await seen.next(), "split event").toEqual(LIGHT);
    stream.push(event(LIGHT) + event(DARK));
    expect(await seen.next(), "repeat dropped").toEqual(DARK);
    stream.push(null);
    expect(await seen.next(), "relay ended").toBeNull();
    expect(requests[0]?.url, "default relay").toBe("/_module/theme");
    controller.abort();
    await watching;
  });

  it("treats a failed response or an invalid event as unavailable and reconnects with backoff", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const sdk = await importPackedModuleSdk();
    const invalid = eventStream(event({ ...LIGHT, mode: "sepia" }));
    const fresh = eventStream(event({ ...DARK, revision: 1 }));
    const { arrived, requests } = scriptedFetch([
      () => new Response(null, { status: 502 }),
      invalid.response,
      fresh.response,
    ]);
    const seen: (ModuleTheme | null)[] = [];
    const controller = new AbortController();
    const watching = sdk.watchModuleTheme((theme) => seen.push(theme), {
      retryMs: 10,
      signal: controller.signal,
      url: "/custom/theme",
    });
    expect(await arrived.next(), "first try").toBe(1);
    await vi.advanceTimersByTimeAsync(10);
    expect(await arrived.next(), "second try").toBe(2);
    await vi.advanceTimersByTimeAsync(20);
    expect(await arrived.next(), "third try").toBe(3);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen, "unavailable once, then fresh").toEqual([
      null,
      { ...DARK, revision: 1 },
    ]);
    expect(invalid.cancelled, "invalid stream released").toBe(true);
    controller.abort();
    await watching;
    expect(fresh.cancelled, "fresh stream released").toBe(true);
    expect(
      requests.map((request) => [request.url, request.signal?.aborted]),
      "requests"
    ).toEqual([
      ["/custom/theme", true],
      ["/custom/theme", true],
      ["/custom/theme", true],
    ]);
  });
});
