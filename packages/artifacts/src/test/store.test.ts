import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonArtifactStore } from "@foundry/artifacts/node";
import type { ArtifactStore } from "@foundry/artifacts/store";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { SqliteArtifactStore } from "@foundry/artifacts/store/sqlite";
import {
  describeArtifactStore,
  describeArtifacts,
} from "@foundry/artifacts/testing";
import { recordingStores } from "./helpers/recording";
import { libsqlDatabases } from "./helpers/sqlite";

const scratch = mkdtemp(join(tmpdir(), "artifacts-domain-"));

const place = async () => join(await scratch, crypto.randomUUID());

const sqliteInMemory = libsqlDatabases("memory");

const sqliteOnFile = libsqlDatabases("file");

function scopedStores(open: (scope: string) => ArtifactStore) {
  const scopes = new Map<string, ArtifactStore>();
  return (scope: string) => {
    const store = scopes.get(scope) ?? open(scope);
    scopes.set(scope, store);
    return store;
  };
}

describeArtifactStore(
  "In-memory",
  () => scopedStores(() => new MemoryArtifactStore()),
  { hooked: false }
);

describeArtifacts("In-memory", () => new MemoryArtifactStore());

for (const [location, databases] of [
  ["memory", sqliteInMemory],
  ["file", sqliteOnFile],
] as const) {
  describeArtifactStore(
    `SQLite on libSQL (${location})`,
    async () => {
      const database = await databases.open();
      return scopedStores(
        (scope) => new SqliteArtifactStore({ database, scope })
      );
    },
    {
      hooked: true,
      recording: async () => recordingStores(await databases.open()),
    }
  );
  describeArtifacts(
    `SQLite on libSQL (${location})`,
    async () =>
      new SqliteArtifactStore({ database: await databases.open(), scope: "s" })
  );
}

describeArtifactStore(
  "JSON",
  async () => {
    const directory = await place();
    return (scope: string) =>
      new JsonArtifactStore({ path: join(directory, scope, "records.json") });
  },
  { hooked: false }
);

describeArtifacts(
  "JSON",
  async () => new JsonArtifactStore({ path: join(await place(), "r.json") })
);
