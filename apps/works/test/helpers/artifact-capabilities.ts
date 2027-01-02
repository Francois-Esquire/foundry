import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type ArtifactId,
  type ArtifactSubstrate,
  Artifacts,
  type ContentId,
} from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import {
  type InstallationId,
  type ModuleCapabilityRequest,
  runtimeInstanceIdSchema,
} from "@foundry/modules";
import type {
  ModuleGatewayRuntimeDispatcher,
  ModulePrincipal,
  ModuleRuntimeIdentity,
} from "@foundry/modules/gateway";
import type { ExecutionRun } from "@foundry.sh/marbles/lib";
import { onTestFinished } from "vitest";
import {
  EditorBindings,
  type OpenEditorBindingInput,
} from "~/main/artifacts/bindings";
import type { ArtifactBindingResolver } from "~/main/artifacts/gateway/host";
import { artifactCapabilities } from "~/main/artifacts/gateway/providers";
import type { ArtifactReceiptStore } from "~/main/artifacts/gateway/receipts";
import type { WorksExecution } from "~/main/execution/contract";
import { moduleInstallationId } from "~/main/modules/runtime/installation";
import type { ArtifactLimits } from "~/main/modules/settings";
import type { AuditRun } from "~/shared/audit";
import { startTestExecution } from "./execution";
import { installedProcess } from "./installed-programs";
import { publishStrict } from "./module-build";
import type { composeTestWorks } from "./works";

export const EDITOR_BINDING_CAPABILITY: ModuleCapabilityRequest = {
  alias: "binding",
  capability: "works.editors.binding",
  reason: "Open the file selected by the host",
  required: false,
  version: 1,
};

export const ARTIFACT_CAPABILITY_NAMES = [
  "works.artifacts.read",
  "works.artifacts.save",
  "works.artifacts.create",
  "works.artifacts.watch",
  "works.artifacts.list",
] as const;

export const EDITOR_ARTIFACT_CAPABILITY_NAMES = [
  "works.editors.binding",
  ...ARTIFACT_CAPABILITY_NAMES,
] as const;

const FULL_ARTIFACT_CAPABILITIES: readonly ModuleCapabilityRequest[] = [
  {
    alias: "read",
    capability: "works.artifacts.read",
    reason: "Read Markdown files",
    required: false,
    version: 1,
  },
  {
    alias: "save",
    capability: "works.artifacts.save",
    reason: "Save Markdown files",
    required: false,
    version: 1,
  },
  {
    alias: "create",
    capability: "works.artifacts.create",
    constraints: {
      maxBytes: 1024,
      mimeTypes: ["text/markdown", "application/vnd.foundry.workbook+json"],
    },
    reason: "Create Markdown and workbook files",
    required: false,
    version: 1,
  },
  {
    alias: "watch",
    capability: "works.artifacts.watch",
    reason: "Watch file updates",
    required: false,
    version: 1,
  },
  {
    alias: "list",
    capability: "works.artifacts.list",
    constraints: { types: ["text/markdown"] },
    reason: "List Markdown files",
    required: false,
    version: 1,
  },
];

export interface ReadChunkResponse {
  readonly bytes: number;
  readonly data: string;
  readonly digest: string;
  readonly mime: string | null;
  readonly next: number | null;
  readonly offset: number;
}

export interface CreatedArtifactResponse {
  readonly artifactId: ArtifactId;
  readonly binding: string | null;
  readonly bytes: number;
  readonly contentId: ContentId;
  readonly digest: string;
  readonly evidence: "recorded" | "recovery-required";
  readonly mode: "write";
  readonly path: string;
  readonly retried: boolean;
  readonly updatedAt: string;
}

interface WatchEventResponse {
  readonly artifactId: string;
  readonly contentId: string | null;
  readonly entry: { readonly digest: string; readonly path: string } | null;
  readonly gap?: boolean;
  readonly kind: "change" | "removed" | "snapshot";
  readonly updatedAt: string | null;
}

export interface ArtifactGatewayClient {
  call<Output = unknown>(
    alias: string,
    input: unknown,
    signal?: AbortSignal
  ): Promise<Output>;
  stream<Event = WatchEventResponse>(
    alias: string,
    input: unknown,
    signal?: AbortSignal
  ): Promise<AsyncIterator<Event>>;
}

let callCounter = 0;

function nextId(): string {
  callCounter += 1;
  return `req-${String(callCounter)}`;
}

export async function tempDir(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  onTestFinished(() =>
    rm(directory, { force: true, maxRetries: 5, recursive: true })
  );
  return directory;
}

