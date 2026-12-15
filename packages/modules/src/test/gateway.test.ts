import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { contentIdSchema } from "@foundry/artifacts";
import {
  installationIdSchema,
  MODULE_CAPABILITY_ACTION,
  MODULE_HOST_PRINCIPAL,
  moduleInstallationPrincipal,
  PORTABLE_SCHEMA_DIALECT,
  runtimeInstanceIdSchema,
} from "@foundry/modules";
import {
  createModuleCapabilityCatalog,
  createModuleGateway,
  createModuleGatewayRuntimeDispatcher,
  generateModuleGatewayClient,
  type ModuleCapabilityCatalog,
  type ModuleCapabilityDescriptor,
  type ModuleCapabilityInvocationContext,
  type ModuleCapabilityProvider,
  type ModuleCapabilityRegistration,
  ModuleGatewayContractError,
  ModuleGatewayGenerationError,
  type ModuleGatewayInvocationRecord,
  type ModuleGatewayRuntimeDispatcher,
} from "@foundry/modules/gateway";
import { buildModuleSdkPack } from "@foundry/modules/sdk";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  arrivals,
  OBJECT_SCHEMA,
  PASS_THROUGH,
  RecordingTransport,
  runningInstallation,
  streamProvider,
  unaryProvider,
  untilAborted,
} from "./helpers/gateway-host";
import { packFile } from "./helpers/gateway-sdk";

const STRING = { $schema: PORTABLE_SCHEMA_DIALECT, type: "string" } as const;
const BOOLEAN = { $schema: PORTABLE_SCHEMA_DIALECT, type: "boolean" } as const;
const READY = { kind: "ready", mode: "runtime", protocol: 1 } as const;
const READY_DEVELOPMENT = {
  kind: "ready",
  mode: "development",
  protocol: 1,
} as const;
const START = Date.parse("2026-08-09T00:00:00.000Z");

const NOTIFY_INPUT = {
  $schema: PORTABLE_SCHEMA_DIALECT,
  additionalProperties: false,
  properties: { title: STRING },
  required: ["title"],
  type: "object",
} as const;
const NOTIFY_OUTPUT = {
  $schema: PORTABLE_SCHEMA_DIALECT,
  additionalProperties: false,
  properties: { delivered: BOOLEAN },
  required: ["delivered"],
  type: "object",
} as const;
const FORECAST_INPUT = {
  $schema: PORTABLE_SCHEMA_DIALECT,
  properties: {
    city: STRING,
    days: { $schema: PORTABLE_SCHEMA_DIALECT, type: "integer" },
    extra: { $schema: PORTABLE_SCHEMA_DIALECT, type: "array" },
    metric: BOOLEAN,
    tags: {
      $schema: PORTABLE_SCHEMA_DIALECT,
      items: STRING,
      type: "array",
    },
    unit: { $schema: PORTABLE_SCHEMA_DIALECT, enum: ["c", "f", 0, null] },
  },
  required: ["city"],
  type: "object",
} as const;
const FORECAST_OUTPUT = {
  $schema: PORTABLE_SCHEMA_DIALECT,
  additionalProperties: true,
  properties: {
    high: { $schema: PORTABLE_SCHEMA_DIALECT, type: "number" },
    note: { $schema: PORTABLE_SCHEMA_DIALECT, description: "free form" },
    nothing: { $schema: PORTABLE_SCHEMA_DIALECT, type: "null" },
  },
  type: "object",
} as const;

function invoke(
  id: string,
  alias: string,
  input: unknown,
  mode: "stream" | "unary" = "unary"
) {
  return { alias, id, input, kind: "invoke", mode };
}

function notifyProvider(held: ReturnType<typeof arrivals<HeldCall>>) {
  const contexts: ModuleCapabilityInvocationContext[] = [];
  const provider: ModuleCapabilityProvider = {
    registration: {
      descriptor: {
        capability: "platform.notifications",
        documentation: "Send a notification.",
        input: NOTIFY_INPUT,
        output: NOTIFY_OUTPUT,
        version: 1,
      },
      input: {
        description: NOTIFY_INPUT,
        parse: (value) => {
          const title = (value as { title?: unknown } | null)?.title;
          if (typeof title !== "string") {
            throw new Error("title is required");
          }
          return { title };
        },
      },
      invoke: (input, context) => {
        contexts.push(context);
        const { title } = input as { title: string };
        if (title === "hold") {
          held.push({ context });
          return untilAborted(context.signal);
        }
        if (title === "boom") {
          return Promise.reject(new Error("credential: private-value"));
        }
        if (title === "bad") {
          return Promise.resolve("not an object");
        }
        return Promise.resolve({ delivered: true });
      },
      mode: "unary",
      output: {
        description: NOTIFY_OUTPUT,
        parse: (value) => {
          if (typeof value !== "object" || value === null) {
            throw new Error("not an object");
          }
          return value;
        },
      },
    },
    resolveConstraints: () => Promise.resolve({ constraintsDigest: "digest" }),
  };
  return { contexts, provider };
}

interface HeldCall {
  readonly context: ModuleCapabilityInvocationContext;
}

function activityProvider(held: ReturnType<typeof arrivals<HeldCall>>) {
  return streamProvider(
    "platform.activity",
    async function* events(input, context) {
      const {
        count = 0,
        fail = false,
        hold = false,
      } = input as {
        count?: number;
        fail?: boolean;
        hold?: boolean;
      };
      if (fail) {
        throw new Error("credential: private-value");
      }
      for (let step = 1; step <= count; step += 1) {
        yield await Promise.resolve({ step });
      }
      if (hold) {
        yield { step: 1 };
        held.push({ context });
        await untilAborted(context.signal).catch(() => undefined);
      }
    }
  );
}

function forecastProvider(): ModuleCapabilityProvider {
  return {
    registration: {
      descriptor: {
        capability: "platform.forecast",
        documentation: "Read a forecast.",
        input: FORECAST_INPUT,
        output: FORECAST_OUTPUT,
        version: 2,
      },
      input: { description: FORECAST_INPUT, parse: (value) => value },
      invoke: () => Promise.resolve({ high: 21 }),
      mode: "unary",
      output: { description: FORECAST_OUTPUT, parse: (value) => value },
    },
    resolveConstraints: () => Promise.resolve({ constraintsDigest: "digest" }),
  };
}

