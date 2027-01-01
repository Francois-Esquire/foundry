import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Artifacts } from "@foundry/artifacts";
import { blobFiles } from "@foundry/artifacts/node";
import { createContainers } from "@foundry/sandbox/node";
import { createFakeDriver } from "@foundry/sandbox/testing";
import { WorkspaceConflictError } from "@foundry/workspaces";
import { artifactBlobs } from "~/database/local-artifacts";
import { openDatabase } from "~/database/open";
import { workspaceStores } from "~/database/stores";
import { localWorkspaces } from "~/host/workspaces";
import { databasePath } from "~/layout";

const SCOPE = "ws";

const [rootDir, artifacts, name, count, roots, shared, go] =
  process.argv.slice(2);
if (
  rootDir === undefined ||
  artifacts === undefined ||
  name === undefined ||
  count === undefined ||
  roots === undefined ||
  shared === undefined ||
  go === undefined
) {
  throw new Error(
    "usage: bun store-writer.ts <rootDir> <artifacts> <name> <count> <roots> <shared> <go>"
  );
}
const opened = await openDatabase(databasePath(rootDir), {
  busyTimeout: 30_000,
});
if (opened === undefined) {
  throw new Error(`no Marbles database under ${rootDir}`);
}
const stores = workspaceStores(opened.database, SCOPE);
const manager = new Artifacts({
  files: blobFiles(artifactBlobs(artifacts, SCOPE)),
  store: stores.artifacts,
});
const containers = createContainers({
  driver: createFakeDriver(),
  instanceLabel: `store-writer-${name}`,
  store: stores.containers,
});
const catalogue = localWorkspaces({}, stores.workspaces);

async function loadSharedWorkspace(path: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await catalogue.load({ path });
      return;
    } catch (error) {
      if (!(error instanceof WorkspaceConflictError) || attempt >= 5) {
        throw error;
      }
      await new Promise((settle) => setTimeout(settle, 10 * (attempt + 1)));
    }
  }
}

process.stdout.write("ready\n");
while (!existsSync(go)) {
  await new Promise((settle) => setTimeout(settle, 5));
}
try {
  for (let index = 0; index < Number(count); index += 1) {
    const label = `${name}-${String(index)}`;
    await loadSharedWorkspace(shared);
    await manager.create({
      entries: {
        "a.txt": { bytes: new TextEncoder().encode(label), mime: "text/plain" },
      },
      name: label,
      type: "text/plain",
    });
    const container = await containers.start({
      mounts: [],
      workdir: "/workspace",
    });
    await container.close();
    const root = join(roots, label);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "own.txt"), label);
    await catalogue.load({ path: root });
  }
} finally {
  await containers.shutdown();
  await catalogue.closeAll();
  opened.close();
}