export function toAuditRuns(runs: readonly ExecutionRun[]): AuditRun[] {
  return runs.map((run) => {
    const { input: _input, owner: _owner, ...rest } = run;
    return rest;
  });
}

async function callUnary<Output>(
  dispatcher: ModuleGatewayRuntimeDispatcher,
  runtime: ModuleRuntimeIdentity,
  capabilities: readonly ModuleCapabilityRequest[],
  alias: string,
  input: unknown,
  signal: AbortSignal = new AbortController().signal
): Promise<Output> {
  const dispatched = await dispatcher.dispatch({
    capabilities,
    request: { alias, id: nextId(), input, kind: "invoke", mode: "unary" },
    runtime,
    signal,
  });
  if (dispatched.mode !== "unary") {
    throw new Error(`Expected unary result for ${alias}`);
  }
  return dispatched.output as Output;
}

async function openStream<Event>(
  dispatcher: ModuleGatewayRuntimeDispatcher,
  runtime: ModuleRuntimeIdentity,
  capabilities: readonly ModuleCapabilityRequest[],
  alias: string,
  input: unknown,
  signal: AbortSignal = new AbortController().signal
): Promise<AsyncIterator<Event>> {
  const dispatched = await dispatcher.dispatch({
    capabilities,
    request: { alias, id: nextId(), input, kind: "invoke", mode: "stream" },
    runtime,
    signal,
  });
  if (dispatched.mode !== "stream") {
    throw new Error(`Expected stream result for ${alias}`);
  }
  return (dispatched.events as AsyncIterable<Event>)[Symbol.asyncIterator]();
}

export function createArtifactClient(
  dispatcher: ModuleGatewayRuntimeDispatcher,
  runtime: ModuleRuntimeIdentity,
  capabilities: readonly ModuleCapabilityRequest[] = FULL_ARTIFACT_CAPABILITIES
): ArtifactGatewayClient {
  return {
    call: <Output>(alias: string, input: unknown, signal?: AbortSignal) =>
      callUnary<Output>(
        dispatcher,
        runtime,
        capabilities,
        alias,
        input,
        signal
      ),
    stream: <Event>(alias: string, input: unknown, signal?: AbortSignal) =>
      openStream<Event>(
        dispatcher,
        runtime,
        capabilities,
        alias,
        input,
        signal
      ),
  };
}

interface TrackedBindings extends ArtifactBindingResolver {
  close(): void;
  readonly invalidated: InstallationId[];
  openEditor(
    input: OpenEditorBindingInput
  ): ReturnType<EditorBindings["openEditor"]>;
}

function createTrackedBindings(): TrackedBindings {
  const real = new EditorBindings();
  const invalidated: InstallationId[] = [];
  return {
    close: () => real.close(),
    invalidate(installationId) {
      invalidated.push(installationId);
      real.invalidate(installationId);
    },
    invalidated,
    open: (input, principal: ModulePrincipal) => real.open(input, principal),
    openEditor: (input) => real.openEditor(input),
    refresh: (principal: ModulePrincipal, id: string, contentId: ContentId) =>
      real.refresh(principal, id, contentId),
    resolve: (principal: ModulePrincipal, id: string) =>
      real.resolve(principal, id),
  };
}

type ComposedWorks = Awaited<ReturnType<typeof composeTestWorks>>;

export async function startComposedArtifactModule(
  composed: ComposedWorks,
  name: string,
  options: {
    readonly approve?: readonly string[];
    readonly capabilities?: readonly ModuleCapabilityRequest[];
    readonly editors?: readonly {
      readonly mimeTypes: readonly string[];
      readonly mode: "read" | "write";
      readonly view: string;
    }[];
    readonly runtimeInstanceId?: string;
    readonly settings?: Record<string, { readonly default: number }>;
    readonly views?: Record<
      string,
      { readonly path: string; readonly title?: string }
    >;
  } = {}
) {
  const capabilities = options.capabilities ?? FULL_ARTIFACT_CAPABILITIES;
  const mod = await composed.works.rpc.modules.create(name);
  const version = await publishStrict(
    composed.works.rpc.modules,
    mod.id,
    "0.1.0",
    {
      capabilities: [...capabilities],
      ...(options.editors === undefined ? {} : { editors: options.editors }),
      ...(options.settings === undefined ? {} : { settings: options.settings }),
      ...(options.views === undefined ? {} : { views: options.views }),
    }
  );
  for (const capability of options.approve ?? []) {
    await composed.works.rpc.access.approve(mod.id, capability);
  }
  const session = composed.works.rpc.sessions.watch(mod.id, version.contentId);
  const ready = await session.next();
  const installationId = moduleInstallationId(mod.id);
  const context =
    await composed.programs.modules.getGatewayContext(installationId);
  if (!context) {
    throw new Error("Expected live gateway context");
  }
  const runtime: ModuleRuntimeIdentity = {
    contentId: version.contentId,
    generation: context.installation.generation,
    installationId,
    runtimeInstanceId:
      context.installation.runtimeInstanceId ??
      runtimeInstanceIdSchema.parse(
        options.runtimeInstanceId ?? `runtime-${mod.id}`
      ),
  };
  const client = createArtifactClient(
    composed.programs.invocations,
    runtime,
    capabilities
  );
  return { client, installationId, mod, ready, runtime, session, version };
}