const SELECTIONS = [
  { alias: "notify", capability: "platform.notifications" },
  { alias: "activity", capability: "platform.activity" },
  { alias: "denied", capability: "platform.denied" },
  { alias: "ungranted", capability: "platform.ungranted", grant: false },
  { alias: "missing", capability: "platform.missing" },
] as const;

function sweepProviders() {
  const held = arrivals<HeldCall>();
  const notify = notifyProvider(held);
  const refusedEffects: string[] = [];
  const providers = [
    notify.provider,
    activityProvider(held),
    unaryProvider(
      "platform.denied",
      () => {
        refusedEffects.push("denied");
        return Promise.resolve({});
      },
      { resolveConstraints: () => Promise.reject(new Error("no")) }
    ),
    unaryProvider("platform.ungranted", () => {
      refusedEffects.push("ungranted");
      return Promise.resolve({});
    }),
  ];
  return { contexts: notify.contexts, held, providers, refusedEffects };
}

describe("the Module Gateway serving a Program", () => {
  it("publishes a catalog, serves a runtime session to shutdown, feeds development, and generates the client", async () => {
    const { contexts, held, providers } = sweepProviders();
    const catalog = createModuleCapabilityCatalog({
      generation: 1,
      registrations: [
        ...providers.map((provider) => provider.registration),
        forecastProvider().registration,
      ],
    });
    expect(
      catalog.capabilities.map(
        ({ capability, mode, version }) => `${capability}@${version}:${mode}`
      ),
      "catalog"
    ).toEqual([
      "platform.notifications@1:unary",
      "platform.activity@1:stream",
      "platform.denied@1:unary",
      "platform.ungranted@1:unary",
      "platform.forecast@2:unary",
    ]);
    expect(catalog.capabilities[0], "catalog descriptor").toEqual({
      capability: "platform.notifications",
      documentation: "Send a notification.",
      input: NOTIFY_INPUT,
      mode: "unary",
      output: NOTIFY_OUTPUT,
      version: 1,
    });
    expect(
      Object.isFrozen(catalog) && Object.isFrozen(catalog.capabilities),
      "catalog frozen"
    ).toBe(true);

    const host = await runningInstallation(SELECTIONS);
    const records: ModuleGatewayInvocationRecord[] = [];
    const dispatcher = createModuleGatewayRuntimeDispatcher({
      now: () => new Date(START),
      observe: (record) => records.push(record),
      providers,
      store: host.store,
    });
    const gateway = createModuleGateway({
      maximumInFlight: 2,
      runtimeDispatcher: dispatcher,
      store: host.store,
    });

    const transport = new RecordingTransport();
    transport.push(READY);
    const session = await gateway.connect({
      capabilities: host.capabilities,
      runtime: host.runtime,
      transport,
    });
    expect(transport.sent, "hello").toEqual([
      {
        binding: {
          generation: host.runtime.generation,
          installationId: "installation-1",
          moduleId: "module-1",
          releaseId: host.runtime.contentId,
          runtimeInstanceId: "runtime-1",
        },
        kind: "hello",
        mode: "runtime",
        protocol: 1,
      },
    ]);
    expect(session.mode, "session mode").toBe("runtime");
    await expect(
      gateway.connect({
        capabilities: host.capabilities,
        runtime: host.runtime,
        transport: new RecordingTransport(),
      }),
      "second connection for the instance"
    ).rejects.toMatchObject({ code: "duplicate-request" });
    await expect(
      session.publishCatalogChange("catalog-2"),
      "runtime catalog change"
    ).rejects.toMatchObject({ code: "invalid-frame" });

    transport.push(invoke("unary-1", "notify", { title: "Hi" }));
    expect(await transport.reply("unary-1"), "unary result").toEqual({
      id: "unary-1",
      kind: "result",
      output: { delivered: true },
    });
    expect(contexts[0], "provider context").toMatchObject({
      constraints: null,
      invocationId: "runtime:runtime-1:request:unary-1",
      principal: {
        contentId: host.runtime.contentId,
        generation: host.runtime.generation,
        installationId: "installation-1",
        moduleId: "module-1",
        runtimeInstanceId: "runtime-1",
      },
    });

    transport.push(invoke("stream-1", "activity", { count: 2 }, "stream"));
    await transport.reply("stream-1");
    expect(transport.framesFor("stream-1"), "stream frames").toEqual([
      { event: { step: 1 }, id: "stream-1", kind: "next" },
      { event: { step: 2 }, id: "stream-1", kind: "next" },
      { id: "stream-1", kind: "complete" },
    ]);

    transport.push({ kind: "heartbeat", sequence: 7 });
    transport.push({ id: "nobody", kind: "cancel" });
    transport.push(invoke("unary-2", "notify", { title: "hold" }));
    const heldUnary = await held.next();
    transport.push(invoke("stream-2", "activity", { hold: true }, "stream"));
    const heldStream = await held.next();
    transport.push(invoke("unary-3", "notify", { title: "Hi" }));
    expect(await transport.reply("unary-3"), "in-flight limit").toEqual({
      code: "capacity-exceeded",
      id: "unary-3",
      kind: "failure",
      message: "Gateway has reached its in-flight request limit",
    });
    transport.push({ id: "unary-2", kind: "cancel" });
    expect(await transport.reply("unary-2"), "cancelled unary").toEqual({
      code: "cancelled",
      id: "unary-2",
      kind: "failure",
      message: "Gateway request was cancelled",
    });
    expect(heldUnary.context.signal.aborted, "unary provider aborted").toBe(
      true
    );
    transport.push({ id: "stream-2", kind: "cancel" });
    expect(await transport.reply("stream-2"), "cancelled stream").toMatchObject(
      { code: "cancelled", kind: "failure" }
    );
    expect(heldStream.context.signal.aborted, "stream provider aborted").toBe(
      true
    );

    transport.push(invoke("unary-4", "notify", { title: "hold" }));
    const revoked = await held.next();
    await host.revoke("platform.notifications");
    expect(revoked.context.signal.aborted, "revocation aborts work").toBe(true);
    expect(await transport.reply("unary-4"), "revoked in flight").toMatchObject(
      { code: "cancelled", kind: "failure" }
    );
    transport.push(invoke("unary-5", "notify", { title: "Hi" }));
    expect(await transport.reply("unary-5"), "revoked Grant").toMatchObject({
      code: "unauthorized",
      kind: "failure",
    });
    expect(
      contexts.some((context) => context.invocationId.endsWith(":unary-5")),
      "revoked Grant reaches no provider"
    ).toBe(false);
    transport.push(invoke("stream-3", "activity", { count: 1 }, "stream"));
    expect(
      await transport.reply("stream-3"),
      "other Grants keep working"
    ).toEqual({ id: "stream-3", kind: "complete" });

    expect(
      records.map((record) => [
        record.invocationId.replace("runtime:runtime-1:request:", ""),
        record.status,
        "errorCode" in record ? record.errorCode : undefined,
      ]),
      "invocation records"
    ).toEqual([
      ["unary-1", "complete", undefined],
      ["stream-1", "running", undefined],
      ["stream-1", "complete", undefined],
      ["stream-2", "running", undefined],
      ["unary-2", "cancelled", "cancelled"],
      ["stream-2", "cancelled", "cancelled"],
      ["unary-4", "cancelled", "cancelled"],
      ["unary-5", "denied", "unauthorized"],
      ["stream-3", "running", undefined],
      ["stream-3", "complete", undefined],
    ]);
    expect(records[0], "record shape").toMatchObject({
      capability: { name: "platform.notifications", version: 1 },
      endedAt: new Date(START).toISOString(),
      mode: "unary",
      startedAt: new Date(START).toISOString(),
    });

    transport.push({ kind: "shutdown", reason: "  Program stopped  " });
    expect(await session.closed, "Program shutdown").toEqual({
      code: "requested",
      reason: "Program stopped",
    });
    expect(transport.closeReasons, "transport closed").toEqual([
      "Program stopped",
    ]);

    const restarted = new RecordingTransport();
    restarted.push(READY);
    const second = await gateway.connect({
      capabilities: host.capabilities,
      runtime: host.runtime,
      transport: restarted,
    });
    await second.close("   ");
    expect(await second.closed, "host close").toEqual({
      code: "requested",
      reason: "Gateway session closed",
    });

    const dropped = new RecordingTransport();
    dropped.push(READY);
    const third = await gateway.connect({
      capabilities: host.capabilities,
      runtime: host.runtime,
      transport: dropped,
    });
    dropped.push(invoke("stream-4", "activity", { hold: true }, "stream"));
    const orphan = await held.next();
    dropped.disconnect();
    expect(await third.closed, "transport dropped").toMatchObject({
      code: "transport-closed",
    });
    expect(orphan.context.signal.aborted, "disconnect aborts work").toBe(true);
    expect(dropped.closeReasons, "dropped transport not closed again").toEqual(
      []
    );

    const development = new RecordingTransport();
    development.push(READY_DEVELOPMENT);
    const developmentSession = await gateway.connectDevelopment({
      catalog,
      developmentId: "project-1/environment-1",
      transport: development,
    });
    expect(development.sent, "development handshake").toEqual([
      {
        binding: { developmentId: "project-1/environment-1" },
        kind: "hello",
        mode: "development",
        protocol: 1,
      },
      { catalog, kind: "catalog.snapshot" },
    ]);
    await developmentSession.publishCatalogChange("catalog-2");
    expect(development.sent.at(-1), "catalog change").toEqual({
      kind: "catalog.changed",
      revision: "catalog-2",
    });
    await expect(
      developmentSession.publishCatalogChange(""),
      "blank catalog revision"
    ).rejects.toMatchObject({ code: "invalid-frame" });
    development.push({ kind: "heartbeat", sequence: 1 });
    development.push(invoke("dev-1", "notify", { title: "Hi" }));
    expect(
      await developmentSession.closed,
      "development refuses invocations"
    ).toEqual({
      code: "protocol-error",
      reason:
        "Development Gateway sessions accept only heartbeat and shutdown frames",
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
          alias: "forecast",
          capability: "platform.forecast",
          reason: "Forecast.",
          version: 2,
        },
        {
          alias: "activity",
          capability: "platform.activity",
          reason: "Activity.",
          version: 1,
        },
      ],
      compatibility: { gateway: "1", runtime: "bun@1" },
      format: "foundry.module/1",
      program: { entry: "outputs/program/server.js" },
      views: {},
    };
    const generated = generateModuleGatewayClient({ catalog, manifest });
    expect(
      generateModuleGatewayClient({ catalog, manifest }),
      "deterministic"
    ).toBe(generated);
    expect(
      generateModuleGatewayClient({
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
    ).toBe(generated);
    expect(
      generated.split("\n").filter((line) => line.includes("(input")),
      "generated members"
    ).toEqual([
      "    observe(input: Record<string, never>, options?: { signal?: AbortSignal }): AsyncIterable<Record<string, never>>;",
      '    call(input: { readonly "city": string; readonly "days"?: number; readonly "extra"?: ReadonlyArray<unknown>; readonly "metric"?: boolean; readonly "tags"?: ReadonlyArray<string>; readonly "unit"?: "c" | "f" | 0 | null; }, options?: { signal?: AbortSignal }): Promise<{ readonly "high"?: number; readonly "note"?: unknown; readonly "nothing"?: null; readonly [key: string]: unknown; }>;',
      '    call(input: { readonly "title": string; }, options?: { signal?: AbortSignal }): Promise<{ readonly "delivered": boolean; }>;',
      '    activity: Object.freeze({ observe: (input: Record<string, never>, options?: { signal?: AbortSignal }) => client.observe("activity", input, options) as AsyncIterable<Record<string, never>> }),',
      '    forecast: Object.freeze({ call: (input: { readonly "city": string; readonly "days"?: number; readonly "extra"?: ReadonlyArray<unknown>; readonly "metric"?: boolean; readonly "tags"?: ReadonlyArray<string>; readonly "unit"?: "c" | "f" | 0 | null; }, options?: { signal?: AbortSignal }) => client.call("forecast", input, options) as Promise<{ readonly "high"?: number; readonly "note"?: unknown; readonly "nothing"?: null; readonly [key: string]: unknown; }> }),',
      '    notify: Object.freeze({ call: (input: { readonly "title": string; }, options?: { signal?: AbortSignal }) => client.call("notify", input, options) as Promise<{ readonly "delivered": boolean; }> }),',
    ]);
    expect(
      generated.includes("Send a notification."),
      "documentation stays out"
    ).toBe(false);
    expect(
      await typecheck(generated),
      "generated client typechecks, refusing a missing title and a stream call"
    ).toEqual([
      expect.stringContaining(`Property '"title"' is missing`),
      expect.stringContaining("Property 'call' does not exist"),
    ]);
  }, 30_000);

  it("resolves ungranted declared capabilities through live pending approvals", async () => {
    const host = await runningInstallation([
      { alias: "notify", capability: "platform.notifications", grant: false },
    ]);
    let calls = 0;
    const dispatcher = createModuleGatewayRuntimeDispatcher({
      liveApprovals: true,
      providers: [
        unaryProvider("platform.notifications", async (input) => {
          calls += 1;
          return { calls, input };
        }),
      ],
      store: host.store,
    });

    const waitForPending = async () => {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const pending = await host.store.authorization.listGrants({
          action: MODULE_CAPABILITY_ACTION,
          principal: moduleInstallationPrincipal(host.runtime.installationId),
          state: "pending",
        });
        const [firstPending] = pending;
        if (firstPending !== undefined) {
          return firstPending;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error("Expected a pending grant to be opened");
    };

    const callNotify = (
      id: string,
      options: {
        readonly runtime?: typeof host.runtime;
        readonly signal?: AbortSignal;
      } = {}
    ) =>
      dispatcher.dispatch({
        capabilities: host.capabilities,
        request: {
          alias: "notify",
          id,
          input: { id },
          kind: "invoke",
          mode: "unary",
        },
        runtime: options.runtime ?? host.runtime,
        signal: options.signal ?? new AbortController().signal,
      });

    const deniedCall = callNotify("live-deny");
    const deniedPending = await waitForPending();
    expect(deniedPending.sessionId, "pending omits sessionId").toBeUndefined();
    expect(
      deniedPending.usesRemaining,
      "pending omits usesRemaining"
    ).toBeUndefined();
    await host.store.authorization.deny(deniedPending.id, {
      approver: MODULE_HOST_PRINCIPAL,
      reason: "User declined",
    });
    await expect(deniedCall, "denied live request").rejects.toMatchObject({
      code: "unauthorized",
    });
    expect(calls, "handler never ran on deny").toBe(0);

    const onceCall = callNotify("live-once-1");
    const oncePending = await waitForPending();
    await host.store.authorization.approve(oncePending.id, {
      approver: MODULE_HOST_PRINCIPAL,
      rootAuthority: true,
      usesRemaining: 1,
    });
    expect(await onceCall, "once approval succeeds").toEqual({
      mode: "unary",
      output: { calls: 1, input: { id: "live-once-1" } },
    });

    const sessionCall1 = callNotify("live-session-1");
    const sessionPending = await waitForPending();
    expect(sessionPending.id, "fresh pending after once").not.toBe(
      oncePending.id
    );
    await host.store.authorization.approve(sessionPending.id, {
      approver: MODULE_HOST_PRINCIPAL,
      rootAuthority: true,
      sessionId: host.runtime.runtimeInstanceId,
    });
    expect(await sessionCall1, "session approval first call").toEqual({
      mode: "unary",
      output: { calls: 2, input: { id: "live-session-1" } },
    });
    expect(
      await callNotify("live-session-2"),
      "session approval covers second call on same runtime"
    ).toEqual({
      mode: "unary",
      output: { calls: 3, input: { id: "live-session-2" } },
    });

    const otherRuntime = {
      ...host.runtime,
      runtimeInstanceId: runtimeInstanceIdSchema.parse("runtime-2"),
    };
    const otherCall = callNotify("live-other-runtime", {
      runtime: otherRuntime,
    });
    const otherPending = await waitForPending();
    await host.store.authorization.deny(otherPending.id, {
      approver: MODULE_HOST_PRINCIPAL,
      reason: "Different session",
    });
    await expect(
      otherCall,
      "session grant does not cross runtime instances"
    ).rejects.toMatchObject({ code: "unauthorized" });

    await host.store.authorization.revoke(
      { grantId: sessionPending.id, kind: "grant" },
      "Session ended"
    );

    const abortController = new AbortController();
    const abortedCall = callNotify("live-abort", {
      signal: abortController.signal,
    });
    const abortedPending = await waitForPending();
    abortController.abort();
    await expect(abortedCall, "aborted live approval").rejects.toMatchObject({
      code: "cancelled",
    });
    expect(
      (await host.store.authorization.getGrant(abortedPending.id))?.state,
      "aborted pending grant is revoked"
    ).toBe("revoked");

    const timingOutDispatcher = createModuleGatewayRuntimeDispatcher({
      liveApprovals: { timeoutMs: 25 },
      providers: [
        unaryProvider("platform.notifications", async () => ({ ok: true })),
      ],
      store: host.store,
    });
    const timedOutGrantId = new Promise<typeof deniedPending.id>((resolve) => {
      const unwatch = host.store.authorization.watch((event) => {
        if (event.type === "grant.requested") {
          unwatch();
          resolve(event.grant.id);
        }
      });
    });
    const timedOutCall = timingOutDispatcher.dispatch({
      capabilities: host.capabilities,
      request: {
        alias: "notify",
        id: "live-timeout",
        input: {},
        kind: "invoke",
        mode: "unary",
      },
      runtime: host.runtime,
      signal: new AbortController().signal,
    });
    const timedOutAssertion = expect(
      timedOutCall,
      "timed out approval"
    ).rejects.toMatchObject({
      code: "unauthorized",
    });
    const capturedTimedOutId = await timedOutGrantId;
    await timedOutAssertion;
    expect(
      (await host.store.authorization.getGrant(capturedTimedOutId))?.state,
      "timed out pending grant is revoked"
    ).toBe("revoked");

    const slowLookup = Promise.withResolvers<null>();
    const getGrantSpy = vi
      .spyOn(host.store.authorization, "getGrant")
      .mockImplementationOnce(() => slowLookup.promise);
    const raceController = new AbortController();
    const raceCall = callNotify("live-abort-race", {
      signal: raceController.signal,
    });
    const racePending = await waitForPending();
    await host.store.authorization.approve(racePending.id, {
      approver: MODULE_HOST_PRINCIPAL,
      rootAuthority: true,
      sessionId: host.runtime.runtimeInstanceId,
    });
    raceController.abort();
    slowLookup.resolve(null);
    getGrantSpy.mockRestore();
    await raceCall.catch(() => undefined);
    expect(
      (await host.store.authorization.getGrant(racePending.id))?.state,
      "approved grant stays active despite concurrent abort"
    ).toBe("active");
    await host.store.authorization.revoke(
      { grantId: racePending.id, kind: "grant" },
      "Reset after race test"
    );

    const lookupFailSpy = vi
      .spyOn(host.store.authorization, "getGrant")
      .mockRejectedValueOnce(new Error("lookup failed"));
    const lookupFailGrantId = new Promise<typeof deniedPending.id>(
      (resolve) => {
        const unwatch = host.store.authorization.watch((event) => {
          if (event.type === "grant.requested") {
            unwatch();
            resolve(event.grant.id);
          }
        });
      }
    );
    const lookupFailCall = callNotify("live-lookup-fail");
    await expect(lookupFailCall, "lookup failure propagates").rejects.toThrow(
      "lookup failed"
    );
    lookupFailSpy.mockRestore();
    expect(
      (await host.store.authorization.getGrant(await lookupFailGrantId))?.state,
      "failed lookup cancels pending grant"
    ).toBe("revoked");

    const sibling1 = callNotify("live-sibling-1");
    const sibling2 = callNotify("live-sibling-2");
    let siblingPending: readonly (typeof deniedPending)[] = [];
    for (let attempt = 0; attempt < 50; attempt += 1) {
      siblingPending = await host.store.authorization.listGrants({
        action: MODULE_CAPABILITY_ACTION,
        principal: moduleInstallationPrincipal(host.runtime.installationId),
        state: "pending",
      });
      if (siblingPending.length === 2) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(siblingPending, "two pending grants created").toHaveLength(2);
    const [firstSibling, secondSibling] = siblingPending;
    if (!(firstSibling && secondSibling)) {
      throw new Error("Expected two pending sibling grants");
    }
    await host.store.authorization.approve(firstSibling.id, {
      approver: MODULE_HOST_PRINCIPAL,
      rootAuthority: true,
      sessionId: host.runtime.runtimeInstanceId,
    });
    const [siblingResult1, siblingResult2] = await Promise.all([
      sibling1,
      sibling2,
    ]);
    expect(siblingResult1.mode, "first sibling succeeds").toBe("unary");
    expect(siblingResult2.mode, "second sibling unblocks").toBe("unary");
    expect(
      (await host.store.authorization.getGrant(secondSibling.id))?.state,
      "redundant sibling pending grant is revoked"
    ).toBe("revoked");
    await host.store.authorization.revoke(
      { grantId: firstSibling.id, kind: "grant" },
      "Reset after sibling test"
    );

    const requestGate = Promise.withResolvers<void>();
    const requestStarted = Promise.withResolvers<void>();
    const originalRequest = host.store.authorization.request.bind(
      host.store.authorization
    );
    const requestSpy = vi
      .spyOn(host.store.authorization, "request")
      .mockImplementationOnce(async (input) => {
        requestStarted.resolve();
        await requestGate.promise;
        return originalRequest(input);
      });
    const revokedDuringRequest = callNotify("live-revoke-in-flight");
    const revokedAssertion = expect(
      revokedDuringRequest,
      "revoke during request rejects unauthorized"
    ).rejects.toMatchObject({ code: "unauthorized" });
    await requestStarted.promise;
    dispatcher.revoke({
      capability: "platform.notifications",
      installationId: host.runtime.installationId,
      reason: "Revoked during request creation",
    });
    requestGate.resolve();
    await revokedAssertion;
    requestSpy.mockRestore();
    expect(
      await host.store.authorization.listGrants({
        action: MODULE_CAPABILITY_ACTION,
        principal: moduleInstallationPrincipal(host.runtime.installationId),
        state: "pending",
      }),
      "in-flight pending grant cancelled after revoke"
    ).toEqual([]);

    await host.store.authorization.restrict({
      holder: {
        kind: "exact",
        principal: moduleInstallationPrincipal(host.runtime.installationId),
      },
      kind: "deny",
      reason: "Blocked by policy",
      scope: {
        action: MODULE_CAPABILITY_ACTION,
        target: { kind: "exact", value: "platform.notifications@1" },
      },
    });
    await expect(
      callNotify("live-restricted"),
      "restricted capability does not wait for approval"
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(
      await host.store.authorization.listGrants({
        action: MODULE_CAPABILITY_ACTION,
        principal: moduleInstallationPrincipal(host.runtime.installationId),
        state: "pending",
      }),
      "no pending grant created under deny restriction"
    ).toEqual([]);
  });

  it("refuses connections it cannot bind", async () => {
    const host = await runningInstallation([]);
    const gateway = createModuleGateway({ store: host.store });
    const busy = new RecordingTransport();
    busy.push(READY_DEVELOPMENT);
    const busySession = await gateway.connectDevelopment({
      catalog: { capabilities: [], generation: 0 },
      developmentId: "busy",
      transport: busy,
    });
    const runtime = (
      transport: RecordingTransport,
      identity: Partial<typeof host.runtime> = {}
    ) =>
      gateway.connect({
        capabilities: [],
        runtime: { ...host.runtime, ...identity },
        transport,
      });
    const cases: readonly (readonly [
      string,
      (transport: RecordingTransport) => Promise<unknown>,
      string,
      readonly string[],
    ])[] = [
      [
        "stale generation",
        (transport) => runtime(transport, { generation: 9 }),
        "stale-runtime",
        [],
      ],
      [
        "unselected content",
        (transport) =>
          runtime(transport, {
            contentId: contentIdSchema.parse("unselected-content"),
          }),
        "stale-runtime",
        [],
      ],
      [
        "missing installation",
        (transport) =>
          runtime(transport, {
            installationId: installationIdSchema.parse("missing"),
          }),
        "stale-runtime",
        [],
      ],
      [
        "newer protocol",
        (transport) => {
          transport.push({ ...READY, protocol: 2 });
          return runtime(transport);
        },
        "incompatible-protocol",
        ["Gateway handshake rejected"],
      ],
      [
        "ready in the wrong mode",
        (transport) => {
          transport.push(READY_DEVELOPMENT);
          return runtime(transport);
        },
        "incompatible-protocol",
        ["Gateway handshake rejected"],
      ],
      [
        "frames end before ready",
        (transport) => {
          transport.close("ended");
          return runtime(transport);
        },
        "incompatible-protocol",
        ["ended", "Gateway handshake rejected"],
      ],
      [
        "transport closes before ready",
        (transport) => {
          const pending = runtime(transport);
          transport.signalClosed();
          return pending;
        },
        "transport-closed",
        ["Gateway handshake rejected"],
      ],
      [
        "blank development identity",
        (transport) =>
          gateway.connectDevelopment({
            catalog: { capabilities: [], generation: 0 },
            developmentId: "",
            transport,
          }),
        "invalid-frame",
        [],
      ],
      [
        "development identity in use",
        (transport) =>
          gateway.connectDevelopment({
            catalog: { capabilities: [], generation: 0 },
            developmentId: "busy",
            transport,
          }),
        "duplicate-request",
        [],
      ],
    ];
    for (const [name, connect, code, closeReasons] of cases) {
      const transport = new RecordingTransport();
      await expect(connect(transport), name).rejects.toMatchObject({ code });
      expect(transport.closeReasons, `${name} closes`).toEqual(closeReasons);
    }
    expect(
      () => createModuleGateway({ maximumInFlight: 0, store: host.store }),
      "invalid settings"
    ).toThrow(ModuleGatewayContractError);
    await busySession.close("done");
  });

  it("answers each refused invocation with its failure code and keeps serving", async () => {
    const { contexts, providers, refusedEffects } = sweepProviders();
    const host = await runningInstallation(SELECTIONS);
    const invoked = () =>
      contexts.map((context) => context.invocationId.split(":").at(-1));
    const gateway = createModuleGateway({
      runtimeDispatcher: createModuleGatewayRuntimeDispatcher({
        providers,
        store: host.store,
      }),
      store: host.store,
    });
    const transport = new RecordingTransport();
    transport.push(READY);
    const session = await gateway.connect({
      capabilities: host.capabilities,
      runtime: host.runtime,
      transport,
    });
    const cases = [
      ["undeclared alias", invoke("a", "nowhere", {}), "unknown-alias"],
      ["no provider", invoke("b", "missing", {}), "unknown-capability"],
      ["invalid input", invoke("c", "notify", { title: 1 }), "invalid-input"],
      [
        "wrong mode",
        invoke("d", "notify", { title: "Hi" }, "stream"),
        "invalid-frame",
      ],
      [
        "provider throws",
        invoke("e", "notify", { title: "boom" }),
        "provider-failure",
      ],
      [
        "invalid output",
        invoke("f", "notify", { title: "bad" }),
        "provider-failure",
      ],
      [
        "stream provider throws",
        invoke("s", "activity", { fail: true }, "stream"),
        "provider-failure",
      ],
      ["constraints denied", invoke("g", "denied", {}), "unauthorized"],
      ["no Grant", invoke("h", "ungranted", {}), "unauthorized"],
      [
        "reused ID",
        invoke("a", "notify", { title: "Hi" }),
        "duplicate-request",
      ],
    ] as const;
    for (const [name, frame, code] of cases) {
      transport.push(frame);
      const reply = await transport.next(
        (sent) =>
          sent.id === frame.id && sent.kind === "failure" && sent.code === code
      );
      expect(reply, name).toMatchObject({ code, kind: "failure" });
    }
    expect(
      transport.sent.find((frame) => frame.id === "e"),
      "provider details stay private"
    ).toEqual({
      code: "provider-failure",
      id: "e",
      kind: "failure",
      message: "Gateway provider failed",
    });
    expect(
      { invoked: invoked(), refusedEffects },
      "only admitted requests reach a provider"
    ).toEqual({ invoked: ["e", "f"], refusedEffects: [] });
    await host.store.stopInstallation({
      by: "user",
      expectedGeneration: host.runtime.generation,
      holder: "host",
      installationId: host.runtime.installationId,
      leaseExpiresAt: null,
      now: START + 180_000,
    });
    transport.push(invoke("z", "notify", { title: "Hi" }));
    expect(await transport.reply("z"), "stopped Installation").toMatchObject({
      code: "stale-runtime",
    });
    expect(invoked(), "stopped Installation reaches no provider").toEqual([
      "e",
      "f",
    ]);
    await session.close("done");
  });

  it("closes sessions whose frames break the protocol", async () => {
    const host = await runningInstallation([]);
    const gateway = createModuleGateway({
      maximumFrameBytes: 512,
      store: host.store,
    });
    const cyclic: Record<string, unknown> = { kind: "heartbeat" };
    cyclic.self = cyclic;
    const cases = [
      ["text frame", "hello", "Gateway frame must be an object"],
      ["unknown kind", { kind: "result" }, "Gateway frame shape is invalid"],
      [
        "invoke without input",
        { alias: "a", id: "1", kind: "invoke", mode: "unary" },
        "Gateway frame shape is invalid",
      ],
      [
        "oversized frame",
        invoke("1", "a", "x".repeat(1024)),
        "Gateway frame exceeds the configured byte limit",
      ],
      [
        "unserializable frame",
        cyclic,
        "Gateway frame must be JSON serializable",
      ],
    ] as const;
    for (const [name, frame, reason] of cases) {
      const transport = new RecordingTransport();
      transport.push(READY);
      const session = await gateway.connect({
        capabilities: [],
        runtime: host.runtime,
        transport,
      });
      transport.push(frame);
      expect(await session.closed, name).toEqual({
        code: "protocol-error",
        reason,
      });
    }
  });

  it("refuses work when the host dispatcher is missing, answers in the wrong mode, or fails", async () => {
    const host = await runningInstallation([]);
    const wrongMode: ModuleGatewayRuntimeDispatcher = {
      dispatch: () => Promise.resolve({ mode: "unary", output: {} }),
      revoke: () => undefined,
    };
    const leaking: ModuleGatewayRuntimeDispatcher = {
      dispatch: () => Promise.reject(new Error("credential: private-value")),
      revoke: () => undefined,
    };
    const cases = [
      [undefined, "unknown-capability"],
      [wrongMode, "invalid-output"],
      [leaking, "provider-failure"],
    ] as const;
    for (const [runtimeDispatcher, code] of cases) {
      const gateway = createModuleGateway({
        runtimeDispatcher,
        store: host.store,
      });
      const transport = new RecordingTransport();
      transport.push(READY);
      const session = await gateway.connect({
        capabilities: [],
        runtime: host.runtime,
        transport,
      });
      transport.push(invoke("1", "any", {}, "stream"));
      expect(await transport.reply("1"), code).toMatchObject({ code });
      expect(
        JSON.stringify(transport.sent),
        `${code} keeps secrets`
      ).not.toContain("private-value");
      await session.close("done");
    }
  });

  describe("on a clock", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("keeps an answering Program, drops a silent one, and times out a handshake", async () => {
      vi.useFakeTimers();
      const host = await runningInstallation([]);
      const gateway = createModuleGateway({
        handshakeTimeoutMs: 1000,
        heartbeatIntervalMs: 100,
        store: host.store,
      });
      const transport = new RecordingTransport();
      transport.push(READY);
      const session = await gateway.connect({
        capabilities: [],
        runtime: host.runtime,
        transport,
      });
      for (let beat = 1; beat <= 4; beat += 1) {
        await vi.advanceTimersByTimeAsync(100);
        transport.push({ kind: "heartbeat", sequence: beat });
      }
      expect(
        transport.sent.filter((frame) => frame.kind === "heartbeat"),
        "answered heartbeats"
      ).toEqual(
        [1, 2, 3, 4].map((sequence) => ({ kind: "heartbeat", sequence }))
      );
      await vi.advanceTimersByTimeAsync(300);
      expect(await session.closed, "silent Program").toEqual({
        code: "protocol-error",
        reason: "Gateway heartbeat timed out",
      });
      expect(
        transport.sent.filter((frame) => frame.kind === "heartbeat").length,
        "two unanswered beats"
      ).toBe(6);

      const slow = new RecordingTransport();
      const pending = gateway.connect({
        capabilities: [],
        runtime: host.runtime,
        transport: slow,
      });
      const refused = expect(
        pending,
        "handshake timeout"
      ).rejects.toMatchObject({ code: "timeout" });
      await vi.advanceTimersByTimeAsync(1000);
      await refused;
    });
  });

  it("rejects provider registrations that would publish a wrong catalog", () => {
    const base = unaryProvider("platform.notifications", () =>
      Promise.resolve({})
    ).registration as Extract<ModuleCapabilityRegistration, { mode: "unary" }>;
    const stream = streamProvider("platform.activity", async function* none() {
      yield* [];
    }).registration as Extract<
      ModuleCapabilityRegistration,
      { mode: "stream" }
    >;
    const drifted = {
      description: { $schema: PORTABLE_SCHEMA_DIALECT, type: "string" },
      parse: (value: unknown) => value,
    } as const;
    const cases: readonly (readonly [
      string,
      number,
      readonly ModuleCapabilityRegistration[],
      string,
    ])[] = [
      ["negative generation", -1, [], "non-negative safe integer"],
      [
        "unnamespaced",
        0,
        [{ ...base, descriptor: { ...base.descriptor, capability: "notify" } }],
        "owner-namespaced",
      ],
      [
        "version zero",
        0,
        [{ ...base, descriptor: { ...base.descriptor, version: 0 } }],
        "invalid version",
      ],
      [
        "blank documentation",
        0,
        [{ ...base, descriptor: { ...base.descriptor, documentation: " " } }],
        "requires documentation",
      ],
      ["duplicate", 0, [base, base], "registered more than once"],
      [
        "input drift",
        0,
        [{ ...base, input: drifted }],
        "input schema disagrees",
      ],
      [
        "output drift",
        0,
        [{ ...base, output: drifted }],
        "output schema disagrees",
      ],
      [
        "event drift",
        0,
        [{ ...stream, event: drifted }],
        "event schema disagrees",
      ],
    ];
    for (const [name, generation, registrations, message] of cases) {
      expect(
        () => createModuleCapabilityCatalog({ generation, registrations }),
        name
      ).toThrow(message);
    }
    expect(
      createModuleCapabilityCatalog({
        generation: 0,
        registrations: [
          {
            ...base,
            input: {
              ...PASS_THROUGH,
              description: { $schema: PORTABLE_SCHEMA_DIALECT, type: "object" },
            },
          },
        ],
      }).capabilities[0]?.input,
      "equivalent schema in another key order"
    ).toEqual(OBJECT_SCHEMA);
  });

  it("explains why it cannot generate a client", () => {
    const notify: ModuleCapabilityDescriptor = {
      capability: "platform.notifications",
      documentation: "Notify.",
      input: OBJECT_SCHEMA,
      mode: "unary",
      output: OBJECT_SCHEMA,
      version: 1,
    };
    const manifest = {
      capabilities: [
        {
          alias: "notify",
          capability: "platform.notifications",
          reason: "Notify.",
          version: 1,
        },
      ],
      compatibility: { gateway: "1", runtime: "bun@1" },
      format: "foundry.module/1",
      program: { entry: "outputs/program/server.js" },
      views: {},
    };
    const withInput = (input: unknown): ModuleCapabilityCatalog => ({
      capabilities: [{ ...notify, input } as ModuleCapabilityDescriptor],
      generation: 0,
    });
    const schema = (extra: object) => ({
      $schema: PORTABLE_SCHEMA_DIALECT,
      ...extra,
    });
    const cases: readonly (readonly [
      string,
      ModuleCapabilityCatalog,
      unknown,
      string,
    ])[] = [
      [
        "unselected alias",
        { capabilities: [], generation: 0 },
        manifest,
        'alias "notify"',
      ],
      [
        "selected version missing",
        { capabilities: [{ ...notify, version: 2 }], generation: 0 },
        manifest,
        "platform.notifications@1 is not available",
      ],
      [
        "negative generation",
        { capabilities: [], generation: -1 },
        manifest,
        "generation",
      ],
      [
        "duplicate capability",
        { capabilities: [notify, notify], generation: 0 },
        manifest,
        "duplicate capability platform.notifications@1",
      ],
      [
        "invalid identity",
        { capabilities: [{ ...notify, capability: "bad" }], generation: 0 },
        manifest,
        "invalid capability identity",
      ],
      ["wrong dialect", withInput({ $schema: "wrong" }), manifest, "dialect"],
      [
        "unsupported member",
        withInput(schema({ format: "email" })),
        manifest,
        'unsupported member "format"',
      ],
      [
        "unsupported type",
        withInput(schema({ type: "date" })),
        manifest,
        "unsupported type",
      ],
      [
        "empty description",
        withInput(schema({ description: "" })),
        manifest,
        "invalid description",
      ],
      ["empty enum", withInput(schema({ enum: [] })), manifest, "invalid enum"],
      [
        "object enum",
        withInput(schema({ enum: [{}] })),
        manifest,
        "invalid enum",
      ],
      [
        "additionalProperties not boolean",
        withInput(schema({ additionalProperties: "yes" })),
        manifest,
        "invalid additionalProperties",
      ],
      [
        "properties without object type",
        withInput(schema({ properties: {} })),
        manifest,
        "invalid portable object schema",
      ],
      [
        "required not a list",
        withInput(schema({ required: "a" })),
        manifest,
        "invalid required",
      ],
      [
        "required undeclared",
        withInput(schema({ properties: {}, required: ["a"], type: "object" })),
        manifest,
        "invalid required",
      ],
      [
        "items without array type",
        withInput(schema({ items: schema({}) })),
        manifest,
        "invalid portable array schema",
      ],
      [
        "missing output schema",
        {
          capabilities: [
            {
              ...notify,
              output: undefined,
            } as unknown as ModuleCapabilityDescriptor,
          ],
          generation: 0,
        },
        manifest,
        "dialect",
      ],
    ];
    for (const [name, catalog, candidate, message] of cases) {
      let error: unknown;
      try {
        generateModuleGatewayClient({ catalog, manifest: candidate });
      } catch (caught) {
        error = caught;
      }
      expect(error, name).toBeInstanceOf(ModuleGatewayGenerationError);
      expect((error as Error).message, name).toContain(message);
    }
  });

  it("rejects a stale runtimeInstanceId when the installation is active", async () => {
    const host = await runningInstallation(
      [{ alias: "echo", capability: "platform.echo" }],
      { runtimeInstanceId: "runtime-live" }
    );
    await host.store.settleInstallation({
      expectedGeneration: host.runtime.generation,
      holder: "host",
      installationId: host.runtime.installationId,
      leaseExpiresAt: null,
      now: START + 120_000,
      runtimeInstanceId: host.runtime.runtimeInstanceId,
      to: "active",
    });
    const dispatcher = createModuleGatewayRuntimeDispatcher({
      providers: [
        unaryProvider("platform.echo", (input) => Promise.resolve(input)),
      ],
      store: host.store,
    });
    const gateway = createModuleGateway({
      runtimeDispatcher: dispatcher,
      store: host.store,
    });
    const transport = new RecordingTransport();
    transport.push(READY);
    await expect(
      gateway.connect({
        capabilities: host.capabilities,
        runtime: {
          ...host.runtime,
          runtimeInstanceId: runtimeInstanceIdSchema.parse("runtime-stale"),
        },
        transport,
      }),
      "mismatched runtimeInstanceId rejected on active installation"
    ).rejects.toMatchObject({ code: "stale-runtime" });
  });
});

async function typecheck(generated: string): Promise<string[]> {
  const root = await mkdtemp(path.join(os.tmpdir(), "module-gateway-"));
  try {
    const sdk = await buildModuleSdkPack();
    const sdkRoot = path.join(root, "node_modules/@foundry/module-sdk");
    await mkdir(sdkRoot, { recursive: true });
    await writeFile(path.join(root, "gateway.ts"), generated);
    await writeFile(
      path.join(root, "usage.ts"),
      `import { bindModuleGateway } from "./gateway";
import type { GatewayClient } from "@foundry/module-sdk";

declare const client: GatewayClient;
const gateway = bindModuleGateway(client);
void gateway.notify.call({ title: "Hello" }).then((result) => result.delivered);
void gateway.forecast.call({ city: "Oslo", unit: "c" }).then((result) => result.high);
for await (const event of gateway.activity.observe({})) void event;
void gateway.notify.call({});
void gateway.activity.call({});
`
    );
    await writeFile(
      path.join(sdkRoot, "index.d.ts"),
      packFile(sdk, "dist/index.d.ts")
    );
    await writeFile(
      path.join(sdkRoot, "package.json"),
      JSON.stringify({ name: "@foundry/module-sdk", types: "index.d.ts" })
    );
    const program = ts.createProgram({
      options: {
        module: ts.ModuleKind.Preserve,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        noEmit: true,
        strict: true,
        target: ts.ScriptTarget.ES2022,
      },
      rootNames: [path.join(root, "usage.ts")],
    });
    return ts
      .getPreEmitDiagnostics(program)
      .map((diagnostic) =>
        ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")
      );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}
