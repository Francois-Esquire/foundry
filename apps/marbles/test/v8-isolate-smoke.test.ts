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
import {
  runAfterCommit,
  StorageConflictError,
  type Storage,
} from "@foundry/core/storage";
import {
  casStorageChecks,
  coreStorageChecks,
} from "@foundry/core/testing";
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
  check,
  direct,
  foundry,
  Parser,
  Prompt,
  PromptError,
  prompt,
  ref,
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
  listPrices,
  spendCap,
  window as usageWindow,
} from "@foundry/usage/provider";
import {
  configureModelObservability,
  formatSelection,
  Models,
} from "@foundry/models";
import { createCodexDriver } from "@foundry/models/drivers/codex";
import { createPiDriver } from "@foundry/models/drivers/pi";
import {
  gatewayModels,
  gatewayProvider,
} from "@foundry/models/providers/gateway";
import { vercelModels, vercelProvider } from "@foundry/models/providers/vercel";
import {
  directory,
  Workspaces,
  type WorkspaceFileSystem,
} from "@foundry/workspaces";
import { MemoryWorkspaceStore } from "@foundry/workspaces/store/memory";
import { Artifacts, runArtifactTransaction } from "@foundry/artifacts";
import { fileResponse } from "@foundry/artifacts/delivery";
import { resolveReference } from "@foundry/artifacts/references";
import { createRegistry } from "@foundry/artifacts/registry";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import {
  artifactBlobs,
  artifacts as artifactsTable,
} from "@foundry/artifacts/store/tables";
import { Authorization, withPermit } from "@foundry/authorization";
import { MemoryAuthorizationStore } from "@foundry/authorization/store/memory";
import { deriveAvailability, Tasks } from "@foundry/tasks";
import { MemoryTaskStore } from "@foundry/tasks/store/memory";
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
import { Step, Workflow, workflowHandler } from "@foundry/workflows";
import {
  claimRun,
  deleteJob,
  enqueueJob,
  nextWakeAt,
  Queue,
  recoverExpiredLeases,
  renewLease,
  resolveSuspension,
  settleRun,
  yieldRun,
} from "@foundry/queue";
import { createQueueClient } from "@foundry/queue/client";
import { QueueStore } from "@foundry/queue/store";
import { makeMemoryQueueStore } from "@foundry/queue/store/memory";
import {
  DEFAULT_CLAIM_TTL_MS,
  evaluateDueSchedules,
  pauseSchedule,
  recordSettlement,
  registerSchedule,
  resumeSchedule,
  unregisterSchedule,
} from "@foundry/scheduling";
import { statelessQueueDispatch } from "@foundry/scheduling/queue";
import { makeMemoryScheduleStore } from "@foundry/scheduling/store/memory";
import { Effect, Exit, Layer } from "effect";
import { step, workflow } from ${JSON.stringify(MARBLES_DIST_INDEX)};
import {
  CommandError,
  createPortableContextRuntime,
  defineWorkspace,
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
    strict: true,
  });
  const plainLayer = { skill: ["extra"] };
  customPrompts.add(plainLayer);
  const plainLayerRemoved = customPrompts.remove(plainLayer);
  const authoredPrompt = prompt\`Run \${ref.skill("inspect")} on \${"src"}\`;
  const roundTrippedPrompt = new Prompt(
    JSON.parse(JSON.stringify(authoredPrompt.segments))
  );
  const portableClaude = customPrompts.render(roundTrippedPrompt, claudeCode).text;
  const portableCodex = customPrompts.render(roundTrippedPrompt, codex).text;
  let strictThrew = false;
  try {
    customPrompts.claude\`/missing\`;
  } catch (error) {
    strictThrew = error instanceof PromptError;
  }
  const checkedDiagnostics = check(claudeCode, ["/missing"], {
    sources: { skill: ["inspect"] },
  });
  const templateTokens = new Parser(claudeCode).tokenizeTemplate([
    "Check ",
    " with /inspect",
  ]);
  const promptChecks = {
    checkedCount: checkedDiagnostics.length,
    hasHole: templateTokens.some((token) => token.kind === "hole"),
    plainLayerRemoved,
    portableClaude,
    portableCodex,
    strictThrew,
  };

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
    concurrency: 2,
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
  const usageSnapshot = await usage.query(accountName, { history: false });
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
  const priceFn = listPrices("openai", {
    "openai/gpt-5": {
      cost: { input: 2, output: 8 },
    },
  });
  const sampleCharge = priceFn("gpt-5", {
    inputTokens: 1_000_000,
    outputTokens: 500_000,
  });
  const usageRemoved = usage.remove(accountName) && usage.remove("smoke-billed");
  const usageChecks = {
    billedRemaining: billedBudget?.remaining,
    budgetRemaining: usageBudget?.remaining,
    noCredentialExposed: !("credential" in smokeAccount),
    pricedUsd: sampleCharge?.amount.amount,
    removed: usageRemoved,
    share: usageShare,
    snapshotName: usageSnapshot.name,
  };

  const gwDiscovered = await gatewayModels(
    {
      baseURL: "https://gw.test/v1",
      fetch: async (_url, init) => {
        const auth = (init?.headers as Record<string, string> | undefined)?.["x-vpc-token"];
        return new Response(
          JSON.stringify({ data: auth === "ok" ? [{ id: "openai/gpt-5-mini" }] : [] }),
          { headers: { "content-type": "application/json" }, status: 200 }
        );
      },
      headers: async () => ({ "x-vpc-token": "ok" }),
      timeoutMs: 5000,
    }
  );
  const gwProvider = gatewayProvider({
    config: {
      baseURL: "https://gw.test/v1",
      fetch: async () => new Response("{}", { status: 200 }),
      headers: async () => ({ "x-vpc-token": "ok" }),
    },
    models: gwDiscovered,
  });
  const vcDiscovered = await vercelModels(
    {
      baseURL: "https://vc.test/v1",
      fetch: async () =>
        new Response(
          JSON.stringify({ data: [{ id: "openai/gpt-5-mini", type: "language" }] }),
          { headers: { "content-type": "application/json" }, status: 200 }
        ),
      headers: async () => ({ "x-oidc": "tok" }),
      timeoutMs: 5000,
    }
  );
  const vcProvider = vercelProvider({
    config: {
      apiKey: "vc-key",
      baseURL: "https://vc.test/v1",
      fetch: async () => new Response("{}", { status: 200 }),
      headers: async () => ({ "x-oidc": "tok" }),
    },
    models: vcDiscovered,
  });
  let observedEvents = 0;
  configureModelObservability({
    enabled: true,
    logger: {
      drain: () => {
        observedEvents += 1;
      },
      silent: true,
    },
  });
  const models = new Models({ providers: [gwProvider, vcProvider] });
  const modelObs = models.beginTurnObservation({
    model: "openai/gpt-5-mini",
    provider: "gateway",
  });
  modelObs?.emit();
  const codexDriver = createCodexDriver({
    agentId: "iso-agent",
    binPath: "/opt/codex",
    cwd: "/workspace",
    modelId: "gpt-5-mini",
    spawn: async () => {
      throw new Error("not spawned in smoke");
    },
  });
  const piDriver = createPiDriver({
    agentId: "iso-agent",
    binPath: "/opt/pi",
    cwd: "/workspace",
    modelId: "openai/gpt-5-mini",
    spawn: async () => {
      throw new Error("not spawned in smoke");
    },
    writeExtension: async () => "/tmp/ext.mjs",
  });
  const formattedModel = formatSelection({ model: "gpt-5", provider: "openai" });
  const modelsChecks = {
    codexDriverId: codexDriver.id,
    gatewayAvailable: gwProvider.available,
    gatewayDiscovered: gwDiscovered.length,
    observed: modelObs !== null && observedEvents === 1,
    piDriverId: piDriver.id,
    vercelAvailable: vcProvider.available,
    vercelDiscovered: vcDiscovered.length,
  };

  const createVirtualMemoryFs = (
    initial: Record<string, string | Uint8Array>,
    extraDirs: string[] = []
  ) => {
    const files = new Map<string, Uint8Array>();
    const dirs = new Set<string>(["/"]);
    const ensureParents = (target: string) => {
      const parts = target.split("/").filter(Boolean);
      let current = "";
      for (let i = 0; i < parts.length - 1; i += 1) {
        current += \`/\${parts[i]}\`;
        dirs.add(current);
      }
    };
    for (const dir of extraDirs) {
      ensureParents(dir);
      dirs.add(dir);
    }
    for (const [path, value] of Object.entries(initial)) {
      ensureParents(path);
      files.set(
        path,
        typeof value === "string"
          ? new TextEncoder().encode(value)
          : new Uint8Array(value)
      );
    }
    let failDirRead = false;
    let failReplace = false;
    const fs: WorkspaceFileSystem & Storage = {
      capabilities: { confined: true },
      async createFile(path, bytes) {
        if (files.has(path) || dirs.has(path)) {
          throw Object.assign(new Error("exists"), { code: "EEXIST" });
        }
        files.set(path, new Uint8Array(bytes));
      },
      async lstat(path) {
        if (files.has(path)) return { type: "file" };
        if (dirs.has(path)) return { type: "directory" };
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      },
      async readDirectory(path) {
        if (failDirRead) {
          failDirRead = false;
          throw new Error("directory read failed");
        }
        if (!dirs.has(path)) {
          throw Object.assign(new Error("not a dir"), { code: "ENOTDIR" });
        }
        const prefix = path === "/" ? "/" : \`\${path}/\`;
        const seen = new Map<string, "file" | "directory">();
        for (const dir of dirs) {
          if (dir !== path && dir.startsWith(prefix)) {
            const rest = dir.slice(prefix.length);
            if (rest && !rest.includes("/")) seen.set(rest, "directory");
          }
        }
        for (const file of files.keys()) {
          if (file.startsWith(prefix)) {
            const rest = file.slice(prefix.length);
            if (rest && !rest.includes("/")) seen.set(rest, "file");
          }
        }
        return [...seen.entries()].map(([name, type]) => ({ name, type }));
      },
      async readFile(path) {
        const bytes = files.get(path);
        if (bytes === undefined) {
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        }
        return new Uint8Array(bytes);
      },
      async replaceFile(path, bytes, expectedDigest) {
        if (failReplace) {
          failReplace = false;
          throw new Error("replacement failed");
        }
        const current = files.get(path);
        if (current === undefined) {
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        }
        if (expectedDigest !== undefined) {
          const currentDigest = await sha256Hex(current);
          if (currentDigest !== expectedDigest) {
            throw new StorageConflictError({ currentDigest });
          }
        }
        files.set(path, new Uint8Array(bytes));
      },
      separator: "/",
      async writeFile(path, content) {
        ensureParents(path);
        files.set(
          path,
          typeof content === "string"
            ? new TextEncoder().encode(content)
            : new Uint8Array(content)
        );
      },
    };
    return {
      failNextDirectoryRead: () => {
        failDirRead = true;
      },
      failNextReplacement: () => {
        failReplace = true;
      },
      fs,
    };
  };

  for (const check of [...coreStorageChecks, ...casStorageChecks]) {
    const storageFixture = createVirtualMemoryFs(
      {
        "/storage/kept.txt": "original",
        "/storage/nested/value.txt": "nested",
      },
      ["/storage", "/storage/empty", "/storage/nested"]
    );
    await check.run({
      failNextDirectoryRead: storageFixture.failNextDirectoryRead,
      failNextReplacement: storageFixture.failNextReplacement,
      root: "/storage",
      storage: storageFixture.fs,
    });
  }
  const coreStorageChecksPassed =
    coreStorageChecks.length + casStorageChecks.length;

  const sharedWorkspaceStore = new MemoryWorkspaceStore();
  const wsFs = createVirtualMemoryFs(
    {
      "/virtual/ws/README.md": "hello isolate",
      "/virtual/ws/src/app.ts": "export const x = 1;\\n",
    },
    ["/virtual/ws", "/virtual/ws/src"]
  ).fs;
  let wsTick = 1_700_000_000_000;
  let wsSeq = 0;
  const wsClock = () => {
    wsTick += 1000;
    return wsTick;
  };
  const wsId = () => \`ws-iso-\${++wsSeq}\`;
  const workspacesA = new Workspaces({
    clock: wsClock,
    id: wsId,
    store: sharedWorkspaceStore,
  }).extend(directory({ filesystem: wsFs }));
  const workspacesB = new Workspaces({
    clock: wsClock,
    id: wsId,
    store: sharedWorkspaceStore,
  }).extend(directory({ filesystem: wsFs }));

  const loadedWs = await workspacesA.load(
    { path: "/virtual/ws" },
    { observe: false }
  );
  const wsFiles = await loadedWs.files();
  const readmeFile = wsFiles.find((entry) => entry.path === "README.md");
  if (!readmeFile) throw new Error("expected README.md");
  const readReadme = await loadedWs.read(readmeFile.id);
  if (readReadme.kind !== "text") throw new Error("expected text read");
  const savedReadme = await loadedWs.save({
    expectedDigest: readReadme.digest,
    fileId: readmeFile.id,
    text: "updated isolate",
  });
  const createdFile = await loadedWs.createFile({
    path: "src/extra.ts",
    text: "export const y = 2;\\n",
  });
  const refreshedWs = await loadedWs.refresh();
  const wsPage = await loadedWs.entriesPage({ limit: 2, type: "file" });

  const listedRegs = await workspacesB.listRegistrations();
  const reopenedWs = await workspacesB.open(loadedWs.id, { observe: false });
  const crossIsolateRead = await reopenedWs.read(readmeFile.id);
  await workspacesA.closeAll();
  await reopenedWs.remove();
  await workspacesB.closeAll();
  const regsAfterRemove = await workspacesB.listRegistrations();
  const workspacesChecks = {
    createdKind: createdFile.kind,
    crossIsolateText:
      crossIsolateRead.kind === "text" ? crossIsolateRead.text : null,
    pageCount: wsPage.items.length,
    pageHasNext: wsPage.nextCursor !== undefined,
    refreshedSource: refreshedWs.source.kind,
    regsAfterRemove: regsAfterRemove.items.length,
    regsBeforeRemove: listedRegs.items.length,
    savedKind: savedReadme.kind,
  };

  const artifactStore = new MemoryArtifactStore();
  const artifacts = new Artifacts({ store: artifactStore });
  const createdArtifact = await artifacts.create({
    entries: { "hello.txt": { bytes: "world" } },
    name: "smoke",
    type: "text/plain",
  });
  const extDigest = await sha256Hex("external");
  const extTx = await runArtifactTransaction(artifactStore, (ops) =>
    ops.create({
      entries: {
        "ext.txt": {
          bytes: 8,
          digest: extDigest,
          path: "ext/blob-1",
        },
      },
      name: "ext-smoke",
      type: "text/plain",
    })
  );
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
  const delivered = await fileResponse(artifacts, frozen, "hello.txt");
  const deliveredText = await delivered.text();
  const resolvedRef = await resolveReference(artifacts, {
    artifactId: createdArtifact.id,
    tag: "v1",
  });
  const artifactRegistry = createRegistry({
    fallback: "default",
    handlers: {
      text: "text-handler",
    },
  });
  const swept = await artifacts.sweep({
    olderThan: Date.now() + 60_000,
  });
  const artifactChecks = {
    deliveredStatus: delivered.status,
    deliveredText,
    extCreated: Boolean(extTx.value.id),
    frozenState: frozen.state,
    registryHasText:
      artifactRegistry.resolve({ artifact: createdArtifact }).handler ===
      "text-handler",
    resolvedMatches: resolvedRef?.content?.id === frozen.id,
    sweptContents: swept.contents,
  };
  const rawBytes = new Uint8Array([1, 2, 3]);
  const mappedOrder = artifactsTable.idOrder.mapFromDriverValue(rawBytes.buffer);
  const mappedBlob = artifactBlobs.bytes.mapFromDriverValue(rawBytes.buffer);
  const artifactTablesOk =
    mappedOrder instanceof Uint8Array &&
    mappedBlob instanceof Uint8Array &&
    mappedBlob.length === 3;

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

  const taskStore = new MemoryTaskStore();
  const tasks = new Tasks({ store: taskStore });
  const createdTask = await tasks.create({ title: "isolate task" });
  const dependentTask = await tasks.create({
    dependsOn: [createdTask.id],
    title: "dependent task",
  });
  const updatedTask = await tasks.update(createdTask.id, {
    tags: ["v8"],
  });
  const blockedAvail = await tasks.availability(dependentTask.id);
  const readyBefore = await tasks.ready();
  const withRelations = await tasks.getWithRelations(dependentTask.id);
  const derivedMap = deriveAvailability({
    dependencies: await taskStore.listDependencies(),
    tasks: await taskStore.list(),
  });
  await tasks.delete(dependentTask.id);
  const taskChecks = {
    blockedKind: blockedAvail?.kind,
    changedCount: updatedTask.tags.length,
    dependsOnCount: withRelations?.dependsOn.length ?? 0,
    derivedCount: derivedMap.size,
    readyCount: readyBefore.items.length,
  };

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

  const wfChecks = await Effect.runPromise(
    Effect.gen(function* () {
      let stepACalls = 0;
      const wfQueueStore = yield* makeMemoryQueueStore;
      const wfLayer = Queue.layer({ syncIntervalMs: 0 }).pipe(
        Layer.provide(Layer.succeed(QueueStore, wfQueueStore))
      );
      const replayOutput = yield* Effect.scoped(
        Effect.gen(function* () {
          const queue = yield* Queue;
          yield* queue.register(
            "iso-replay",
            workflowHandler(() =>
              Step.create<null, { readonly a: number; readonly b: number }>({
                execute: async (_input, ctx) => {
                  await ctx.next();
                  return {
                    a: ctx.resultOf<number>("stepA") ?? 0,
                    b: ctx.resultOf<number>("stepB") ?? 0,
                  };
                },
                input: null,
                name: "iso-replay",
              })
                .step<null, number>({
                  execute: async () => {
                    stepACalls += 1;
                    return 10;
                  },
                  input: null,
                  name: "stepA",
                })
                .step<null, number>({
                  execute: async (_input, ctx) => {
                    const delta = await ctx.suspend<number>({
                      kind: "approval",
                      name: "approve",
                      reason: "need approval",
                      request: { step: "stepB" },
                    });
                    return (ctx.resultOf<number>("stepA") ?? 0) + delta;
                  },
                  input: null,
                  name: "stepB",
                })
            )
          );
          const job = yield* queue.submit({ handler: { name: "iso-replay" } });
          let pending = yield* queue.listSuspensions({ state: "pending" });
          for (let attempt = 0; attempt < 50 && pending.length === 0; attempt += 1) {
            yield* Effect.sleep(5);
            pending = yield* queue.listSuspensions({ state: "pending" });
          }
          const suspension = pending[0];
          if (suspension === undefined) {
            throw new Error("expected pending suspension in isolate replay test");
          }
          yield* queue.resolveSuspension(suspension.id, 32, {
            expectedRevision: suspension.revision,
          });
          const settled = yield* queue.awaitJob(job.id);
          return settled.state.kind === "complete" ? settled.state.output : null;
        }).pipe(Effect.provide(wfLayer))
      );

      let stepSignalAborted = false;
      const abortController = new AbortController();
      const abortHandler = workflowHandler(() =>
        Step.create<null, string>({
          execute: (_input, ctx) =>
            new Promise<string>((_resolve, reject) => {
              ctx.signal.addEventListener(
                "abort",
                () => {
                  stepSignalAborted = ctx.signal.aborted;
                  reject(new Error("step-aborted"));
                },
                { once: true }
              );
              setTimeout(() => abortController.abort("isolate-abort"), 0);
            }),
          input: null,
          name: "iso-abort",
        })
      );
      const abortExit = yield* Effect.exit(
        abortHandler({
          checkpoint: undefined,
          job: {
            createdAt: 0,
            handler: { name: "iso-abort" },
            id: "jb-iso-abort",
            input: null,
            links: {},
            policy: {},
            pool: "default",
            state: { attempt: 1, kind: "active", runId: "rn-iso-abort" },
          },
          resolutions: new Map(),
          run: {
            attempt: 1,
            id: "rn-iso-abort",
            jobId: "jb-iso-abort",
            pool: "default",
            revision: 1,
            startedAt: 0,
            state: {
              kind: "running",
              lease: {
                claimedAt: 0,
                owner: { host: "iso", instanceId: "iso-1", pid: 1, started: null },
              },
            },
          },
          saveCheckpoint: () => Effect.void,
          signal: abortController.signal,
        })
      );

      return {
        abortFailed: Exit.isFailure(abortExit),
        replayOutput,
        stepACalls,
        stepSignalAborted,
      };
    })
  );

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
      yield* registerSchedule(
        scheduleStore,
        {
          cadence: {
            expression: "0 9 * * *",
            kind: "cron",
            timezone: "America/New_York",
          },
          id: "smoke-cron",
          target: { handler: { name: "cron-smoke" }, input: null },
        },
        { now: 0 }
      );
      yield* registerSchedule(
        scheduleStore,
        {
          cadence: {
            hour: 10,
            kind: "calendar",
            minute: 30,
            timezone: "UTC",
            weekdays: ["mon", "wed"],
          },
          id: "smoke-cal",
          target: { handler: { name: "cal-smoke" }, input: null },
        },
        { now: 0 }
      );
      yield* pauseSchedule(scheduleStore, "smoke-cal", { now: 10 });
      yield* resumeSchedule(scheduleStore, "smoke-cal", { now: 20 });
      yield* unregisterSchedule(scheduleStore, "smoke-cal", { now: 30 });

      const evalResult = yield* evaluateDueSchedules({
        dispatch: statelessQueueDispatch(queueStore),
        now: 1000,
        store: scheduleStore,
      });
      const [firstOcc] = evalResult.decided;
      const settledOcc =
        firstOcc === undefined
          ? undefined
          : yield* recordSettlement(scheduleStore, firstOcc.id, "complete", {
              settledAt: 1500,
            });

      const directJob = yield* enqueueJob(queueStore, {
        handler: { name: "direct" },
        input: "hi",
      });
      const claimed = yield* claimRun(queueStore, {
        handlerNames: ["direct"],
        leaseTtlMs: 5000,
      });
      if (claimed === undefined) throw new Error("expected claimed direct run");
      yield* renewLease(queueStore, claimed.run.id, claimed.lease, {
        leaseTtlMs: 5000,
      });
      yield* yieldRun(queueStore, claimed.run.id, claimed.lease, {
        checkpoint: { yielded: true },
      });
      const afterYield = yield* claimRun(queueStore, {
        handlerNames: ["direct"],
        leaseTtlMs: 5000,
      });
      if (afterYield === undefined) throw new Error("expected claim after yield");
      yield* settleRun(
        queueStore,
        afterYield.run.id,
        afterYield.lease,
        Exit.succeed({
          kind: "suspended",
          suspension: {
            key: "confirm",
            kind: "approval",
            reason: "smoke",
            request: null,
          },
        })
      );
      const [susp] = yield* queueStore.listSuspensions({
        runId: afterYield.run.id,
        state: "pending",
      });
      if (susp === undefined) throw new Error("expected suspension");
      yield* resolveSuspension(queueStore, susp.id, { ok: true });
      const resumed = yield* claimRun(queueStore, {
        handlerNames: ["direct"],
        leaseTtlMs: 100,
      });
      if (resumed === undefined) throw new Error("expected resumed claim");
      const resolutionOk =
        (resumed.resolutions.get("confirm") as { ok?: boolean } | undefined)
          ?.ok === true;
      const wake = yield* nextWakeAt(queueStore);
      const expired = yield* recoverExpiredLeases(queueStore, {
        now: (resumed.lease.expiresAt ?? 0) + 50,
      });
      yield* deleteJob(queueStore, directJob.id);

      return {
        clientType: typeof createQueueClient,
        decidedCount: evalResult.decided.length,
        defaultClaimTtlMs: DEFAULT_CLAIM_TTL_MS,
        expiredCount: expired.length,
        hasWake: wake !== undefined,
        resolutionOk,
        settledOccKind: settledOcc?.state.kind,
        soonest: evalResult.soonest,
      };
    })
  );

  const marblesStep = step("greet").do(async () => "hi v8");
  const marblesWf = workflow("pipeline").do(() => marblesStep());
  const marblesExecStep = step("greet-exec").exec("echo hello");
  const marblesReadStep = step("read-exec").do(() => ({
    execStdout: workflow.results.get(marblesExecStep)?.stdout ?? null,
    wfName: workflow.name,
  }));
  const marblesExecWf = workflow("exec-pipeline").do(() =>
    (marblesReadStep as unknown as (children: Record<string, unknown>) => ReturnType<typeof marblesReadStep>)({
      exec: marblesExecStep(),
    })
  );
  const marblesWorkspace = defineWorkspace({
    definitions: [marblesStep, marblesWf],
  });

  installContextRuntime(createPortableContextRuntime());
  const parsedArgv = parseArgv("echo 'hello world'");
  const commandError = new CommandError(["echo"], { exitCode: 1, stderr: "boom", stdout: "" });

  const marblesOutput = new MemoryRunOutputSink();
  const marblesEngine = new MarblesEngine({
    artifacts: new Artifacts({ store: new MemoryArtifactStore() }),
    commandRunner: () => async (argv) => ({
      exitCode: 0,
      stderr: "",
      stdout: argv.join(" "),
    }),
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
  marblesEngine.define(marblesExecStep);
  marblesEngine.define(marblesReadStep);
  marblesEngine.define(marblesExecWf);
  await marblesEngine.start();
  const marblesRunOutput = await marblesEngine.run("pipeline", undefined);
  const marblesExecOutput = await marblesEngine.run("exec-pipeline", undefined);
  await marblesEngine.dispose();

  return {
    agentsChecks,
    artifactChecks,
    artifactId: createdArtifact.id,
    artifactTablesOk,
    authLifecycle,
    commandErrorOk: commandError instanceof CommandError && commandError.result.exitCode === 1,
    committed,
    coreStorageChecksPassed,
    formattedModel,
    idPrefix: id.startsWith("iso_"),
    libChecks,
    marblesExecOutput,
    marblesItems: marblesWorkspace.input.definitions?.length ?? 0,
    marblesRunOutput,
    modelsChecks,
    modelsReady: Array.isArray(models.providers),
    pageItems: page.items,
    parsedArgvCount: parsedArgv.length,
    pathsMarbles: paths.marbles,
    plainLayerRemoved,
    plainPromptText,
    promptApiType,
    promptChecks,
    queueResult,
    renderedPrompt,
    sandboxPath,
    sandboxRows: sandboxRows.length,
    sessionId: session.id,
    taskChecks,
    taskId: createdTask.id,
    usageChecks,
    usageReady: usageSnapshot.name === "smoke-account",
    wfChecks,
    wfOutput,
    workspacesChecks,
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
      artifactChecks: {
        deliveredStatus: 200,
        deliveredText: "world-2",
        extCreated: true,
        frozenState: "frozen",
        registryHasText: true,
        resolvedMatches: true,
        sweptContents: 0,
      },
      artifactTablesOk: true,
      authLifecycle: {
        afterRevoke: "ask",
        beforeRevoke: "allow",
        permitRan: true,
      },
      commandErrorOk: true,
      committed: true,
      coreStorageChecksPassed: 8,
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
      marblesExecOutput: {
        execStdout: "echo hello",
        wfName: "exec-pipeline",
      },
      marblesItems: 2,
      marblesRunOutput: "hi v8",
      modelsChecks: {
        codexDriverId: "codex",
        gatewayAvailable: true,
        gatewayDiscovered: 1,
        observed: true,
        piDriverId: "pi",
        vercelAvailable: true,
        vercelDiscovered: 1,
      },
      modelsReady: true,
      pageItems: ["a", "b"],
      parsedArgvCount: 2,
      pathsMarbles: "/virtual/marbles",
      plainLayerRemoved: true,
      plainPromptText: 'hello skill "isolate"',
      promptApiType: "function",
      promptChecks: {
        checkedCount: 1,
        hasHole: true,
        plainLayerRemoved: true,
        portableClaude: "Run /inspect on src",
        portableCodex: "Run $inspect on src",
        strictThrew: true,
      },
      queueResult: {
        clientType: "function",
        decidedCount: 1,
        defaultClaimTtlMs: 60_000,
        expiredCount: 1,
        hasWake: true,
        resolutionOk: true,
        settledOccKind: "settled",
        soonest: 2000,
      },
      renderedPrompt: "hello /isolate",
      sandboxPath: "/workspace/src/index.ts",
      sandboxRows: 0,
      taskChecks: {
        blockedKind: "blocked",
        changedCount: 1,
        dependsOnCount: 1,
        derivedCount: 2,
        readyCount: 1,
      },
      usageChecks: {
        billedRemaining: 37.5,
        budgetRemaining: 60,
        noCredentialExposed: true,
        pricedUsd: 6,
        removed: true,
        share: 0.75,
        snapshotName: "smoke-account",
      },
      usageReady: true,
      wfChecks: {
        abortFailed: true,
        replayOutput: { a: 10, b: 42 },
        stepACalls: 1,
        stepSignalAborted: true,
      },
      wfOutput: 42,
      workspacesChecks: {
        createdKind: "saved",
        crossIsolateText: "updated isolate",
        pageCount: 2,
        pageHasNext: true,
        refreshedSource: "reconciled",
        regsAfterRemove: 0,
        regsBeforeRemove: 1,
        savedKind: "saved",
      },
    });
    expect(typeof result.artifactId).toBe("string");
    expect(typeof result.sessionId).toBe("string");
    expect(typeof result.taskId).toBe("string");
  }, 30_000);
});
