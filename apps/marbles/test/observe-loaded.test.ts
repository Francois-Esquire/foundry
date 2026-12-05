import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { asc } from "drizzle-orm";
import { afterEach, expect, it } from "vitest";
import { readDatabase } from "~/database/open";
import { marblesChanges, marblesObservers } from "~/database/tables";
import { stateDatabase } from "~/layout";

const SRC = resolve("src");
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { force: true, recursive: true }))
  );
});

it("delivers a loaded module's observers of every word the events of a step's work, each with the run that made it, and names one by its export", async () => {
  const root = await mkdtemp(join(tmpdir(), "marbles-observe-loaded-"));
  roots.push(root);
  const dir = join(root, "ws");
  await mkdir(dir, { recursive: true });
  const seen = join(dir, "seen.log");
  const source = join(dir, "marbles.ts");
  await writeFile(
    source,
    `import { appendFileSync } from "node:fs";
import { agent, artifact, observe, run, sandbox, step, tasks, workflow, workspace } from "@foundry.sh/marbles";
const log = (line) => {
  appendFileSync(${JSON.stringify(seen)}, line + "\\n");
  globalThis.observed?.();
};
export const runEvents = observe(workflow, async function runEvents(event) {
  const view = await run.get(event.data.runId);
  log("runs " + event.type + " " + view?.name + " " + view?.status + " " + event.scope);
}, { types: ["run.completed"] });
export const artifactEvents = observe(artifact, function artifactEvents(event) {
  log("artifacts " + event.type + " " + event.scope);
}, { types: ["artifact.created"] });
export const taskEvents = observe(tasks, (event) => {
  log("tasks " + event.type + " " + event.scope);
});
export const sandboxEvents = observe(sandbox, () => undefined, { name: "sandboxEvents" });
export const workspaceEvents = observe(workspace, () => undefined, { name: "workspaceEvents" });
export const sessionEvents = observe(agent, () => undefined, { name: "sessionEvents" });
export const notes = artifact({ name: "notes", type: "text/markdown" });
export const write = step("write").do(async () => {
  await tasks.create({ title: "from a step" });
  await notes.write({ "a.md": "# A" });
  return run.id;
});
`
  );
  const state = join(root, "state");
  const script = join(root, "host.ts");
  await writeFile(
    script,
    `import { hostEngine, openWorkspace } from ${JSON.stringify(join(SRC, "workspace/open.ts"))};
import { openHostDatabase } from ${JSON.stringify(join(SRC, "database/open.ts"))};
const { promise: allObserved, resolve: observedAll } = Promise.withResolvers();
let observed = 0;
globalThis.observed = () => {
  observed += 1;
  if (observed === 3) observedAll();
};
const args = { artifacts: ${JSON.stringify(join(root, "artifacts"))}, config: ${JSON.stringify(source)}, state: ${JSON.stringify(state)} };
const opened = await openWorkspace(args, { print: () => undefined });
const database = await openHostDatabase(${JSON.stringify(state)});
const engine = await hostEngine(args, opened, { database, print: () => undefined });
await engine.start();
const runId = await engine.execute(opened.catalog.definitions.get("write"), {});
await allObserved;
await engine.dispose();
process.stdout.write(JSON.stringify({ runId, scope: engine.workspaceId }) + "\\n");
process.exit(0);
`
  );
  const output = execFileSync(process.execPath, [script], {
    cwd: resolve("."),
    encoding: "utf8",
    timeout: 60_000,
  });
  const { runId, scope } = JSON.parse(output.trim().split("\n").at(-1) ?? "{}");

  expect(readFileSync(seen, "utf8").trim().split("\n").sort()).toEqual([
    `artifacts artifact.created ${scope}`,
    `runs run.completed write complete ${scope}`,
    `tasks tasks.changed ${scope}`,
  ]);
  const stored = await readDatabase(stateDatabase(state), async (database) => ({
    changes: await database
      .select({
        runId: marblesChanges.runId,
        source: marblesChanges.source,
        type: marblesChanges.type,
      })
      .from(marblesChanges)
      .orderBy(asc(marblesChanges.position)),
    observers: await database
      .select({
        name: marblesObservers.name,
        source: marblesObservers.source,
      })
      .from(marblesObservers)
      .orderBy(asc(marblesObservers.name)),
  }));
  expect(stored?.observers).toEqual([
    { name: "artifactEvents", source: "artifacts" },
    { name: "runEvents", source: "runs" },
    { name: "sandboxEvents", source: "sandboxes" },
    { name: "sessionEvents", source: "sessions" },
    { name: "taskEvents", source: "tasks" },
    { name: "workspaceEvents", source: "workspaces" },
  ]);
  const made = (from: string, type: string) =>
    stored?.changes.find(
      (change) => change.source === from && change.type === type
    );
  expect(made("tasks", "tasks.changed")?.runId).toBe(runId);
  expect(made("artifacts", "artifact.created")?.runId).toBe(runId);
}, 120_000);
