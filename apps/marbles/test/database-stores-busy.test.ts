import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { WorkspaceId } from "@foundry/workspaces";
import { afterEach, expect, it } from "vitest";
import { DatabaseBusyError } from "~/database/busy";
import {
  initializeDatabase,
  type MarblesDatabase,
  openDatabase,
} from "~/database/open";
import { workspaceStores } from "~/database/stores";

const CLIENT = resolve("../../node_modules/@libsql/client/lib-esm/node.js");

interface WriteLockHolder {
  release(): Promise<void>;
}

async function holdWriteLock(
  file: string,
  spawned: ChildProcess[]
): Promise<WriteLockHolder> {
  const release = `${file}.release-write`;
  const script = `import { createClient } from ${JSON.stringify(CLIENT)};
import { existsSync } from "node:fs";
const client = createClient({ url: ${JSON.stringify(pathToFileURL(file).href)} });
const held = await client.transaction("write");
await held.execute("SELECT 1");
process.stdout.write("held\\n");
while (!existsSync(${JSON.stringify(release)})) await new Promise((done) => setTimeout(done, 5));
await held.rollback();
client.close();
`;
  const child = spawn("bun", ["-e", script], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  spawned.push(child);
  await new Promise<void>((ready, failed) => {
    child.stdout?.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("held")) {
        ready();
      }
    });
    child.once("exit", (code) => failed(new Error(`exited ${code}`)));
  });
  return {
    async release() {
      const exited = new Promise((done) => child.once("exit", done));
      writeFileSync(release, "");
      await exited;
    },
  };
}

const roots: string[] = [];
const children: ChildProcess[] = [];
const handles: MarblesDatabase[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    child.kill("SIGKILL");
  }
  for (const handle of handles.splice(0)) {
    handle.close();
  }
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

async function impatientHost(): Promise<{
  readonly file: string;
  readonly host: MarblesDatabase;
}> {
  const root = mkdtempSync(join(tmpdir(), "marbles-stores-busy-"));
  roots.push(root);
  const file = join(root, "marbles.db");
  (await initializeDatabase(file)).close();
  const host = await openDatabase(file, { busyTimeout: 50 });
  if (host === undefined) {
    throw new Error("the database was not made");
  }
  handles.push(host);
  return { file, host };
}

it("surfaces a lock held too long as a DatabaseBusyError from each store, and works once it is free", async () => {
  const { file, host } = await impatientHost();
  const stores = workspaceStores(host.database, "ws");
  const holder = await holdWriteLock(file, children);

  await expect(
    stores.workspaces.commit({ removeWorkspace: "gone" as WorkspaceId })
  ).rejects.toBeInstanceOf(DatabaseBusyError);
  await expect(
    stores.artifacts.transaction(() => Promise.resolve())
  ).rejects.toBeInstanceOf(DatabaseBusyError);
  await expect(
    stores.containers.commit({ deleteContainers: ["gone"] })
  ).rejects.toBeInstanceOf(DatabaseBusyError);

  await holder.release();
  await stores.containers.commit({ deleteContainers: ["gone"] });
  expect(await stores.containers.list()).toEqual([]);
});
