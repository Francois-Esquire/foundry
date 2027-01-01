import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { lockHolder } from "@foundry/lib/node/file-lock";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  IncompatibleDatabaseError,
  MIGRATIONS,
  shippedMigrations,
} from "~/database/migrate";
import {
  initializeDatabase,
  openHostDatabase,
  readDatabase,
} from "~/database/open";
import { WorkspaceRegistry } from "~/database/workspaces";
import { databasePath, defaultWorkspacesDir } from "~/paths";
import { type Daemon, startDaemon } from "~/process/daemon";
import { recordSpawned } from "~/process/spawned";
import { acquireLock, DB_INIT_LOCK, PROCESS_LOCK } from "~/storage/locks";
import { isInsideDir, workspaceStorage } from "~/storage/workspace";
import { testHome } from "./helpers/home";
import { withProbeMigrationFolder } from "./helpers/migrations";
import { readWorkspace, recordWorkspace } from "./helpers/registry";

const SRC = resolve("src");
const daemons: Daemon[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(daemons.splice(0).map((daemon) => daemon.close()));
});

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "mlh-"));
}

const dbInitLock = (state: string) => join(state, "locks", DB_INIT_LOCK);
const processLock = (state: string) => join(state, "locks", PROCESS_LOCK);

function newerBuild(dir: string): string {
  return withProbeMigrationFolder(dir);
}

function journalLength(folder: string): number {
  if (folder === MIGRATIONS) {
    return shippedMigrations().length;
  }
  return (
    JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8")) as {
      entries: unknown[];
    }
  ).entries.length;
}

async function applied(
  state: string,
  folder: string = MIGRATIONS
): Promise<number> {
  const opened = await initializeDatabase(databasePath(state), {
    migrations: folder,
  });
  try {
    const [row] = await opened.database.values<[number]>(
      sql`SELECT count(*) FROM __drizzle_migrations`
    );
    return Number(row?.[0]);
  } finally {
    opened.close();
  }
}

async function current(state: string): Promise<void> {
  (await initializeDatabase(databasePath(state))).close();
}

