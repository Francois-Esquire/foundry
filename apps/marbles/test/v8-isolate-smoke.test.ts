import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, test } from "vitest";

const NODE_BUILTIN =
  /^(?:node:|bun:|(?:assert|async_hooks|buffer|child_process|cluster|crypto|dgram|dns|events|fs|http|http2|https|inspector|module|net|os|path|perf_hooks|process|punycode|querystring|readline|repl|stream|string_decoder|timers|tls|tty|url|util|v8|vm|worker_threads|zlib)(?:\/|$))/;

const WORKSPACE_ROOT = resolve(import.meta.dirname, "../../..");
const MARBLES_DIST_INDEX = resolve(import.meta.dirname, "../dist/index.js");
const MARBLES_DIST_LIB = resolve(import.meta.dirname, "../dist/lib.js");
const VIRTUAL_ENTRY = resolve(import.meta.dirname, "__v8-isolate-smoke__.ts");

const SMOKE_ENTRY = `
import type { HarnessTurnDriver } from "@foundry/core/agents";
import {
  isHarnessQuestionTool,
  markHarnessQuestionExecutor,
} from "@foundry/core/agents";
import { FOUNDRY_PATHS, resolvePathTemplates } from "@foundry/core/paths";
import { runAfterCommit } from "@foundry/core/storage";
import { withAbort } from "@foundry/lib/abort";
import { sha256Hex } from "@foundry/lib/digest";
import { TypedEmitter } from "@foundry/lib/emitter";
import { base64ToBytes, bytesToBase64 } from "@foundry/lib/encoding";
import { globToRegExp } from "@foundry/lib/glob";
import { generateId } from "@foundry/lib/id";
import { createInstanceRegistry } from "@foundry/lib/instance-identity";
import { canonicalizeJson } from "@foundry/lib/json";
import { KeyedQueue } from "@foundry/lib/keyed-queue";
import { isTextMime } from "@foundry/lib/mime";
import { byCodeUnit } from "@foundry/lib/ordering";
import { pageAfter } from "@foundry/lib/pagination";
import { plainJson } from "@foundry/lib/plain-json";
import {
  createPortableProcess,
  isProcessIdentity,
  ownerStateOf,
  PORTABLE_OWNER_LIVENESS,
} from "@foundry/lib/process-identity";
import {
  maxBatchRows,
  SQLITE_D1_MAX_PARAMETERS,
  sqliteBytes,
} from "@foundry/lib/sqlite";
import { Turns } from "@foundry/lib/turns";
import {
  assemble,
  direct,
  foundry,
  Prompt,
  prompt,
} from "@foundry/prompts";
import { claudeCode } from "@foundry/prompts/providers/claude-code";
import { codex } from "@foundry/prompts/providers/codex";
import { pi } from "@foundry/prompts/providers/pi";
import { billingAccount, createUsage, meteredAccount } from "@foundry/usage";
import {
  costFromUsage,
  createCatalogPricing,
  createModelsDevFeed,
  modelsDevCatalog,
} from "@foundry/usage/pricing";
import {
  defineProvider,
  spendCap,
  window as usageWindow,
} from "@foundry/usage/provider";
import { Models, formatSelection } from "@foundry/models";
import { Workspaces } from "@foundry/workspaces";
import { MemoryWorkspaceStore } from "@foundry/workspaces/store/memory";
import { Artifacts } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import {
  artifactBlobs,
  artifacts as artifactsTable,
} from "@foundry/artifacts/store/tables";
import { Authorization, withPermit } from "@foundry/authorization";
import { MemoryAuthorizationStore } from "@foundry/authorization/store/memory";
import { Tasks } from "@foundry/tasks";
import { MemoryTaskStore } from "@foundry/tasks/store/memory";
import { Modules } from "@foundry/modules";
import { MemoryModuleStore } from "@foundry/modules/store/memory";
import { SessionHarness, Sessions } from "@foundry/agents";
import {
  createDriverSession,
  createHarnessPermission,
  reduceHarnessActivities,
} from "@foundry/agents/harness";
import { McpClient } from "@foundry/agents/mcp";
import { compact } from "@foundry/agents/session";
import { createSkillRegistry, defineSkill } from "@foundry/agents/skills";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { normalizeSandboxPath } from "@foundry/sandbox";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { Workflow } from "@foundry/workflows";
import {
  claimRun,
  enqueueJob,
  recoverExpiredLeases,
  renewLease,
  settleRun,
} from "@foundry/queue";
import { makeMemoryQueueStore } from "@foundry/queue/store/memory";
import {
  DEFAULT_CLAIM_TTL_MS,
  evaluateDueSchedules,
  pauseSchedule,
  registerSchedule,
  resumeSchedule,
  unregisterSchedule,
} from "@foundry/scheduling";
import { statelessQueueDispatch } from "@foundry/scheduling/queue";
import { makeMemoryScheduleStore } from "@foundry/scheduling/store/memory";
import { Effect, Exit } from "effect";
import { defineWorkspace, step, workflow } from ${JSON.stringify(MARBLES_DIST_INDEX)};
import {
  CommandError,
  createPortableContextRuntime,
  Engine as MarblesEngine,
  installContextRuntime,
  MemoryRunOutputSink,
  PORTABLE_OWNER_LIVENESS as MARBLES_PORTABLE_OWNER_LIVENESS,
  parseArgv,
} from ${JSON.stringify(MARBLES_DIST_LIB)};

globalThis.__smokeResult = (async () => {
  for (const forbidden of [
    "process",
    "Buffer",
    "Bun",
    "require",
    "module",
    "exports",
    "__dirname",
    "__filename",
    "setImmediate",
    "clearImmediate",
  ]) {
    if (forbidden in globalThis) {
      throw new Error(\`\${forbidden} leaked into isolate\`);
    }
  }

  const id = generateId({ prefix: "iso" });
  const page = pageAfter(["a", "b", "c"], { limit: 2 }, (item) => item);
  const paths = resolvePathTemplates(FOUNDRY_PATHS, { FOUNDRY_ROOT: "/virtual" });
  let committed = false;
  await runAfterCommit([() => { committed = true; }]);

  const questionExec = () => Promise.resolve("ok");
  markHarnessQuestionExecutor(questionExec);
  const questionToolMarked = isHarnessQuestionTool({ execute: questionExec });

  const digest = await sha256Hex("isolate");
  const roundTripped = new TextDecoder().decode(
    base64ToBytes(bytesToBase64(new TextEncoder().encode("v8")))
  );
  const globMatched = globToRegExp("src/**/*.ts").test("src/a/b.ts");
  const portable = createPortableProcess({ id: () => "iso-proc", now: () => 0 });
  const portableValid = isProcessIdentity(portable);
  const livenessState = ownerStateOf(PORTABLE_OWNER_LIVENESS, portable);
  const registry = createInstanceRegistry({ id: () => "inst-1" });
  const inst = registry.open(portable);
  const instAlive = !registry.isGone(inst, portable, () => true);
  registry.close(inst);
  const turns = new Turns("reentrant");
  const turnRan = await turns.run(() => Promise.resolve("ok"));
  const keyed = new KeyedQueue();
  const keyedRan = await keyed.run("k", () => Promise.resolve("ok"));
  const abortOk = await withAbort(Promise.resolve("ok"), new AbortController().signal);
  const emitter = new TypedEmitter();
  let emitted = 0;
  emitter.on("ping", () => { emitted += 1; });
  emitter.emit("ping", undefined);
  plainJson("smoke", { ok: true });
  const libChecks = {
    abortOk,
    canonical: canonicalizeJson({ b: 1, a: 2 }),
    d1BatchRows: maxBatchRows(5, SQLITE_D1_MAX_PARAMETERS),
    digestLen: digest.length,
    emitted,
    globMatched,
    instAlive,
    keyedRan,
    livenessState,
    mime: isTextMime("text/markdown"),
    ordered: byCodeUnit((value: string) => value)("a", "b") < 0,
    portableValid,
    questionToolMarked,
    reentrancyGuarded: turns.reentrancyGuarded,
    roundTripped,
    sqliteBytesType: typeof sqliteBytes,
    turnRan,
  };

  const composedPrompt = prompt\`hello $isolate\`;
  const renderedPrompt = composedPrompt.render(claudeCode).text;
  const plainPromptText = composedPrompt.render(direct).text;
  const promptApiType = typeof Prompt;
  const customPrompts = assemble({
    dialects: { claude: claudeCode, codex, foundry, pi },
    sources: [{ skill: ["inspect"] }],
  });
  const plainLayer = { skill: ["extra"] };
  customPrompts.add(plainLayer);
  const plainLayerRemoved = customPrompts.remove(plainLayer);

  const usageClock = () => new Date("2026-10-15T12:00:00Z");
  const smokeFeed = createModelsDevFeed({ url: "" });
  const smokeCatalog = modelsDevCatalog({
    models: { "anthropic/claude-sonnet-4-5": {} },
    providers: {
      anthropic: {
        models: { "claude-sonnet-4-5": { cost: { input: 3, output: 15 } } },
      },
    },
  });
  const smokePricing = createCatalogPricing(smokeCatalog ?? {});
  const smokeCost = costFromUsage(
    smokePricing.rates({
      modelId: "claude-sonnet-4-5",
      vendor: "anthropic",
    }) ?? { input: 0, output: 0 },
    { inputTokens: 1_000_000, outputTokens: 0 }
  );
  if (smokeCost.total !== 3) {
    throw new Error(\`unexpected smoke cost: \${smokeCost.total}\`);
  }
  smokeFeed.dispose();
  const usage = createUsage({
    catalog: smokeFeed.current,
    clock: usageClock,
  });
  usage.add(meteredAccount({ name: "vercel" }));
  const meteredSnap = await usage.query("vercel");
  if (meteredSnap.billing !== "metered") {
    throw new Error(\`expected metered billing, got \${meteredSnap.billing}\`);
  }
  const smokeProvider = defineProvider({
    credential: ({ id }: { readonly id: string }) => id,
    id: "smoke-provider",
    limits: async () => ({
      limits: [
        usageWindow.weekly({
          resetsAt: new Date("2026-10-20T12:00:00Z"),
          usedPercent: 25,
        }),
        spendCap({
          cap: 100,
          resetsAt: new Date("2026-11-01T00:00:00Z"),
          startsAt: new Date("2026-10-01T00:00:00Z"),
          used: 40,
        }),
      ],
    }),
  });
  const smokeAccount = smokeProvider({ id: "acct-1", name: "smoke-account" });
  const accountName = usage.add(smokeAccount);
  const usageSnapshot = await usage.query(accountName);
  const usageShare = await usage.share(accountName, "weekly");
  const usageBudget = await usage.budget(accountName);
  usage.add(
    billingAccount({
      billing: {
        cap: 50,
        readSpend: () => ({
          resetsAt: new Date("2026-11-01T00:00:00Z"),
          spent: 12.5,
          startsAt: new Date("2026-10-01T00:00:00Z"),
        }),
      },
      name: "smoke-billed",
    })
  );
  const billedBudget = await usage.budget("smoke-billed");
  const usageChecks = {
    billedRemaining: billedBudget?.remaining,
    budgetRemaining: usageBudget?.remaining,
    noCredentialExposed: !("credential" in smokeAccount),
    share: usageShare,
    snapshotName: usageSnapshot.name,
  };

  const models = new Models();
  const formattedModel = formatSelection({ model: "gpt-5", provider: "openai" });

  const workspaces = new Workspaces({ store: new MemoryWorkspaceStore() });
  const listedWorkspaces = await workspaces.list();

  const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
  const createdArtifact = await artifacts.create({
    entries: { "hello.txt": { bytes: "world" } },
    name: "smoke",
    type: "text/plain",
  });
  const revised = await artifacts.revise({
    artifactId: createdArtifact.id,
    changes: { put: { "hello.txt": { bytes: "world-2" } } },
    contentId: createdArtifact.content!.id,
    expectedRevision: createdArtifact.content!.revision,
  });
  const frozen = await artifacts.freeze(revised.id, {
    expectedRevision: revised.revision,
    tag: "v1",
  });
  const rawBytes = new Uint8Array([1, 2, 3]);
  const mappedOrder = artifactsTable.idOrder.mapFromDriverValue(rawBytes.buffer);
  const mappedBlob = artifactBlobs.bytes.mapFromDriverValue(rawBytes.buffer);
  const artifactTablesOk =
    mappedOrder instanceof Uint8Array &&
    mappedBlob instanceof Uint8Array &&
    mappedBlob.length === 3 &&
    frozen.state === "frozen";

  const auth = new Authorization({ store: new MemoryAuthorizationStore() });
  const principal = { id: "agent-1", kind: "agent" };
  const request = {
    action: "tool.call",
    principal,
    target: "read",
  };
  const issuedGrant = await auth.grant({
    holder: { kind: "exact", principal },
    requestedBy: { id: "user-1", kind: "user" },
    scope: { action: "tool.call", target: { kind: "exact", value: "read" } },
  });
  const beforeRevoke = await auth.check(request);
  const permitRan = await withPermit(
    auth,
    request,
    "inv-smoke-1",
    async (permit) => Boolean(permit.receipt.grantId)
  );
  await auth.revoke({ grantId: issuedGrant.id, kind: "grant" }, "smoke-done");
  const afterRevoke = await auth.check(request);
  const authLifecycle = {
    afterRevoke: afterRevoke.kind,
    beforeRevoke: beforeRevoke.kind,
    permitRan,
  };

  const tasks = new Tasks({ store: new MemoryTaskStore() });
  const createdTask = await tasks.create({ title: "isolate task" });
  const dependentTask = await tasks.create({
    dependsOn: [createdTask.id],
    title: "dependent task",
  });
  const blockedAvail = await tasks.availability(dependentTask.id);
  const readyBefore = await tasks.ready();
  await tasks.delete(dependentTask.id);
  const taskChecks = {
    blockedKind: blockedAvail?.kind,
    readyCount: readyBefore.items.length,
  };

  const modules = new Modules({ store: new MemoryModuleStore() });
  const listedModules = await modules.listModules();

  const agentStore = new MemorySessionStore();
  const sessions = new Sessions({ store: agentStore });
  const session = await sessions.createSession({ title: "isolate session" });

  const makeMockModel = (replyText: string) => ({
    doGenerate: async () => ({
      content: [{ text: replyText, type: "text" as const }],
      finishReason: { raw: "stop", unified: "stop" as const },
      usage: {
        inputTokens: { cacheRead: undefined, cacheWrite: undefined, noCache: 5, total: 5 },
        outputTokens: { reasoning: undefined, text: 5, total: 5 },
      },
      warnings: [],
    }),
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ id: "t1", type: "text-start" });
          controller.enqueue({ delta: replyText, id: "t1", type: "text-delta" });
          controller.enqueue({ id: "t1", type: "text-end" });
          controller.enqueue({
            finishReason: { raw: "stop", unified: "stop" },
            type: "finish",
            usage: {
              inputTokens: { cacheRead: undefined, cacheWrite: undefined, noCache: 5, total: 5 },
              outputTokens: { reasoning: undefined, text: 5, total: 5 },
            },
          });
          controller.close();
        },
      }),
    }),
    modelId: "iso-model",
    provider: "iso",
    specificationVersion: "v4" as const,
    supportedUrls: {},
  });

  type SmokeModel = ConstructorParameters<typeof SessionHarness>[0]["model"];
  const mockModel = (replyText: string): SmokeModel =>
    makeMockModel(replyText) as unknown as SmokeModel;

  const harnessTurn1 = new SessionHarness({
    model: mockModel("hello from isolate 1"),
    sessionId: session.id,
    store: agentStore,
  });
  const reply1 = await harnessTurn1.generate("turn 1");
  await harnessTurn1.detach();

  const harnessTurn2 = new SessionHarness({
    model: mockModel("hello from isolate 2"),
    sessionId: session.id,
    store: agentStore,
  });
  const reply2 = await harnessTurn2.generate("turn 2");
  await harnessTurn2.detach();

  const compacted = await compact(
    agentStore,
    { summarize: async () => "isolate summary" },
    session.id,
    reply2.id
  );
  const activeAfterCompact = await sessions.activeMessages(session.id);

  const driverStore = new MemorySessionStore();
  const seenNativeIds: (string | undefined)[] = [];
  const makeIsoDriver = (): HarnessTurnDriver => ({
    capabilities: { detach: true, interruption: true, resume: true, steering: false },
    detach: async () => undefined,
    id: "iso-driver",
    async run(opts) {
      seenNativeIds.push(opts.nativeSessionId);
      await opts.onSessionId(opts.nativeSessionId ?? "iso-native-1");
      await opts.onActivity({
        id: "sb-watch",
        kind: "watch",
        lifetime: "sandbox",
        status: "running",
        title: "Watch",
      });
      return {
        async *[Symbol.asyncIterator]() {
          yield { id: "d1", text: "driver-ok", type: "text-delta" as const };
        },
      };
    },
  });
  const driverAuth = new Authorization({ store: new MemoryAuthorizationStore() });
  const driverSettings = {
    agentId: "iso-agent",
    authorization: driverAuth,
    model: { harness: "iso-driver", id: "iso-model" },
    profile: {
      allowedTools: [],
      disallowedTools: [],
      maxSteps: 8,
      mode: "scheduled" as const,
      unresolved: "ask" as const,
    },
    sessionId: "iso-driver-session",
    store: driverStore,
  };
  const driverSession1 = createDriverSession(driverSettings, makeIsoDriver());
  await driverSession1.generate("first driver turn");
  await driverSession1.detach?.();
  const driverSession2 = createDriverSession(driverSettings, makeIsoDriver());
  await driverSession2.generate("second driver turn");
  await driverSession2.detach?.();
  const sandboxActivityStatus = reduceHarnessActivities(
    await driverStore.listMessages("iso-driver-session")
  )[0]?.status;

  const permCheck = createHarnessPermission(driverSettings);
  const permDecision = await permCheck({
    input: { cmd: "ls" },
    sessionId: "iso-driver-session",
    signal: new AbortController().signal,
    toolCallId: "iso-tc-1",
    toolName: "Bash",
  });

  const skillRegistry = createSkillRegistry([
    defineSkill({
      manifest: "---\\nname: iso-skill\\ndescription: Isolate test skill\\n---\\nRun checks.",
    }),
  ]);
  const loadedSkill = skillRegistry.get("iso-skill");

  let mcpToolNames: string[] = [];
  let mcpStatus = "off";
  const mockMcpFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://mcp.isolate.test/")) {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET") {
        return new Response(null, { status: 405 });
      }
      const bodyText = typeof init?.body === "string" ? init.body : "";
      if (!bodyText) {
        return new Response(null, { status: 204 });
      }
      const rpc = JSON.parse(bodyText) as {
        id?: number | string;
        method?: string;
        params?: { protocolVersion?: string };
      };
      const jsonResponse = (payload: unknown) => {
        const text = JSON.stringify(payload);
        return {
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => JSON.parse(text),
          ok: true,
          status: 200,
          statusText: "OK",
          text: async () => text,
        } as unknown as Response;
      };
      if (rpc.method === "initialize") {
        return jsonResponse({
          id: rpc.id,
          jsonrpc: "2.0",
          result: {
            capabilities: { tools: {} },
            protocolVersion: rpc.params?.protocolVersion ?? "2026-07-28",
            serverInfo: { name: "iso-mcp", version: "1.0.0" },
          },
        });
      }
      if (rpc.method === "tools/list") {
        return jsonResponse({
          id: rpc.id,
          jsonrpc: "2.0",
          result: {
            tools: [
              {
                description: "Ping",
                inputSchema: { properties: {}, type: "object" },
                name: "ping",
              },
            ],
          },
        });
      }
      if (rpc.id !== undefined) {
        return jsonResponse({
          error: { code: -32601, message: "Method not found" },
          id: rpc.id,
          jsonrpc: "2.0",
        });
      }
      return new Response(null, { status: 202 });
    }
    throw new Error(\`Unexpected MCP fetch URL: \${url}\`);
  }) as typeof fetch;
  const mcp = new McpClient(
    {
      enabled: true,
      id: "iso",
      transport: {
        kind: "remote",
        protocol: "http",
        url: "https://mcp.isolate.test/mcp",
      },
    },
    {
      connectTimeoutMs: 5000,
      fetch: mockMcpFetch,
      requestTimeoutMs: 5000,
      resolveHeaders: async () => ({ Authorization: "Bearer iso-token" }),
    }
  );
  await mcp.connect();
  mcpStatus = mcp.status;
  mcpToolNames = Object.keys(mcp.tools());
  await mcp.close();

  const agentsChecks = {
    activeRolesAfterCompact: activeAfterCompact.map((m) => m.role),
    compactedCount: compacted?.summarizedIds.length ?? 0,
    driverResumedNativeIds: seenNativeIds,
    mcpStatus,
    mcpToolNames,
    permBehavior: permDecision.behavior,
    reply1Status: reply1.status,
    reply2Status: reply2.status,
    sandboxActivityStatus,
    skillLoadedName: loadedSkill?.name,
  };

  const sandboxStore = new MemoryContainerStore();
  const sandboxPath = normalizeSandboxPath("src/index.ts");
  const sandboxRows = await sandboxStore.list();

  const wf = Workflow.create({
    execute: async (input) => input * 2,
    input: 21,
    name: "smoke-wf",
  });
  const wfOutput = await wf.run();
  await wf.dispose();

  const queueResult = await Effect.runPromise(
    Effect.gen(function* () {
      const queueStore = yield* makeMemoryQueueStore;
      const scheduleStore = yield* makeMemoryScheduleStore;
      yield* registerSchedule(
        scheduleStore,
        {
          cadence: { everyMs: 1000, kind: "interval" },
          id: "smoke-sched",
          target: { handler: { name: "smoke" }, input: { ok: true } },
        },
        { now: 0 }
      );
      yield* pauseSchedule(scheduleStore, "smoke-sched", { now: 10 });
      yield* resumeSchedule(scheduleStore, "smoke-sched", { now: 20 });

      const evalResult = yield* evaluateDueSchedules({
        dispatch: statelessQueueDispatch(queueStore),
        now: 1000,
        store: scheduleStore,
      });
      yield* unregisterSchedule(scheduleStore, "smoke-sched", { now: 1100 });

      yield* enqueueJob(queueStore, {
        handler: { name: "direct" },
        input: "hi",
      });
      const claimed = yield* claimRun(queueStore, {
        handlerNames: ["direct"],
        leaseTtlMs: 100,
      });
      if (claimed === undefined) throw new Error("expected claimed direct run");
      const renewed = yield* renewLease(queueStore, claimed.run.id, claimed.lease, {
        leaseTtlMs: 200,
      });
      const expired = yield* recoverExpiredLeases(queueStore, {
        now: (renewed?.expiresAt ?? 0) + 50,
      });
      const reclaimed = yield* claimRun(queueStore, {
        handlerNames: ["direct"],
        leaseTtlMs: 5000,
      });
      if (reclaimed !== undefined) {
        yield* settleRun(
          queueStore,
          reclaimed.run.id,
          reclaimed.lease,
          Exit.succeed({ kind: "complete", output: "done" })
        );
      }

      return {
        decidedCount: evalResult.decided.length,
        defaultClaimTtlMs: DEFAULT_CLAIM_TTL_MS,
        expiredCount: expired.length,
        soonest: evalResult.soonest,
      };
    })
  );

  const marblesStep = step("greet").do(async () => "hi v8");
  const marblesWf = workflow("pipeline").do(() => marblesStep());
  const marblesWorkspace = defineWorkspace({
    definitions: [marblesStep, marblesWf],
  });

  installContextRuntime(createPortableContextRuntime());
  const parsedArgv = parseArgv("echo 'hello world'");
  const commandError = new CommandError(["echo"], { exitCode: 1, stderr: "boom", stdout: "" });

  const marblesOutput = new MemoryRunOutputSink();
  const marblesEngine = new MarblesEngine({
    artifacts: new Artifacts({ store: new MemoryArtifactStore() }),
    containers: () => Promise.reject(new Error("no sandbox in isolate")),
    liveness: MARBLES_PORTABLE_OWNER_LIVENESS,
    models: new Models(),
    outputSink: marblesOutput,
    print: () => undefined,
    root: "/virtual/marbles",
    sessions: new MemorySessionStore(),
    workspaceId: "isolate-ws",
  });
  marblesEngine.define(marblesStep);
  marblesEngine.define(marblesWf);
  await marblesEngine.start();
  const marblesRunOutput = await marblesEngine.run("pipeline", undefined);
  await marblesEngine.dispose();

  return {
    agentsChecks,
    artifactId: createdArtifact.id,
    artifactTablesOk,
    authLifecycle,
    commandErrorOk: commandError instanceof CommandError && commandError.result.exitCode === 1,
    committed,
    formattedModel,
    idPrefix: id.startsWith("iso_"),
    libChecks,
    marblesItems: marblesWorkspace.input.definitions?.length ?? 0,
    marblesRunOutput,
    modelsReady: Array.isArray(models.providers),
    modulesCount: listedModules.items.length,
    pageItems: page.items,
    parsedArgvCount: parsedArgv.length,
    pathsMarbles: paths.marbles,
    plainLayerRemoved,
    plainPromptText,
    promptApiType,
    queueResult,
    renderedPrompt,
    sandboxPath,
    sandboxRows: sandboxRows.length,
    sessionId: session.id,
    taskChecks,
    taskId: createdTask.id,
    usageChecks,
    usageReady: usageSnapshot.name === "smoke-account",
    wfOutput,
    workspacesCount: listedWorkspaces.items.length,
  };
})();
`;

