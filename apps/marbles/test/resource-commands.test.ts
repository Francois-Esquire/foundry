import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Artifacts } from "@foundry/artifacts";
import { blobFiles } from "@foundry/artifacts/node";
import { SqliteArtifactStore } from "@foundry/artifacts/store/sqlite";
import { describe, expect, it } from "vitest";
import type { ResourceCommandContext } from "~/cli/resource-runner";
import { getResource, listResources } from "~/cli/resource-runner";
import { artifactBlobs } from "~/database/local-artifacts";
import { initializeDatabase } from "~/database/open";
import { stateDatabase } from "~/layout";
import { ResourceNotFoundError } from "~/lib/definitions/resources";
import { readProcess } from "~/process/instance";
import { workspaceState } from "~/state/workspace";
import { cliArgs } from "./helpers/cli";
import { testHome } from "./helpers/home";
import { touchWorkspace } from "./helpers/registry";
import { seedRuns } from "./helpers/stored-runs";

const RUN_LINE = /^rn-1 {2}guides {2}\[complete\]/;

async function machine() {
  const home = testHome({ providers: false });
  const root = await realpath(home.path);
  const { artifacts, state } = home.layout;
  const one = workspaceState(state, mkdirAt(join(root, "one")));
  const two = workspaceState(state, mkdirAt(join(root, "two")));
  const elsewhere = mkdirAt(join(root, "elsewhere"));
  await touchWorkspace(state, one, null);
  await touchWorkspace(state, two, null);
  const opened = await initializeDatabase(stateDatabase(state));
  const notes = await new Artifacts({
    files: blobFiles(artifactBlobs(artifacts, one.id)),
    store: new SqliteArtifactStore({
      database: opened.database,
      scope: one.id,
    }),
  }).create({
    entries: {
      "docs/guide.md": { bytes: "# Guide\n", mime: "text/markdown" },
      "notes.md": { bytes: "# Notes\n", mime: "text/markdown" },
    },
    name: "notes",
    type: "text/markdown",
  });
  opened.close();
  await seedRuns(state, one.id, [
    { createdAt: 1, id: "rn-1", owner: null, status: "complete" },
  ]);
  const context = (directory: string) => {
    const lines: string[] = [];
    const made: ResourceCommandContext = {
      directory,
      layout: home.layout,
      print: (line) => lines.push(line),
    };
    return { context: made, lines };
  };
  return { artifacts, context, elsewhere, home, notes, one, state, two };
}

function mkdirAt(path: string): string {
  mkdirSync(path, { recursive: true });
  return path;
}

describe("the resource commands", { timeout: 60_000 }, () => {
  it("lists and gets resources for this workspace, by --workspace id or path, and with --all", async () => {
    const { context, elsewhere, notes, one, state, two } = await machine();
    const first = context(one.root);
    await listResources("artifact", { all: false }, first.context);
    expect(first.lines).toEqual([
      expect.stringMatching(`^${notes.id}  notes  text/markdown  \\[`),
    ]);
    const daemonPid = readProcess(state)?.pid;
    expect(daemonPid).toBeTypeOf("number");

    await listResources("run", { all: false }, first.context);
    expect(first.lines.at(-1)).toMatch(RUN_LINE);
    expect(readProcess(state)?.pid).toBe(daemonPid);

    const second = context(two.root);
    await listResources("artifact", { all: false }, second.context);
    await listResources("run", { all: false }, second.context);
    expect(second.lines).toEqual([]);

    await listResources(
      "artifact",
      { all: false, workspace: one.id },
      second.context
    );
    expect(second.lines).toEqual([
      expect.stringMatching(`^${notes.id}  notes  text/markdown  \\[`),
    ]);

    const byPath = context(two.root);
    await getResource(
      "artifact",
      notes.id,
      { all: false, workspace: one.root },
      byPath.context
    );
    expect(byPath.lines).toContain(`id: ${notes.id}`);
    expect(byPath.lines).toContain("name: notes");

    const allView = context(two.root);
    await listResources("artifact", { all: true }, allView.context);
    expect(allView.lines).toEqual([
      expect.stringMatching(` {2}from ${one.id}$`),
    ]);

    const outsideAll = context(elsewhere);
    await listResources("run", { all: true }, outsideAll.context);
    expect(outsideAll.lines).toEqual([
      expect.stringMatching(
        `^rn-1 {2}guides {2}\\[complete\\].* {2}from ${one.id}$`
      ),
    ]);
  });

  it("refuses unknown workspaces and missing resource ids", async () => {
    const { context, two } = await machine();
    await expect(
      listResources(
        "artifact",
        { all: false, workspace: "no-such-ws" },
        context(two.root).context
      )
    ).rejects.toThrow(ResourceNotFoundError);
    await expect(
      getResource(
        "artifact",
        "artifact#missing",
        { all: false },
        context(two.root).context
      )
    ).rejects.toThrow('no artifact "artifact#missing"');
  });
});

describe("the resource commands from the CLI", { timeout: 120_000 }, () => {
  it("lists and gets resources under each resource noun with --workspace, --all, and --json", async () => {
    const { elsewhere, home, notes, one, two } = await machine();
    await writeFile(
      join(one.root, "marbles.ts"),
      'import "@foundry.sh/marbles";\n'
    );
    const marbles = (cwd: string, ...args: string[]) =>
      spawnSync("bun", cliArgs(...args), {
        cwd,
        encoding: "utf8",
        env: home.env,
        input: "",
        timeout: 60_000,
      });

    const listed = marbles(one.root, "artifacts");
    expect(listed.status, listed.stderr).toBe(0);
    expect(listed.stdout).toContain(`${notes.id}  notes`);
    expect(marbles(two.root, "artifacts", "list", "--all").stdout).toContain(
      notes.id
    );
    expect(marbles(elsewhere, "runs", "--all").stdout).toContain("rn-1");
    expect(
      marbles(two.root, "artifacts", "list", "--workspace", one.id).stdout
    ).toContain(`${notes.id}  notes`);

    const got = marbles(
      two.root,
      "artifacts",
      "get",
      notes.id,
      "--workspace",
      one.id,
      "--json"
    );
    expect(got.status, got.stderr).toBe(0);
    expect(JSON.parse(got.stdout)).toMatchObject({
      id: notes.id,
      name: "notes",
      owner: one.id,
    });

    const runGot = marbles(one.root, "runs", "get", "rn-1");
    expect(runGot.status, runGot.stderr).toBe(0);
    expect(runGot.stdout).toContain("id: rn-1");
    expect(runGot.stdout).toContain("step: guides");

    const wsGot = marbles(one.root, "workspaces", "get", one.id, "--json");
    expect(wsGot.status, wsGot.stderr).toBe(0);
    expect(JSON.parse(wsGot.stdout)).toMatchObject({ id: one.id });

    const wsByName = marbles(elsewhere, "workspaces", "get", "one", "--json");
    expect(wsByName.status, wsByName.stderr).toBe(0);
    expect(JSON.parse(wsByName.stdout)).toMatchObject({ id: one.id });

    const missing = marbles(one.root, "runs", "get", "rn-missing");
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('no run "rn-missing"');

    for (const removed of ["share", "unshare", "relink"]) {
      const refused = marbles(
        one.root,
        removed,
        "artifact",
        notes.id,
        two.root
      );
      expect(refused.status, removed).toBe(1);
      expect(refused.stderr).toContain(`unknown command "${removed}"`);
    }
  });
});
