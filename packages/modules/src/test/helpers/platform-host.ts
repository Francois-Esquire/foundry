import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Artifacts } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { digestJson } from "@foundry/lib/digest";
import {
  createModuleAccess,
  createModuleProjects,
  ensureInstallation,
  type InstallationId,
  installationIdSchema,
  MODULE_SETTING_HOST_POLICY,
  Modules,
  type ModuleVersion,
  moduleIdSchema,
  NETWORK_GRANT,
  PORTABLE_SCHEMA_DIALECT,
} from "@foundry/modules";
import {
  createModuleCapabilityCatalog,
  type ModuleCapabilityProvider,
  type ModuleTransport,
} from "@foundry/modules/gateway";
import {
  createModuleInstallationFiles,
  createModuleSelectedCheckouts,
} from "@foundry/modules/node";
import {
  createContainerModuleProgramRuntime,
  createModuleInstallations,
  createModulePlatform,
  type ModuleActivationInput,
  type ModuleInstallationFiles,
  type ModuleProgramLaunch,
} from "@foundry/modules/platform";
import type { Container, Containers, SandboxService } from "@foundry/sandbox";
import { createContainers } from "@foundry/sandbox";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { createFakeDriver } from "@foundry/sandbox/testing";
import { WEATHER, weatherRequest } from "./published-module";

const OBJECT = {
  $schema: PORTABLE_SCHEMA_DIALECT,
  type: "object",
} as const;
const passThrough = { description: OBJECT, parse: (value: unknown) => value };

export const weatherProvider: ModuleCapabilityProvider = {
  registration: {
    descriptor: {
      capability: WEATHER,
      documentation: "Reads the forecast.",
      input: OBJECT,
      output: OBJECT,
      version: 1,
    },
    input: passThrough,
    invoke: () => Promise.resolve({}),
    mode: "unary",
    output: passThrough,
  },
  resolveConstraints: ({ releaseConstraints }) =>
    Promise.resolve({
      constraintsDigest: `cities:${JSON.stringify(releaseConstraints)}`,
    }),
};

export function gatedProvider() {
  const entered = Promise.withResolvers<void>();
  const policy = Promise.withResolvers<{ constraintsDigest: string }>();
  const provider: ModuleCapabilityProvider = {
    ...weatherProvider,
    resolveConstraints: () => {
      entered.resolve();
      return policy.promise;
    },
  };
  return { entered: entered.promise, policy, provider };
}

export const API_DESTINATIONS = [
  { host: "api.example.com", ports: [443] },
] as const;

export const NETWORKED = {
  network: { destinations: API_DESTINATIONS, reason: "Loads forecasts" },
} as const;

export const forecastInstallationId = installationIdSchema.parse(
  "forecast-installation"
);

export const launch: ModuleProgramLaunch = {
  files: "installation",
  resources: { cpus: 1, memoryBytes: 268_435_456 },
};

export const settings: ModuleActivationInput["settings"] = {
  policy: MODULE_SETTING_HOST_POLICY,
  user: {},
};

function faultable<T extends object>(target: T) {
  const overrides = new Map<PropertyKey, unknown>();
  const wrap = <U extends object>(inner: U): U =>
    new Proxy(inner, {
      get(object, property) {
        const member: unknown = Reflect.get(object, property, object);
        if (typeof member !== "function") {
          return member;
        }
        return (...args: unknown[]) => {
          const override = overrides.get(property);
          overrides.delete(property);
          if (override !== undefined) {
            return (override as (...input: unknown[]) => unknown).apply(
              object,
              args
            );
          }
          if (property === "transaction" && typeof args[0] === "function") {
            const work = args[0] as (
              bound: object,
              ...rest: unknown[]
            ) => unknown;
            return (member as (...input: unknown[]) => unknown).call(
              object,
              (bound: object, ...rest: unknown[]) => work(wrap(bound), ...rest),
              ...args.slice(1)
            );
          }
          return (member as (...input: unknown[]) => unknown).apply(
            object,
            args
          );
        };
      },
    });
  return {
    once<K extends keyof T>(key: K, override: T[K]) {
      overrides.set(key, override);
    },
    value: wrap(target),
  };
}

function manifest(capabilities: readonly object[], extra: object) {
  return JSON.stringify({
    ...extra,
    capabilities,
    compatibility: { gateway: "1", runtime: "bun@1" },
    format: "foundry.module-manifest/1",
    program: { entry: "outputs/packages/server/dist/index.js" },
    views: { home: { path: "/" } },
  });
}