const VM_STRUCTURED_CLONE = `
globalThis.structuredClone = (value) => {
  const clone = (input, seen) => {
    if (input === null || typeof input !== "object") return input;
    if (seen.has(input)) return seen.get(input);
    if (input instanceof Date) return new Date(input.getTime());
    if (input instanceof RegExp) return new RegExp(input.source, input.flags);
    if (ArrayBuffer.isView(input)) {
      if (input instanceof Uint8Array) return new Uint8Array(input);
      return new input.constructor(input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength));
    }
    if (Array.isArray(input)) {
      const out = [];
      seen.set(input, out);
      for (const item of input) out.push(clone(item, seen));
      return out;
    }
    if (input instanceof Map) {
      const out = new Map();
      seen.set(input, out);
      for (const [k, v] of input) out.set(clone(k, seen), clone(v, seen));
      return out;
    }
    if (input instanceof Set) {
      const out = new Set();
      seen.set(input, out);
      for (const v of input) out.add(clone(v, seen));
      return out;
    }
    const out = Object.getPrototypeOf(input) === null ? Object.create(null) : {};
    seen.set(input, out);
    for (const key of Object.keys(input)) out[key] = clone(input[key], seen);
    return out;
  };
  return clone(value, new Map());
};
`;

const NODE_VM_RUNNER = `
const fs = require("node:fs");
const vm = require("node:vm");
const code = fs.readFileSync(0, "utf8");
const context = vm.createContext({
  AbortController,
  AbortSignal,
  atob,
  Blob,
  btoa,
  CompressionStream,
  Crypto,
  CustomEvent,
  clearInterval,
  clearTimeout,
  console,
  crypto,
  DecompressionStream,
  DOMException,
  Event,
  EventTarget,
  File,
  FormData,
  fetch,
  Headers,
  Intl,
  performance,
  queueMicrotask,
  ReadableStream,
  Request,
  Response,
  setInterval,
  setTimeout,
  TextDecoder,
  TextEncoder,
  TransformStream,
  URL,
  URLSearchParams,
  WritableStream,
});
context.globalThis = context;
context.self = context;
vm.runInContext(${JSON.stringify(VM_STRUCTURED_CLONE)}, context);
vm.runInContext(code, context, { filename: "v8-isolate-smoke.js" });
Promise.resolve(context.__smokeResult).then(
  (result) => {
    process.stdout.write(JSON.stringify(result));
  },
  (error) => {
    console.error(error);
    process.exit(1);
  }
);
`;

