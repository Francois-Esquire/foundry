import type { Container, Containers, SandboxService } from "@foundry/sandbox";
import { vi } from "vitest";
import {
  defineModule,
  installationIdSchema,
  moduleIdSchema,
} from "../../domain";
import type { ModuleTransport } from "../../gateway/types";
import { Modules } from "../../modules";
import type { ModuleInstallationFiles } from "../../platform/files";
import { createModuleVersions } from "../../version";
import { moduleFixture, PROGRAM_FILES, VALID_MANIFEST } from "./module-fixture";

export function createIdleTransport() {
  let resolveClosed: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  let readyPending = true;
  const sent: unknown[] = [];
  const transport: ModuleTransport = {
    close: vi.fn(() => {
      resolveClosed();
      return Promise.resolve();
    }),
    closed,
    incoming: {
      [Symbol.asyncIterator]() {
        return {
          next() {
            if (readyPending) {
              readyPending = false;
              return Promise.resolve({
                done: false,
                value: { kind: "ready", mode: "runtime", protocol: 1 },
              });
            }
            return closed.then(() => ({ done: true, value: undefined }));
          },
          return: () => Promise.resolve({ done: true, value: undefined }),
        };
      },
    },
    send: vi.fn((frame: unknown) => {
      sent.push(frame);
      return Promise.resolve();
    }),
  };
  return { sent, transport };
}

export function createServiceSpies() {
  const startService = vi.fn(() =>
    Promise.resolve({
      id: "module-program",
      startedAt: Date.now(),
      status: "ready",
      terminate: () => new Promise(() => undefined),
      wait: () => new Promise(() => undefined),
    } satisfies SandboxService)
  );
  const stopService = vi.fn(() => Promise.resolve());
  return { startService, stopService };
}

export function wrapContainerServices(
  registry: Containers,
  startService: ReturnType<typeof vi.fn>,
  stopService: ReturnType<typeof vi.fn>
): Containers {
  const wrap = (handle: Container): Container =>
    Object.create(handle, {
      services: {
        value: { ...handle.services, start: startService, stop: stopService },
      },
    }) as Container;
  return {
    ...registry,
    open: async (id, signal) => wrap(await registry.open(id, signal)),
    start: async (spec, signal) => wrap(await registry.start(spec, signal)),
  };
}

export function createStubFiles(): ModuleInstallationFiles {
  return {
    backup: () => Promise.resolve(),
    delete: () => Promise.resolve(),
    discardBackup: () => Promise.resolve(),
    prepare: ({ installationId }) => Promise.resolve({ installationId }),
    release: () => Promise.resolve(),
    restoreBackup: () => Promise.resolve(false),
  };
}

export async function createCloudModuleFixture(
  options: {
    readonly installationName?: string;
    readonly manifest?: object;
    readonly moduleName?: string;
  } = {}
) {
  const {
    system: artifacts,
    artifact,
    content,
  } = await moduleFixture({
    files: {
      ...PROGRAM_FILES,
      "source/foundry.module.json": {
        bytes: JSON.stringify(options.manifest ?? VALID_MANIFEST),
      },
    },
  });
  const mod = defineModule({
    artifact,
    id: moduleIdSchema.parse(options.moduleName ?? "cloud"),
  });
  const store = new Modules({
    artifactOfContent: async (id) =>
      (await artifacts.getContent(id))?.artifactId ?? null,
  });
  await store.registerModule({ module: mod });
  const versions = createModuleVersions({ artifacts, store });
  const version = await versions.get({
    contentId: content.id,
    moduleId: mod.id,
  });
  if (version === null) {
    throw new Error("Expected version");
  }
  const installationId = installationIdSchema.parse(
    options.installationName ?? "cloud-inst-1"
  );
  const installation = await store.createInstallation({
    id: installationId,
    now: Date.parse("2026-11-28T00:00:00.000Z"),
    version,
  });
  return {
    artifact,
    artifacts,
    content,
    installation,
    installationId,
    mod,
    store,
    version,
    versions,
  };
}
