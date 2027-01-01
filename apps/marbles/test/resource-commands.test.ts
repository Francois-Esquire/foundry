import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Artifacts } from "@foundry/artifacts";
import { blobFiles } from "@foundry/artifacts/node";
import { SqliteArtifactStore } from "@foundry/artifacts/store/sqlite";
import { describe, expect, it } from "vitest";
import type { ResourceCommandContext } from "~/cli/resource-runner";
import {
  getResource,
  listResources,
  readArtifactFile,
} from "~/cli/resource-runner";
import { artifactBlobs } from "~/database/local-artifacts";
import { initializeDatabase } from "~/database/open";
import { ResourceView } from "~/database/resources";
import { databasePath } from "~/layout";
import { ResourceNotFoundError } from "~/lib/definitions/resources";
import { feedPublisher } from "~/lib/feed";
import { FEED_ENTRY_TYPE } from "~/lib/feed/entry";
import { feedReader } from "~/lib/feed/read";
import { readProcess } from "~/process/instance";
import { workspaceStorage } from "~/storage/workspace";
import { cliArgs } from "./helpers/cli";
import { testHome } from "./helpers/home";
import { touchWorkspace } from "./helpers/registry";
import { seedRuns } from "./helpers/stored-runs";

const RUN_LINE = /^rn-1 {2}guides {2}\[complete\]/;
const NOT_UTF8 = new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0x0a]);