function runInNodeV8Isolate(code: string): Record<string, unknown> {
  const stdout = execFileSync("node", ["-e", NODE_VM_RUNNER], {
    encoding: "utf8",
    input: code,
    maxBuffer: 32 * 1024 * 1024,
    timeout: 30_000,
  });
  return JSON.parse(stdout) as Record<string, unknown>;
}

describe("Non-Node V8 isolate smoke test", () => {
  test("NODE_BUILTIN matches node:, bun:, and bare Node built-in specifiers", () => {
    expect(NODE_BUILTIN.test("node:fs")).toBe(true);
    expect(NODE_BUILTIN.test("node:path/posix")).toBe(true);
    expect(NODE_BUILTIN.test("bun:sqlite")).toBe(true);
    expect(NODE_BUILTIN.test("fs")).toBe(true);
    expect(NODE_BUILTIN.test("fs/promises")).toBe(true);
    expect(NODE_BUILTIN.test("@foundry/lib/id")).toBe(false);
  });
  test("all portable package entries and Marbles authoring bundle cleanly with zero Node built-ins and execute in a Web-standard VM context", async () => {
    const forbiddenImports: string[] = [];

    const built = await globalThis.Bun.build({
      entrypoints: [VIRTUAL_ENTRY],
      files: {
        [VIRTUAL_ENTRY]: SMOKE_ENTRY,
      },
      format: "iife",
      minify: false,
      plugins: [
        {
          name: "forbid-node-builtins",
          setup(build) {
            build.onResolve({ filter: NODE_BUILTIN }, (args) => {
              forbiddenImports.push(`${args.importer} -> ${args.path}`);
              return {
                external: true,
                path: args.path,
              };
            });
          },
        },
      ],
      root: WORKSPACE_ROOT,
      target: "browser",
    });

    expect(forbiddenImports).toEqual([]);
    expect(built.success).toBe(true);
    const [output] = built.outputs;
    if (output === undefined) {
      throw new Error("Expected bundled output");
    }
    const code = await output.text();
    const result = runInNodeV8Isolate(code);

    expect(result).toMatchObject({
      agentsChecks: {
        activeRolesAfterCompact: ["summary", "assistant"],
        compactedCount: 3,
        driverResumedNativeIds: [null, "iso-native-1"],
        mcpStatus: "connected",
        mcpToolNames: ["iso__ping"],
        permBehavior: "deny",
        reply1Status: "complete",
        reply2Status: "complete",
        sandboxActivityStatus: "running",
        skillLoadedName: "iso-skill",
      },
      artifactTablesOk: true,
      authLifecycle: {
        afterRevoke: "ask",
        beforeRevoke: "allow",
        permitRan: true,
      },
      commandErrorOk: true,
      committed: true,
      formattedModel: "openai/gpt-5",
      idPrefix: true,
      libChecks: {
        abortOk: "ok",
        canonical: '{"a":2,"b":1}',
        d1BatchRows: 20,
        digestLen: 64,
        emitted: 1,
        globMatched: true,
        instAlive: true,
        keyedRan: "ok",
        livenessState: "unknown",
        mime: true,
        ordered: true,
        portableValid: true,
        questionToolMarked: true,
        reentrancyGuarded: false,
        roundTripped: "v8",
        sqliteBytesType: "function",
        turnRan: "ok",
      },
      marblesItems: 2,
      marblesRunOutput: "hi v8",
      modelsReady: true,
      modulesCount: 0,
      pageItems: ["a", "b"],
      parsedArgvCount: 2,
      pathsMarbles: "/virtual/marbles",
      plainLayerRemoved: true,
      plainPromptText: 'hello skill "isolate"',
      promptApiType: "function",
      queueResult: {
        decidedCount: 1,
        defaultClaimTtlMs: 60_000,
        expiredCount: 1,
        soonest: 2000,
      },
      renderedPrompt: "hello /isolate",
      sandboxPath: "/workspace/src/index.ts",
      sandboxRows: 0,
      taskChecks: {
        blockedKind: "blocked",
        readyCount: 1,
      },
      usageChecks: {
        billedRemaining: 37.5,
        budgetRemaining: 60,
        noCredentialExposed: true,
        share: 0.75,
        snapshotName: "smoke-account",
      },
      usageReady: true,
      wfOutput: 42,
      workspacesCount: 0,
    });
    expect(typeof result.artifactId).toBe("string");
    expect(typeof result.sessionId).toBe("string");
    expect(typeof result.taskId).toBe("string");
  }, 30_000);
});
