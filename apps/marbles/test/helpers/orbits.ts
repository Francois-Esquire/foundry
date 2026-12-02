import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskEvent } from "@foundry/tasks";
import { Tasks } from "@foundry/tasks";
import { ChangeRecorder } from "~/database/changes";
import type { MarblesDatabase } from "~/database/open";
import { initializeDatabase } from "~/database/open";
import { DatabaseOrbits } from "~/database/orbits";
import { marblesPropagations } from "~/database/tables";
import { DatabaseWorkspaceRecords } from "~/database/tasks";
import { WorkspaceRegistry } from "~/database/workspaces";
import { NODE_OWNER_LIVENESS } from "~/host/liveness";
import { stateDatabase } from "~/layout";
import type { Engine } from "~/lib/engine";
import { retainedPropagations } from "~/lib/events/log";
import type { ObserveContext, Orbits } from "~/lib/events/orbit";
import { MemoryOrbits } from "~/lib/events/orbit";
import type { WorkspaceRecords } from "~/lib/events/records";
import { causingRun, MemoryWorkspaceRecords } from "~/lib/events/records";
import { insideState, workspaceState } from "~/state/workspace";
import { testEngine } from "./engine";

interface OrbitWorkspace {
  readonly engine: Engine;
  readonly id: string;
  readonly records: WorkspaceRecords;
  readonly root: string;
  readonly tasks: Tasks;
}

interface PropagationKeyRow {
  readonly originPosition: number;
  readonly originScope: string;
  readonly scope: string;
}

export interface OrbitWorld {
  close(): Promise<void>;
  createWorkspace(root: string): Promise<OrbitWorkspace>;
  readonly orbits: Orbits;
  propagationKeys(): Promise<readonly PropagationKeyRow[]>;
  scratchDir(prefix: string): string;
  readonly stateRoot?: string;
}

export interface ReceivedFact {
  readonly context: Omit<ObserveContext, "propagate">;
  readonly title: string;
}

export function firstTitle(event: TaskEvent): string {
  return event.tasks[0]?.after?.title ?? "";
}

export function snapshotContext(
  context: ObserveContext
): Omit<ObserveContext, "propagate"> {
  return {
    position: context.position,
    propagated: context.propagated,
    runId: context.runId,
    source: context.source,
    workspace: { ...context.workspace },
  };
}

export function makeDir(parent: string, ...segments: string[]): string {
  const target = join(parent, ...segments);
  mkdirSync(target, { recursive: true });
  return realpathSync(target);
}

export function writeOrbitModule(file: string, source: string): void {
  writeFileSync(file, source);
}

function createTempTracker(): {
  cleanup(): void;
  scratchDir(prefix: string): string;
} {
  const dirs: string[] = [];
  return {
    cleanup() {
      for (const dir of dirs.splice(0)) {
        rmSync(dir, { force: true, recursive: true });
      }
    },
    scratchDir(prefix: string): string {
      const dir = mkdtempSync(join(tmpdir(), prefix));
      dirs.push(dir);
      return realpathSync(dir);
    },
  };
}

function sortKeys(keys: readonly PropagationKeyRow[]): PropagationKeyRow[] {
  return [...keys].sort(
    (left, right) =>
      left.scope.localeCompare(right.scope) ||
      left.originScope.localeCompare(right.originScope) ||
      left.originPosition - right.originPosition
  );
}

export async function createDatabaseOrbitWorld(): Promise<OrbitWorld> {
  const temps = createTempTracker();
  const stateRoot = temps.scratchDir("marbles-orbits-state-");
  const opened: MarblesDatabase = await initializeDatabase(
    stateDatabase(stateRoot)
  );
  const registry = new WorkspaceRegistry({
    acceptWorkspace: (id) => insideState(stateRoot, id),
    database: opened.database,
  });
  const orbits = new DatabaseOrbits({
    acceptWorkspace: (id) => insideState(stateRoot, id),
    database: opened.database,
  });
  const engines: Engine[] = [];

  return {
    async close() {
      await Promise.all(engines.splice(0).map((engine) => engine.dispose()));
      opened.close();
      temps.cleanup();
    },
    async createWorkspace(root) {
      const ws = workspaceState(stateRoot, root);
      await registry.touch(ws, null, { hosted: true });
      const records = new DatabaseWorkspaceRecords({
        changes: new ChangeRecorder(ws.id, {
          causingRun: () => causingRun() ?? undefined,
        }),
        database: opened.database,
        liveness: NODE_OWNER_LIVENESS,
        scope: ws.id,
      });
      const engine = testEngine({
        orbits,
        print: () => undefined,
        records,
        root: ws.root,
        workspaceId: ws.id,
      });
      engines.push(engine);
      return {
        engine,
        id: ws.id,
        records,
        root: ws.root,
        tasks: new Tasks({ store: engine.taskStore }),
      };
    },
    orbits,
    async propagationKeys() {
      const rows = await opened.database.select().from(marblesPropagations);
      return sortKeys(
        rows.map((row) => ({
          originPosition: row.originPosition,
          originScope: row.originScope,
          scope: row.scope,
        }))
      );
    },
    scratchDir: temps.scratchDir,
    stateRoot,
  };
}

export function createMemoryOrbitWorld(): Promise<OrbitWorld> {
  const temps = createTempTracker();
  const orbits = new MemoryOrbits();
  const engines: Engine[] = [];
  const workspaces: {
    readonly id: string;
    readonly records: WorkspaceRecords;
  }[] = [];
  let counter = 0;

  return Promise.resolve({
    async close() {
      await Promise.all(engines.splice(0).map((engine) => engine.dispose()));
      temps.cleanup();
    },
    createWorkspace(root) {
      counter += 1;
      const id = `mem-ws-${String(counter)}`;
      const records = new MemoryWorkspaceRecords({ workspaceId: id });
      orbits.register({ id, root }, records.log);
      workspaces.push({ id, records });
      const engine = testEngine({
        orbits,
        print: () => undefined,
        records,
        root,
        workspaceId: id,
      });
      engines.push(engine);
      return Promise.resolve({
        engine,
        id,
        records,
        root,
        tasks: new Tasks({ store: engine.taskStore }),
      });
    },
    orbits,
    propagationKeys() {
      const keys = workspaces.flatMap(({ id, records }) =>
        retainedPropagations(records.log).map((entry) => ({
          originPosition: entry.originPosition,
          originScope: entry.originScope,
          scope: id,
        }))
      );
      return Promise.resolve(sortKeys(keys));
    },
    scratchDir: temps.scratchDir,
  });
}