async function machine() {
  const home = testHome({ providers: false });
  const root = await realpath(home.path);
  const { artifacts, rootDir: state } = home.layout;
  const one = workspaceStorage(state, mkdirAt(join(root, "one")));
  const two = workspaceStorage(state, mkdirAt(join(root, "two")));
  const elsewhere = mkdirAt(join(root, "elsewhere"));
  await touchWorkspace(state, one, null);
  await touchWorkspace(state, two, null);
  const stored = async <T>(
    work: (
      substrate: Artifacts,
      database: Awaited<ReturnType<typeof initializeDatabase>>["database"]
    ) => Promise<T>
  ): Promise<T> => {
    const opened = await initializeDatabase(databasePath(state));
    try {
      return await work(
        new Artifacts({
          files: blobFiles(artifactBlobs(artifacts, one.id)),
          store: new SqliteArtifactStore({
            database: opened.database,
            scope: one.id,
          }),
        }),
        opened.database
      );
    } finally {
      opened.close();
    }
  };
  const { feedId, notes } = await stored(async (substrate) => {
    const created = await substrate.create({
      entries: {
        "docs/guide.md": { bytes: "# Guide\n", mime: "text/markdown" },
        "logo.bin": { bytes: NOT_UTF8, mime: "application/octet-stream" },
        "notes.md": { bytes: "# Notes\n", mime: "text/markdown" },
      },
      name: "notes",
      type: "text/markdown",
    });
    const posted = await feedPublisher(substrate, {
      id: one.id,
      name: "one",
      root: one.root,
    }).publish(
      {
        body: "see the notes",
        key: "notes",
        kind: "result",
        media: [],
        title: "Notes are ready",
      },
      { definition: "guides", path: ["guides"], runId: "rn-1" }
    );
    return { feedId: posted, notes: created };
  });
  const feedTitles = () =>
    stored(async (substrate) =>
      (await feedReader(substrate)()).map((entry) => entry.title)
    );
  const artifactCount = () =>
    stored((_substrate, database) =>
      new ResourceView({ database }).count("artifact")
    );
  await seedRuns(state, one.id, [
    { createdAt: 1, id: "rn-1", owner: null, status: "complete" },
  ]);
  const context = (directory: string) => {
    const lines: string[] = [];
    const written: Uint8Array[] = [];
    const made: ResourceCommandContext = {
      directory,
      layout: home.layout,
      print: (line) => lines.push(line),
      write: (bytes) => written.push(bytes),
    };
    return { context: made, lines, written };
  };
  return {
    artifactCount,
    artifacts,
    context,
    elsewhere,
    feedId,
    feedTitles,
    home,
    notes,
    one,
    state,
    two,
  };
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

  it("keeps Feed posts out of the artifact list and count while the Feed and get by id still reach them", async () => {
    const { artifactCount, context, feedId, feedTitles, notes, one } =
      await machine();
    const listed = context(one.root);
    await listResources("artifact", { all: true }, listed.context);
    expect(listed.lines, "list").toEqual([
      expect.stringMatching(`^${notes.id}  notes  text/markdown  \\[`),
    ]);
    expect(await artifactCount(), "count").toBe(1);

    const got = context(one.root);
    await getResource("artifact", feedId, { all: false }, got.context);
    expect(got.lines, "get by id").toContain(`id: ${feedId}`);
    expect(got.lines, "get by id").toContain(`type: ${FEED_ENTRY_TYPE}`);
    expect(await feedTitles(), "feed").toEqual(["Notes are ready"]);
  });

  it("reads one artifact file as raw bytes or JSON and names the files when the path is missing", async () => {
    const { context, notes, one, two } = await machine();
    const text = context(one.root);
    await readArtifactFile(
      notes.id,
      "docs/guide.md",
      { all: false },
      text.context
    );
    expect(text.lines, "raw text").toEqual([]);
    expect(Buffer.concat(text.written).toString("utf8"), "raw text").toBe(
      "# Guide\n"
    );

    const binary = context(two.root);
    await readArtifactFile(
      notes.id,
      "logo.bin",
      { all: false, workspace: one.id },
      binary.context
    );
    expect(new Uint8Array(Buffer.concat(binary.written)), "raw binary").toEqual(
      NOT_UTF8
    );

    const json = context(two.root);
    const asJson = { ...json.context, json: true };
    await readArtifactFile(notes.id, "notes.md", { all: true }, asJson);
    await readArtifactFile(notes.id, "logo.bin", { all: true }, asJson);
    expect(json.written, "json").toEqual([]);
    expect(
      json.lines.map((line) => JSON.parse(line)),
      "json"
    ).toEqual([
      { content: "# Notes\n", id: notes.id, path: "notes.md" },
      {
        content: Buffer.from(NOT_UTF8).toString("base64"),
        encoding: "base64",
        id: notes.id,
        path: "logo.bin",
      },
    ]);

    await expect(
      readArtifactFile(
        notes.id,
        "docs/missing.md",
        { all: false },
        context(one.root).context
      )
    ).rejects.toThrow(
      `artifact "${notes.id}" has no file "docs/missing.md"; files: docs/guide.md, logo.bin, notes.md`
    );
    await expect(
      readArtifactFile(
        "artifact#missing",
        "notes.md",
        { all: false },
        context(one.root).context
      )
    ).rejects.toThrow('no artifact "artifact#missing"');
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
    const paths = ["docs/guide.md", "logo.bin", "notes.md"];
    expect(JSON.parse(got.stdout).files, "files carry no blob unasked").toEqual(
      paths.map((path) => ({ path }))
    );
    const withBlobs = marbles(
      one.root,
      "artifacts",
      "get",
      notes.id,
      "--include",
      "blobs",
      "--json"
    );
    expect(withBlobs.status, withBlobs.stderr).toBe(0);
    const blobbed: { blob: string; path: string }[] = JSON.parse(
      withBlobs.stdout
    ).files;
    expect(blobbed, "--include blobs adds each blob path").toEqual(
      paths.map((path) => ({ blob: expect.any(String), path }))
    );
    const listedBlobs = marbles(
      one.root,
      "artifacts",
      "get",
      notes.id,
      "--include",
      "blobs"
    );
    expect(listedBlobs.stdout, "plain get prints the blob beside").toContain(
      `files:\n${blobbed.map((entry) => `  ${entry.path}  ${entry.blob}`).join("\n")}`
    );
    const unknownInclude = marbles(
      one.root,
      "artifacts",
      "get",
      notes.id,
      "--include",
      "bytes"
    );
    expect(unknownInclude.status).toBe(1);
    expect(unknownInclude.stderr).toContain(
      'artifacts: --include takes blobs, not "bytes"'
    );

    const plain = marbles(
      two.root,
      "artifacts",
      "get",
      notes.id,
      "--workspace",
      one.id
    );
    expect(plain.stdout, "plain get lists the files --file can read").toContain(
      "files:\n  docs/guide.md\n  logo.bin\n  notes.md"
    );

    const file = spawnSync(
      "bun",
      cliArgs("artifacts", "get", notes.id, "--file", "logo.bin", "--all"),
      { cwd: two.root, env: home.env, input: "", timeout: 60_000 }
    );
    expect(file.status, file.stderr.toString()).toBe(0);
    expect(new Uint8Array(file.stdout), "piped bytes").toEqual(NOT_UTF8);
    const piped = marbles(
      one.root,
      "artifacts",
      "get",
      notes.id,
      "--file",
      "docs/guide.md"
    );
    expect(piped.stdout, "piped text").toBe("# Guide\n");
    const noFile = marbles(
      one.root,
      "artifacts",
      "get",
      notes.id,
      "--file",
      "nope.md"
    );
    expect(noFile.status).toBe(1);
    expect(noFile.stdout).toBe("");
    expect(noFile.stderr).toContain(
      'has no file "nope.md"; files: docs/guide.md, logo.bin, notes.md'
    );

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