function programConnection(): ModuleTransport {
  const queue: unknown[] = [];
  const readers: ((result: IteratorResult<unknown>) => void)[] = [];
  const closing = Promise.withResolvers<void>();
  let open = true;
  return {
    close: () => {
      open = false;
      closing.resolve();
      for (const reader of readers.splice(0)) {
        reader({ done: true, value: undefined });
      }
      return Promise.resolve();
    },
    closed: closing.promise,
    incoming: {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          if (queue.length > 0) {
            return Promise.resolve({ done: false, value: queue.shift() });
          }
          if (!open) {
            return Promise.resolve({ done: true, value: undefined });
          }
          return new Promise<IteratorResult<unknown>>((resolve) => {
            readers.push(resolve);
          });
        },
        return: () => Promise.resolve({ done: true, value: undefined }),
      }),
    },
    send: (value) => {
      const frame = value as { readonly kind?: string; readonly mode?: string };
      if (frame.kind === "hello") {
        const ready = { kind: "ready", mode: frame.mode, protocol: 1 };
        const reader = readers.shift();
        if (reader === undefined) {
          queue.push(ready);
        } else {
          reader({ done: false, value: ready });
        }
      }
      return Promise.resolve();
    },
  };
}

export interface ServiceRecord {
  readonly spec: {
    readonly argv: readonly string[];
    readonly environment: Readonly<Record<string, string>>;
    readonly readiness: unknown;
  };
  stopped: string | null;
}

