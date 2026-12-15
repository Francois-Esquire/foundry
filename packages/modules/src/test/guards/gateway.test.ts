import {
  createModuleCapabilityCatalog,
  createModuleGateway,
  createModuleGatewayRuntimeDispatcher,
  generateModuleGatewayClient,
  type ModuleCapabilityProvider,
  ModuleGatewayContractError,
  type ModuleGatewayDispatchResult,
  type ModuleGatewayInvocationFrame,
} from "@foundry/modules/gateway";
import { buildModuleSdkPack } from "@foundry/modules/sdk";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import {
  RecordingTransport,
  runningInstallation,
  signalled,
  streamProvider,
  trackedSignal,
  unaryProvider,
} from "../helpers/gateway-host";
import { packFile } from "../helpers/gateway-sdk";

describe("gateway", () => {
  const NOTIFY = { alias: "notify", capability: "platform.notifications" };
  const READY = { kind: "ready", mode: "runtime", protocol: 1 } as const;
  const UNARY: ModuleGatewayInvocationFrame = {
    alias: "notify",
    id: "request-1",
    input: { title: "hello" },
    kind: "invoke",
    mode: "unary",
  };
  const STREAM: ModuleGatewayInvocationFrame = { ...UNARY, mode: "stream" };

  function constraintsThat(
    resolve: () => Promise<{ constraintsDigest: string }>
  ) {
    const asked = signalled();
    const resolveConstraints: ModuleCapabilityProvider["resolveConstraints"] =
      () => {
        asked.done();
        return resolve();
      };
    return { asked: asked.reached, resolveConstraints };
  }

  function recordingInvoke() {
    const invoked: unknown[] = [];
    return {
      invoke: (input: unknown) => {
        invoked.push(input);
        return Promise.resolve({ delivered: true });
      },
      invoked,
    };
  }

  function steps(invoked: unknown[] = []) {
    return streamProvider(
      "platform.notifications",
      async function* events(input) {
        invoked.push(input);
        await Promise.resolve();
        yield { step: 1 };
        yield { step: 2 };
      }
    );
  }

  async function streamed(result: Promise<ModuleGatewayDispatchResult>) {
    const settled = await result;
    if (settled.mode !== "stream") {
      throw new Error("expected a stream");
    }
    return settled.events[Symbol.asyncIterator]();
  }

  it("reserves a Runtime Instance while its handshake is in flight", async () => {
    const host = await runningInstallation([]);
    const gateway = createModuleGateway({ store: host.store });
    const first = new RecordingTransport();
    const pending = gateway.connect({
      capabilities: [],
      runtime: host.runtime,
      transport: first,
    });
    await first.next((frame) => frame.kind === "hello");

    await expect(
      gateway.connect({
        capabilities: [],
        runtime: host.runtime,
        transport: new RecordingTransport(),
      })
    ).rejects.toMatchObject({ code: "duplicate-request" });

    first.push(READY);
    const session = await pending;
    await session.close("done");
  });

  it("cancels an invocation whose Grant is revoked while its constraints resolve, before any provider effect", async () => {
    const host = await runningInstallation([NOTIFY]);
    const resolving = Promise.withResolvers<{ constraintsDigest: string }>();
    const constraints = constraintsThat(() => resolving.promise);
    const provider = recordingInvoke();
    const dispatcher = createModuleGatewayRuntimeDispatcher({
      providers: [
        unaryProvider("platform.notifications", provider.invoke, constraints),
      ],
      store: host.store,
    });

    const dispatch = dispatcher.dispatch({
      capabilities: host.capabilities,
      request: UNARY,
      runtime: host.runtime,
      signal: new AbortController().signal,
    });
    await constraints.asked;
    await host.revoke("platform.notifications");
    resolving.resolve({ constraintsDigest: "digest" });

    await expect(dispatch).rejects.toMatchObject({ code: "cancelled" });
    expect(provider.invoked).toEqual([]);
  });

  it("releases an admission whose constraints never resolve once the caller aborts", async () => {
    const host = await runningInstallation([NOTIFY]);
    const constraints = constraintsThat(() => new Promise(() => undefined));
    const provider = recordingInvoke();
    const dispatcher = createModuleGatewayRuntimeDispatcher({
      providers: [
        unaryProvider("platform.notifications", provider.invoke, constraints),
      ],
      store: host.store,
    });
    const caller = trackedSignal();

    const dispatch = dispatcher.dispatch({
      capabilities: host.capabilities,
      request: UNARY,
      runtime: host.runtime,
      signal: caller.signal,
    });
    await constraints.asked;
    expect(caller.listeners(), "listening while admitted").toBe(1);
    caller.abort();

    await expect(dispatch).rejects.toMatchObject({ code: "cancelled" });
    expect(caller.listeners(), "listener released").toBe(0);
    expect(provider.invoked).toEqual([]);
  });

  it("releases an admission whose constraints never resolve once the host revokes it", async () => {
    const host = await runningInstallation([NOTIFY]);
    const constraints = constraintsThat(() => new Promise(() => undefined));
    const provider = recordingInvoke();
    const dispatcher = createModuleGatewayRuntimeDispatcher({
      providers: [
        unaryProvider("platform.notifications", provider.invoke, constraints),
      ],
      store: host.store,
    });
    const caller = trackedSignal();

    const dispatch = dispatcher.dispatch({
      capabilities: host.capabilities,
      request: UNARY,
      runtime: host.runtime,
      signal: caller.signal,
    });
    await constraints.asked;
    dispatcher.revoke({
      capability: "platform.other",
      installationId: host.runtime.installationId,
      reason: "Another Grant was revoked",
    });
    dispatcher.revoke({
      capability: "platform.notifications",
      installationId: host.runtime.installationId,
      reason: "Module Grant was revoked",
    });

    await expect(dispatch).rejects.toMatchObject({ code: "cancelled" });
    expect(caller.listeners()).toBe(0);
    expect(provider.invoked).toEqual([]);
  });

  it("reports cancellation when it wins before the provider returns", async () => {
    const host = await runningInstallation([NOTIFY]);
    const controller = new AbortController();
    const started = signalled();
    const finish = Promise.withResolvers<unknown>();
    const dispatcher = createModuleGatewayRuntimeDispatcher({
      providers: [
        unaryProvider("platform.notifications", () => {
          started.done();
          return finish.promise;
        }),
      ],
      store: host.store,
    });

    const dispatch = dispatcher.dispatch({
      capabilities: host.capabilities,
      request: UNARY,
      runtime: host.runtime,
      signal: controller.signal,
    });
    await started.reached;
    controller.abort();
    finish.resolve({ delivered: true });

    await expect(dispatch).rejects.toMatchObject({ code: "cancelled" });
  });

  it("stops a stream that is cancelled or revoked between events", async () => {
    for (const end of ["abort", "revoke"] as const) {
      const host = await runningInstallation([NOTIFY]);
      const controller = new AbortController();
      const dispatcher = createModuleGatewayRuntimeDispatcher({
        providers: [steps()],
        store: host.store,
      });
      const events = await streamed(
        dispatcher.dispatch({
          capabilities: host.capabilities,
          request: STREAM,
          runtime: host.runtime,
          signal: controller.signal,
        })
      );
      expect(await events.next(), end).toEqual({
        done: false,
        value: { step: 1 },
      });
      if (end === "abort") {
        controller.abort();
      } else {
        await host.revoke("platform.notifications");
      }
      await expect(events.next(), end).rejects.toMatchObject({
        code: "cancelled",
      });
    }
  });

  it("settles and releases a stream cancelled before anyone reads it", async () => {
    const host = await runningInstallation([NOTIFY]);
    const caller = trackedSignal();
    const statuses: string[] = [];
    const invoked: unknown[] = [];
    const dispatcher = createModuleGatewayRuntimeDispatcher({
      observe: (record) => statuses.push(record.status),
      providers: [steps(invoked)],
      store: host.store,
    });

    const events = await streamed(
      dispatcher.dispatch({
        capabilities: host.capabilities,
        request: STREAM,
        runtime: host.runtime,
        signal: caller.signal,
      })
    );
    expect(statuses, "running").toEqual(["running"]);
    caller.abort();

    expect(statuses, "cancelled unread").toEqual(["running", "cancelled"]);
    expect(caller.listeners(), "released").toBe(0);
    await expect(events.next()).rejects.toMatchObject({ code: "cancelled" });
    expect(statuses, "settled once").toEqual(["running", "cancelled"]);
    expect(invoked, "provider never ran").toEqual([]);
  });

  it("records a read stream once, as complete, and releases the caller", async () => {
    const host = await runningInstallation([NOTIFY]);
    const caller = trackedSignal();
    const statuses: string[] = [];
    const dispatcher = createModuleGatewayRuntimeDispatcher({
      observe: (record) => statuses.push(record.status),
      providers: [steps()],
      store: host.store,
    });

    const settled = await dispatcher.dispatch({
      capabilities: host.capabilities,
      request: STREAM,
      runtime: host.runtime,
      signal: caller.signal,
    });
    if (settled.mode !== "stream") {
      throw new Error("expected a stream");
    }
    const events: unknown[] = [];
    for await (const event of settled.events) {
      events.push(event);
    }
    caller.abort();

    expect(events).toEqual([{ step: 1 }, { step: 2 }]);
    expect(statuses).toEqual(["running", "complete"]);
    expect(caller.listeners()).toBe(0);
  });

  it("keeps dispatching when the invocation observer throws", async () => {
    const host = await runningInstallation([NOTIFY]);
    const logged: unknown[] = [];
    const error = vi
      .spyOn(console, "error")
      .mockImplementation((...args) => logged.push(args[0]));
    try {
      const dispatcher = createModuleGatewayRuntimeDispatcher({
        observe: () => {
          throw new Error("observer broke");
        },
        providers: [
          unaryProvider("platform.notifications", () =>
            Promise.resolve({ delivered: true })
          ),
        ],
        store: host.store,
      });
      await expect(
        dispatcher.dispatch({
          capabilities: host.capabilities,
          request: UNARY,
          runtime: host.runtime,
          signal: new AbortController().signal,
        })
      ).resolves.toEqual({ mode: "unary", output: { delivered: true } });
      expect(logged).toEqual(["[modules] invocation observer failed:"]);
    } finally {
      error.mockRestore();
    }
  });

  it("refuses two providers for one capability version", async () => {
    const host = await runningInstallation([]);
    const provider = unaryProvider("platform.notifications", () =>
      Promise.resolve({})
    );
    expect(() =>
      createModuleGatewayRuntimeDispatcher({
        providers: [provider, provider],
        store: host.store,
      })
    ).toThrow(ModuleGatewayContractError);
  });

  it("settles a session even when closing its transport fails", async () => {
    const host = await runningInstallation([]);
    const gateway = createModuleGateway({ store: host.store });
    const cases = [
      [new Error("socket broke"), { message: "socket broke" }],
      ["not an error", { code: "transport-closed" }],
    ] as const;
    for (const [closeFailure, rejection] of cases) {
      const transport = new RecordingTransport({ closeFailure });
      transport.push(READY);
      const session = await gateway.connect({
        capabilities: [],
        runtime: host.runtime,
        transport,
      });
      await expect(session.close("done")).rejects.toMatchObject(rejection);
      expect(await session.closed).toEqual({
        code: "requested",
        reason: "done",
      });
    }
  });

  it("emits valid TypeScript for hyphenated capability aliases", async () => {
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
          alias: "my-tool",
          capability: "platform.notifications",
          reason: "Notify.",
          version: 1,
        },
        {
          alias: "live-events",
          capability: "platform.activity",
          reason: "Stream.",
          version: 1,
        },
      ],
      compatibility: { gateway: "1", runtime: "bun@1" },
      format: "foundry.module/1",
      program: { entry: "outputs/program/index.js" },
      views: {},
    };
    const generated = generateModuleGatewayClient({ catalog, manifest });
    expect(generated, "quoted hyphenated interface keys").toContain(
      '  readonly "my-tool": {'
    );
    expect(generated, "quoted hyphenated binding keys").toContain(
      '    "live-events": Object.freeze({'
    );

    const pack = await buildModuleSdkPack();
    const files = new Map<string, string>([
      ["/virtual/gateway.ts", generated],
      [
        "/virtual/use.ts",
        `import type { GatewayClient } from "@foundry/module-sdk";
import { bindModuleGateway } from "./gateway";

export async function run(client: GatewayClient): Promise<void> {
  const gateway = bindModuleGateway(client);
  await gateway["my-tool"].call({});
  for await (const event of gateway["live-events"].observe({})) {
    void event;
  }
}
`,
      ],
      ["/virtual/sdk/index.d.ts", packFile(pack, "dist/index.d.ts")],
    ]);
    const options: ts.CompilerOptions = {
      lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      noEmit: true,
      paths: { "@foundry/module-sdk": ["/virtual/sdk/index.d.ts"] },
      strict: true,
      target: ts.ScriptTarget.ES2022,
    };
    const host = ts.createCompilerHost(options);
    const readFile = host.readFile.bind(host);
    const fileExists = host.fileExists.bind(host);
    const directoryExists = host.directoryExists?.bind(host);
    host.readFile = (filePath) => files.get(filePath) ?? readFile(filePath);
    host.fileExists = (filePath) => files.has(filePath) || fileExists(filePath);
    host.directoryExists = (directory) =>
      directory === "/virtual" ||
      directory === "/virtual/sdk" ||
      Boolean(directoryExists?.(directory));
    host.getSourceFile = (filePath, languageVersion) => {
      const content = host.readFile(filePath);
      return content === undefined
        ? undefined
        : ts.createSourceFile(filePath, content, languageVersion, true);
    };
    const program = ts.createProgram({
      host,
      options,
      rootNames: ["/virtual/gateway.ts", "/virtual/use.ts"],
    });
    const diagnostics = ts
      .getPreEmitDiagnostics(program)
      .filter((d) => d.category === ts.DiagnosticCategory.Error)
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "));
    expect(diagnostics, "strict TypeScript diagnostics").toEqual([]);
  });
});