export async function createBoundArtifactHarness(
  dir: string,
  options: {
    readonly allowedFileRoots?: readonly string[];
    readonly artifacts?: ArtifactSubstrate;
    readonly execution?: WorksExecution;
    readonly limits?:
      | ArtifactLimits
      | ((moduleId: string) => Promise<ArtifactLimits>);
    readonly onError?: (message: string, cause?: unknown) => void;
    readonly receipts?: ArtifactReceiptStore;
  } = {}
) {
  const execution = options.execution ?? (await startTestExecution());
  const userArtifacts =
    options.artifacts ?? new Artifacts({ store: new MemoryArtifactStore() });
  const bindings = createTrackedBindings();
  const defaultLimits: ArtifactLimits = {
    chunkBytes: 256 * 1024,
    maxFileBytes: 1024 * 1024,
    pageSize: 50,
  };
  const limitsOption = options.limits;
  const resolveLimits: (moduleId: string) => Promise<ArtifactLimits> =
    typeof limitsOption === "function"
      ? limitsOption
      : () => Promise.resolve(limitsOption ?? defaultLimits);

  let activeModules: ReturnType<typeof installedProcess>["modules"] | null =
    null;
  let activeModuleArtifacts:
    | ReturnType<typeof installedProcess>["artifacts"]
    | null = null;
  const requireModules = () => {
    if (activeModules === null) {
      throw new Error("Expected initialized modules");
    }
    return activeModules;
  };
  const requireModuleArtifacts = () => {
    if (activeModuleArtifacts === null) {
      throw new Error("Expected initialized module artifacts");
    }
    return activeModuleArtifacts;
  };

  const capabilities = artifactCapabilities({
    ...(options.allowedFileRoots === undefined
      ? {}
      : { allowedFileRoots: options.allowedFileRoots }),
    artifacts: userArtifacts,
    bindings,
    execution,
    limits: resolveLimits,
    moduleArtifacts: {
      readFile: (...args) => requireModuleArtifacts().readFile(...args),
    },
    modules: {
      get authorization() {
        return requireModules().authorization;
      },
      getGatewayContext: (...args) =>
        requireModules().getGatewayContext(...args),
      getRetainedManifest: (...args) =>
        requireModules().getRetainedManifest(...args),
    },
    ...(options.onError === undefined ? {} : { onError: options.onError }),
    ...(options.receipts === undefined ? {} : { receipts: options.receipts }),
  });
  const env = installedProcess(
    new MemoryArtifactStore(),
    execution,
    dir,
    capabilities
  );
  activeModules = env.modules;
  activeModuleArtifacts = env.artifacts;

  const boundCapabilities: readonly ModuleCapabilityRequest[] = [
    EDITOR_BINDING_CAPABILITY,
    ...FULL_ARTIFACT_CAPABILITIES,
  ];
  const startApp = async (
    name: string,
    approve: readonly string[] = EDITOR_ARTIFACT_CAPABILITY_NAMES,
    requestedCapabilities: readonly ModuleCapabilityRequest[] = boundCapabilities
  ) => {
    const mod = await env.library.create(name);
    const version = await env.release(mod.id, "0.1.0", {
      capabilities: [...requestedCapabilities],
    });
    for (const capability of approve) {
      await env.access.approve(mod.id, capability);
    }
    const session = env.sessions.watch(mod.id, version.contentId);
    await session.next();
    const installationId = moduleInstallationId(mod.id);
    const context = await env.modules.getGatewayContext(installationId);
    if (!context) {
      throw new Error("Expected gateway context");
    }
    const runtime: ModuleRuntimeIdentity = {
      contentId: version.contentId,
      generation: context.installation.generation,
      installationId,
      runtimeInstanceId:
        context.installation.runtimeInstanceId ??
        runtimeInstanceIdSchema.parse(`runtime-${mod.id}`),
    };
    const client = createArtifactClient(
      env.invocations,
      runtime,
      requestedCapabilities
    );
    return { client, installationId, mod, runtime, session, version };
  };

  return { bindings, env, execution, startApp, userArtifacts };
}