export async function platformHost(
  options: {
    readonly capabilities?: readonly object[];
    readonly extra?: object;
    readonly providers?: readonly ModuleCapabilityProvider[];
  } = {}
) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "module-platform-"))
  );
  const checkoutsRoot = join(root, "checkouts");
  const filesRoot = join(root, "files");
  await mkdir(checkoutsRoot);
  await mkdir(filesRoot);
  const providers = options.providers ?? [weatherProvider];
  const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
  const registry = new Modules({
    artifactOfContent: async (contentId) =>
      (await artifacts.getContent(contentId))?.artifactId ?? null,
  });
  const store = faultable(registry);
  const projects = createModuleProjects({ artifacts, store: registry });
  const moduleId = moduleIdSchema.parse("forecast");
  const catalog = createModuleCapabilityCatalog({
    generation: 1,
    registrations: [weatherProvider.registration],
  });
  await projects.create({
    id: moduleId,
    name: "Forecast",
    source: { "foundry.module.json": manifest([], {}) },
  });

  async function publish(
    tag: string,
    capabilities: readonly object[] = [],
    extra: object = {}
  ): Promise<ModuleVersion> {
    const saved = await projects.workspaceSource({ moduleId });
    const source = {
      ...saved.source,
      "foundry.module.json": manifest(capabilities, extra),
    };
    const expected = await projects.saveWorkspaceSource({
      expected: saved.binding,
      moduleId,
      source,
    });
    const published = await projects.publish({
      catalog,
      expected,
      moduleId,
      outputs: {
        "packages/server/dist/index.js": new TextEncoder().encode(
          `export const tag = "${tag}";`
        ),
      },
      source,
      tag,
    });
    return published.version;
  }

  const driver = createFakeDriver();
  const sandbox = createContainers({
    driver,
    instanceLabel: "module-platform-test",
    mountTargetRoot: "/foundry",
    store: new MemoryContainerStore(),
  });
  const events: string[] = [];
  const services: ServiceRecord[] = [];
  const service: SandboxService = {
    id: "module-program",
    startedAt: 0,
    status: "ready",
    terminate: () => new Promise(() => undefined),
    wait: () => new Promise(() => undefined),
  };
  const withServices = (handle: Container): Container =>
    Object.create(handle, {
      services: {
        value: {
          ...handle.services,
          start: (spec: ServiceRecord["spec"]) => {
            services.push({ spec, stopped: null });
            return Promise.resolve(service);
          },
          stop: (id: string) => {
            const last = services.at(-1);
            if (last !== undefined) {
              last.stopped = id;
            }
            return Promise.resolve();
          },
        },
      },
    }) as Container;
  const edge = faultable<Containers>({
    ...sandbox,
    open: async (id, signal) => withServices(await sandbox.open(id, signal)),
    start: async (spec, signal) =>
      withServices(await sandbox.start(spec, signal)),
    stop: (id) => {
      events.push(`stop ${id}`);
      return sandbox.stop(id);
    },
  });
  const containers = edge.value;

  const checkouts = createModuleSelectedCheckouts({
    artifacts,
    checkoutPath: (id) => join(checkoutsRoot, id),
  });
  const realFiles = createModuleInstallationFiles({
    root: filesRoot,
    snapshotDatabase: () =>
      Promise.reject(new Error("No database to snapshot")),
  });
  const files = faultable<ModuleInstallationFiles>({
    ...realFiles,
    release: async (id) => {
      events.push("release files");
      await realFiles.release(id);
    },
  });

  const health: string[] = [];
  const connected: string[] = [];
  const transport = faultable({
    connect: ({ url }: { readonly url: URL }) => {
      connected.push(url.toString());
      return Promise.resolve(programConnection());
    },
  });
  const fetch = (input: string | URL | Request) => {
    health.push(String(input));
    return Promise.resolve(new Response("ready"));
  };

  const platform = createModulePlatform({
    artifacts,
    checkouts,
    containers,
    fetch,
    files: files.value,
    providers,
    store: store.value,
    transport: transport.value,
  });
  const installations = createModuleInstallations({
    checkouts,
    invocations: platform.invocations,
    programs: platform.programs,
    providers,
    store: store.value,
  });
  const access = createModuleAccess({ providers, store: store.value });

  const v1 = await publish(
    "1.0.0",
    options.capabilities ?? [weatherRequest(["Oslo"])],
    options.extra ?? {}
  );
  const installation = await ensureInstallation({
    installationId: forecastInstallationId,
    now: 0,
    store: registry,
    version: v1,
  });

  async function context(id: InstallationId = forecastInstallationId) {
    return await registry.getGatewayContext(id);
  }

  return {
    access,
    artifacts,
    async checkedOutTag() {
      const text = await readFile(
        join(checkoutsRoot, moduleId, "outputs/packages/server/dist/index.js"),
        "utf8"
      ).catch(() => null);
      return text;
    },
    checkouts,
    checkoutsRoot,
    connected,
    containers: edge,
    context,
    async dispose() {
      await sandbox.shutdown();
      await rm(root, { force: true, recursive: true });
    },
    driver,
    events,
    fetch,
    files,
    filesRoot,
    grantNetwork: async (destinations: readonly object[]) => {
      await registry.authorization.grant({
        holder: {
          kind: "exact",
          principal: {
            id: forecastInstallationId,
            kind: "module.installation",
          },
        },
        requestedBy: { id: "host", kind: "module.host" },
        scope: {
          action: "module.capability",
          constraintsDigest: await digestJson(destinations),
          target: {
            kind: "exact",
            value: `${NETWORK_GRANT.capability}@${NETWORK_GRANT.version}`,
          },
        },
      });
    },
    health,
    installation,
    installations,
    liveHandles: () => driver.handles.filter((handle) => !handle.removed),
    moduleId,
    platform,
    publish,
    registry,
    revokeAll: (reason: string) =>
      registry.authorization.revoke(
        {
          kind: "principal",
          principal: {
            id: forecastInstallationId,
            kind: "module.installation",
          },
        },
        reason
      ),
    async row(id: InstallationId = forecastInstallationId) {
      return (await context(id))?.installation;
    },
    runtime(
      overrides: Partial<
        Parameters<typeof createContainerModuleProgramRuntime>[0]
      > = {}
    ) {
      return createContainerModuleProgramRuntime({
        checkouts,
        containers,
        fetch,
        store: store.value,
        transport: transport.value,
        ...overrides,
      });
    },
    runtimeInput(version: ModuleVersion, generation: number) {
      return {
        files: { hostPath: filesRoot, installationId: forecastInstallationId },
        generation,
        installationId: forecastInstallationId,
        launch,
        version,
      };
    },
    sandbox,
    services,
    store,
    transport,
    v1,
  };
}

export type PlatformHost = Awaited<ReturnType<typeof platformHost>>;

export async function interruptInstallation(
  h: PlatformHost,
  status: "starting" | "stopping",
  withContainer: boolean
): Promise<string | null> {
  const held = {
    holder: "crashed-host",
    installationId: forecastInstallationId,
    now: 1,
  } as const;
  const started = await h.registry.startInstallation({
    ...held,
    by: "user",
    expectedGeneration: h.installation.generation,
    leaseExpiresAt: null,
  });
  const begun =
    status === "starting"
      ? started
      : await h.registry.stopInstallation({
          ...held,
          by: "release",
          expectedGeneration: started.generation,
          leaseExpiresAt: null,
        });
  if (!withContainer) {
    return null;
  }
  const container = await h.sandbox.start({});
  await container.close();
  await h.registry.setInstallationContainerId({
    containerId: container.id,
    expectedGeneration: begun.generation,
    installationId: forecastInstallationId,
    now: 1,
  });
  return container.id;
}
