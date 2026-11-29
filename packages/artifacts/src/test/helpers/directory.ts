import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Artifacts, type EntryInputs } from "@foundry/artifacts";
import {
  type ArtifactFileSystemOptions,
  artifactFileSystem,
  blobFiles,
} from "@foundry/artifacts/node";
import { directory, Workspaces } from "@foundry/workspaces";
import { MemoryWorkspaceStore } from "@foundry/workspaces/store/memory";
import { onTestFinished } from "vitest";
import { openStore, type StoreKind } from "./stores";

export async function fixture(
  entries: EntryInputs = {},
  files = false,
  options: Omit<ArtifactFileSystemOptions, "artifacts" | "root"> = {},
  kind: StoreKind = "memory"
) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "artifact-directory-"))
  );
  const store = await openStore(kind);
  const artifacts = new Artifacts({
    store,
    ...(files ? { files: blobFiles(join(root, ".blobs")) } : {}),
  });
  const filesystem = artifactFileSystem({ artifacts, root, ...options });
  const catalog = new MemoryWorkspaceStore();
  const system = new Workspaces({ store: catalog }).extend(
    directory({ filesystem, source: "artifact" })
  );
  onTestFinished(async () => {
    await system.closeAll();
    await filesystem.close();
    await rm(root, { force: true, recursive: true });
  });
  const artifact = await artifacts.create({
    entries,
    name: "Fixture",
    type: "text/plain",
  });
  return {
    artifact,
    artifacts,
    catalog,
    filesystem,
    load: () => system.load({ artifactId: artifact.id }),
    root,
    store,
    system,
  };
}
