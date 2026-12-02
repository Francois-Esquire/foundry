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
import type {
  ArtifactBinding,
  ArtifactBindingResolver,
} from "~/main/artifacts/gateway/host";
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

interface FakeBindingHandle {
  close(): void;
  readonly id: string;
}

export interface FakeBindingResolver extends ArtifactBindingResolver {
  add(
    binding: Omit<ArtifactBinding, "current" | "id" | "signal"> & {
      readonly id?: string;
      readonly installationId: InstallationId;
    }
  ): FakeBindingHandle;
  close(id: string): void;
  readonly invalidated: InstallationId[];
}

function createFakeBindingResolver(): FakeBindingResolver {
  const entries = new Map<
    string,
    {
      active: boolean;
      readonly artifactId: ArtifactId;
      contentId: ContentId;
      readonly controller: AbortController;
      readonly entry: string;
      readonly id: string;
      readonly installationId: InstallationId;
      readonly mode: "read" | "write";
    }
  >();
  let sequence = 0;
  const invalidated: InstallationId[] = [];
  const openEntry = (input: {
    readonly artifactId: ArtifactId;
    readonly contentId: ContentId;
    readonly entry: string;
    readonly id?: string;
    readonly installationId: InstallationId;
    readonly mode: "read" | "write";
  }) => {
    sequence += 1;
    const id = input.id ?? `bind-${String(sequence)}`;
    const controller = new AbortController();
    const record = {
      active: true,
      artifactId: input.artifactId,
      contentId: input.contentId,
      controller,
      entry: input.entry,
      id,
      installationId: input.installationId,
      mode: input.mode,
    };
    entries.set(id, record);
    return record;
  };
  const closeRecord = (record: ReturnType<typeof openEntry>) => {
    record.active = false;
    record.controller.abort();
  };
  const toBinding = (
    record: ReturnType<typeof openEntry>
  ): ArtifactBinding => ({
    artifactId: record.artifactId,
    contentId: record.contentId,
    current: () => record.active,
    entry: record.entry,
    id: record.id,
    mode: record.mode,
    signal: record.controller.signal,
  });
  return {
    add(binding) {
      const record = openEntry(binding);
      return {
        close() {
          closeRecord(record);
        },
        id: record.id,
      };
    },
    close(id) {
      const record = entries.get(id);
      if (record) {
        closeRecord(record);
      }
    },
    invalidate(installationId) {
      invalidated.push(installationId);
      for (const record of entries.values()) {
        if (record.installationId === installationId) {
          closeRecord(record);
        }
      }
    },
    invalidated,
    open(input, principal: ModulePrincipal) {
      for (const record of entries.values()) {
        if (
          record.active &&
          record.installationId === principal.installationId &&
          record.artifactId === input.artifactId &&
          record.contentId === input.contentId &&
          record.entry === input.entry &&
          record.mode === input.mode
        ) {
          return toBinding(record);
        }
      }
      return toBinding(
        openEntry({
          ...input,
          installationId: principal.installationId,
        })
      );
    },
    refresh(principal: ModulePrincipal, id: string, contentId: ContentId) {
      const record = entries.get(id);
      if (
        !record?.active ||
        record.installationId !== principal.installationId
      ) {
        return null;
      }
      record.contentId = contentId;
      return toBinding(record);
    },
    resolve(principal: ModulePrincipal, id: string) {
      const record = entries.get(id);
      if (!record || record.installationId !== principal.installationId) {
        return null;
      }
      return toBinding(record);
    },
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
    runtimeInstanceId: runtimeInstanceIdSchema.parse(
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
    readonly artifacts?: ArtifactSubstrate;
    readonly execution?: WorksExecution;
    readonly limits?: ArtifactLimits;
    readonly receipts?: ArtifactReceiptStore;
  } = {}
) {
  const execution = options.execution ?? (await startTestExecution());
  const userArtifacts =
    options.artifacts ?? new Artifacts({ store: new MemoryArtifactStore() });
  const bindings = createFakeBindingResolver();
  const limits: ArtifactLimits = options.limits ?? {
    chunkBytes: 256 * 1024,
    maxFileBytes: 1024 * 1024,
    pageSize: 50,
  };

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
    artifacts: userArtifacts,
    bindings,
    execution,
    limits: () => Promise.resolve(limits),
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
    approve: readonly string[] = EDITOR_ARTIFACT_CAPABILITY_NAMES
  ) => {
    const mod = await env.library.create(name);
    const version = await env.release(mod.id, "0.1.0", {
      capabilities: [...boundCapabilities],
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
      runtimeInstanceId: runtimeInstanceIdSchema.parse(`runtime-${mod.id}`),
    };
    const client = createArtifactClient(
      env.invocations,
      runtime,
      boundCapabilities
    );
    return { client, installationId, mod, runtime, session, version };
  };

  return { bindings, env, execution, startApp, userArtifacts };
}