describe("a program hosting a workspace itself", () => {
  it("records it on a state root no Marbles process ever ran on", async () => {
    const root = scratch();
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    writeFileSync(join(workspace, "marbles.ts"), "");
    const state = join(root, "state");
    const script = join(root, "host.ts");
    writeFileSync(
      script,
      `import { hostWorkspace } from ${JSON.stringify(join(SRC, "workspace/host.ts"))};
const host = await hostWorkspace({
  artifacts: ${JSON.stringify(join(root, "artifacts"))},
  marblesDir: ${JSON.stringify(state)},
  source: ${JSON.stringify(join(workspace, "marbles.ts"))},
});
await host.close();
`
    );
    const hosted = spawnSync("bun", ["--no-env-file", script], {
      cwd: root,
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(hosted.status, hosted.stderr).toBe(0);
    const { id } = workspaceStorage(state, workspace);
    expect(await readWorkspace(state, id)).toMatchObject({ hosted: false, id });
    expect(lockHolder(processLock(state))).toBeUndefined();
    expect(lockHolder(dbInitLock(state))).toBeUndefined();
  }, 60_000);

  it("migrates a database that is behind and releases locks/db-init", async () => {
    const state = join(scratch(), "state");
    await current(state);
    const next = newerBuild(scratch());
    const workspace = workspaceStorage(state, scratch());
    await recordWorkspace(state, workspace, null, { migrations: next });
    expect(await applied(state, next)).toBe(journalLength(next));
    const record = await readDatabase(
      databasePath(state),
      (database) =>
        new WorkspaceRegistry({
          acceptWorkspace: (workspaceId) =>
            isInsideDir(defaultWorkspacesDir(state), workspaceId),
          database,
        }).read(workspace.id),
      { migrations: next }
    );
    expect(record?.id).toBe(workspace.id);
    expect(lockHolder(processLock(state))).toBeUndefined();
    expect(lockHolder(dbInitLock(state))).toBeUndefined();
  });

  it("releases locks/db-init before returning and does not touch locks/process", async () => {
    const state = join(scratch(), "state");
    const workspace = workspaceStorage(state, scratch());
    const seen: { dbInit: number | undefined; process: number | undefined }[] =
      [];
    const { touch } = WorkspaceRegistry.prototype;
    vi.spyOn(WorkspaceRegistry.prototype, "touch").mockImplementation(function (
      this: WorkspaceRegistry,
      ...args
    ) {
      seen.push({
        dbInit: lockHolder(dbInitLock(state)),
        process: lockHolder(processLock(state)),
      });
      return touch.apply(this, args);
    });
    await recordWorkspace(state, workspace, null);
    expect((await readWorkspace(state, workspace.id))?.id).toBe(workspace.id);
    expect(seen).toEqual([{ dbInit: undefined, process: undefined }]);
    expect(lockHolder(processLock(state))).toBeUndefined();
    expect(lockHolder(dbInitLock(state))).toBeUndefined();
  });

  it("never migrates while a Marbles process holds the state root, while daemonOwned generations serialize under locks/db-init", async () => {
    const state = join(scratch(), "state");
    await current(state);
    const script = join(scratch(), "daemon-claim.ts");
    writeFileSync(
      script,
      `import { claimProcess } from ${JSON.stringify(join(SRC, "process/instance.ts"))};
claimProcess(${JSON.stringify(state)}, { host: "daemon" });
process.stdout.write("claimed\\n");
setInterval(() => undefined, 1000);
`
    );
    const daemon = spawn("bun", [script], { cwd: resolve(".") });
    recordSpawned(daemon.pid, false);
    try {
      await new Promise<void>((ready, failed) => {
        daemon.stdout?.on("data", (chunk: Buffer) => {
          if (chunk.toString().includes("claimed")) {
            ready();
          }
        });
        daemon.once("exit", (code) => failed(new Error(`exited ${code}`)));
      });
      const next = newerBuild(scratch());
      await expect(
        recordWorkspace(state, workspaceStorage(state, scratch()), null, {
          migrations: next,
          wait: 200,
        })
      ).rejects.toBeInstanceOf(IncompatibleDatabaseError);
      expect(await applied(state)).toBe(journalLength(MIGRATIONS));
      expect(lockHolder(processLock(state))).toBe(daemon.pid);
      expect(lockHolder(dbInitLock(state))).toBeUndefined();

      const generationDb = await openHostDatabase(state, {
        daemonOwned: true,
        migrations: next,
      });
      generationDb.close();
      expect(await applied(state, next)).toBe(journalLength(next));
      expect(lockHolder(processLock(state))).toBe(daemon.pid);
      expect(lockHolder(dbInitLock(state))).toBeUndefined();
    } finally {
      daemon.kill("SIGKILL");
    }
  });

  it("waits for another process holding locks/db-init and times out when it stays held", async () => {
    const state = join(scratch(), "state");
    const script = join(scratch(), "db-init-holder.ts");
    const release = join(scratch(), "release");
    writeFileSync(
      script,
      `import { existsSync } from "node:fs";
import { acquireLock, DB_INIT_LOCK } from ${JSON.stringify(join(SRC, "storage/locks.ts"))};
const lock = acquireLock(${JSON.stringify(state)}, DB_INIT_LOCK);
if (!("release" in lock)) {
  throw new Error("locks/db-init was not free");
}
process.stdout.write("held\\n");
while (!existsSync(${JSON.stringify(release)})) {
  await new Promise((settle) => setTimeout(settle, 20));
}
lock.release();
`
    );
    const holder = spawn("bun", [script], { cwd: resolve(".") });
    recordSpawned(holder.pid, false);
    try {
      await new Promise<void>((ready, failed) => {
        holder.stdout?.on("data", (chunk: Buffer) => {
          if (chunk.toString().includes("held")) {
            ready();
          }
        });
        holder.once("exit", (code) => failed(new Error(`exited ${code}`)));
      });
      await expect(
        recordWorkspace(state, workspaceStorage(state, scratch()), null, {
          wait: 150,
        })
      ).rejects.toBeInstanceOf(IncompatibleDatabaseError);
      const workspace = workspaceStorage(state, scratch());
      const recording = recordWorkspace(state, workspace, null, { wait: 5000 });
      await new Promise((settle) => setTimeout(settle, 150));
      writeFileSync(release, "");
      await recording;
      expect((await readWorkspace(state, workspace.id))?.id).toBe(workspace.id);
      expect(lockHolder(dbInitLock(state))).toBeUndefined();
    } finally {
      holder.kill("SIGKILL");
    }
  });

  it("starts beside another host, both recorded and the database migrated once", async () => {
    const root = scratch();
    const state = join(root, "state");
    const go = join(root, "go");
    const hosts = ["a", "b"].map((name) => {
      const workspace = join(root, name);
      mkdirSync(workspace);
      const script = join(root, `${name}.ts`);
      writeFileSync(
        script,
        `import { existsSync } from "node:fs";
import { recordWorkspace } from ${JSON.stringify(resolve("test/helpers/registry.ts"))};
import { workspaceStorage } from ${JSON.stringify(join(SRC, "storage/workspace.ts"))};
process.stdout.write("ready\\n");
while (!existsSync(${JSON.stringify(go)})) {
  await new Promise((settle) => setTimeout(settle, 5));
}
const state = ${JSON.stringify(state)};
await recordWorkspace(state, workspaceStorage(state, ${JSON.stringify(workspace)}), null);
`
      );
      const child = spawn("bun", [script], {
        cwd: resolve("."),
        stdio: ["ignore", "pipe", "pipe"],
      });
      recordSpawned(child.pid, false);
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      return {
        exited: new Promise<{ code: number | null; stderr: string }>((settle) =>
          child.once("exit", (code) => settle({ code, stderr }))
        ),
        ready: new Promise<void>((ready) => {
          child.stdout?.on("data", (chunk: Buffer) => {
            if (chunk.toString().includes("ready")) {
              ready();
            }
          });
        }),
        workspace,
      };
    });
    await Promise.all(hosts.map((host) => host.ready));
    writeFileSync(go, "");
    for (const { code, stderr } of await Promise.all(
      hosts.map((host) => host.exited)
    )) {
      expect(code, stderr).toBe(0);
    }
    for (const host of hosts) {
      const { id } = workspaceStorage(state, host.workspace);
      expect((await readWorkspace(state, id))?.id).toBe(id);
    }
    expect(await applied(state)).toBe(journalLength(MIGRATIONS));
    expect(lockHolder(processLock(state))).toBeUndefined();
    expect(lockHolder(dbInitLock(state))).toBeUndefined();
  }, 60_000);

  it("records beside a Marbles process in its own process without taking its claim", async () => {
    const machine = testHome({ providers: false }).layout;
    const daemon = await startDaemon({ layout: machine });
    daemons.push(daemon);
    const workspace = workspaceStorage(machine.workspacesDir, scratch());
    await recordWorkspace(machine.marblesDir, workspace, null);
    expect((await readWorkspace(machine.marblesDir, workspace.id))?.id).toBe(
      workspace.id
    );
    expect(lockHolder(processLock(machine.marblesDir))).toBe(process.pid);
  });

  it("never bypasses locks/db-init within the same process and serializes concurrent opens per root", async () => {
    const state = join(scratch(), "state");
    const held = acquireLock(state, DB_INIT_LOCK);
    if (!("release" in held)) {
      throw new Error("expected locks/db-init to be free");
    }
    try {
      await expect(
        openHostDatabase(state, { wait: 150 })
      ).rejects.toBeInstanceOf(IncompatibleDatabaseError);
    } finally {
      held.release();
    }

    const opened = await Promise.all([
      openHostDatabase(state),
      openHostDatabase(state),
      openHostDatabase(state),
    ]);
    try {
      expect(opened).toHaveLength(3);
      expect(await applied(state)).toBe(journalLength(MIGRATIONS));
      expect(lockHolder(dbInitLock(state))).toBeUndefined();
    } finally {
      for (const db of opened) {
        db.close();
      }
    }
  });
});
