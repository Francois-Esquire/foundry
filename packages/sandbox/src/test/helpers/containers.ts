import { createContainers } from "@foundry/sandbox";
import type { ContainerStore } from "@foundry/sandbox/store";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { SqliteContainerStore } from "@foundry/sandbox/store/sqlite";
import { createFakeDriver, type FakeDriver } from "./fake-driver";
import type { LibsqlDatabases } from "./sqlite";

export function containerStores(
  memory: LibsqlDatabases,
  files: LibsqlDatabases
): [string, () => Promise<ContainerStore>][] {
  return [
    ["memory", () => Promise.resolve(new MemoryContainerStore())],
    [
      "SQLite in memory",
      async () =>
        new SqliteContainerStore({ database: await memory.open(), scope: "s" }),
    ],
    [
      "SQLite on a file",
      async () =>
        new SqliteContainerStore({ database: await files.open(), scope: "s" }),
    ],
  ];
}

export function engine(
  store: ContainerStore,
  runtime: FakeDriver = createFakeDriver(),
  extra: Partial<Parameters<typeof createContainers>[0]> = {}
) {
  return createContainers({
    driver: runtime,
    instanceLabel: "instance-a",
    store,
    ...extra,
  });
}

export function remaining(runtime: FakeDriver): string[] {
  return runtime.handles
    .filter((handle) => !handle.removed)
    .map((handle) => handle.id);
}

export function byName(runtime: FakeDriver, name: string) {
  return runtime.handles.find((handle) => handle.id === name);
}

export function relabel(
  runtime: FakeDriver,
  change: (
    name: string,
    labels: Record<string, string>
  ) => Record<string, string>
): void {
  const list = runtime.listResources?.bind(runtime);
  if (list === undefined) {
    throw new Error("expected listResources");
  }
  runtime.listResources = async (query) => {
    const listed = await list(query);
    return {
      ...listed,
      resources: listed.resources.map((resource) => ({
        ...resource,
        labels: change(resource.name, { ...resource.labels }),
      })),
    };
  };
}

export const text = (bytes: Uint8Array | undefined): string =>
  new TextDecoder().decode(bytes);
