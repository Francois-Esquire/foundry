import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContainers } from "@foundry/sandbox/node";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { createFakeDriver } from "@foundry/sandbox/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { step, workflow } from "~/authoring/builder";
import { feed } from "~/authoring/feed";
import { agent, artifact, sandbox, workspace } from "~/authoring/resources";
import { run } from "~/authoring/run";
import { dispose, setDefaultRuntime, setHost } from "~/authoring/runtime";
import type { FeedEntrySnapshot } from "~/lib/feed/read";
import type { Reply } from "../helpers/echo";
import { startEngine, testEngine } from "../helpers/engine";
import { openFeed } from "../helpers/feed";
import { seedRepository } from "../helpers/repository";

const ASKED_PATTERN = /waiting for an answer/;

let root: string;
const engines: { dispose(): Promise<void> }[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "marbles-instances-"));
});

afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.dispose()));
  await dispose();
  await rm(root, { force: true, recursive: true });
});

function host(reply: Reply = ({ prompt }) => prompt) {
  const engine = testEngine({ print: () => undefined, reply, root });
  engines.push(engine);
  setHost(engine);
  return engine;
}

async function openEntry(
  read: () => Promise<FeedEntrySnapshot[]>,
  predicate: (entry: FeedEntrySnapshot) => boolean
) {
  const deadline = Date.now() + 3000;
  for (;;) {
    const entry = (await read()).find(predicate);
    if (entry || Date.now() > deadline) {
      return entry;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("an agent", () => {
  it("generates on the host's engine outside a run", async () => {
    host(() => "from the host");
    const designer = agent({ name: "designer", prompt: "Design." });
    const reply = await designer.generate("Sketch a logo.");
    expect(reply.text).toBe("from the host");
    expect(reply.usage.totalTokens).toBeGreaterThan(0);
  });

  it("uses a default runtime with no host", async () => {
    setDefaultRuntime(() => {
      const engine = testEngine({
        print: () => undefined,
        reply: () => "default",
        root,
      });
      return Promise.resolve(engine);
    });
    const designer = agent({ name: "designer", prompt: "Design." });
    expect((await designer.generate("Sketch.")).text).toBe("default");
  });

  it("streams at once, before the runtime is there", async () => {
    host(() => "streamed");
    const designer = agent({ name: "designer", prompt: "Design." });
    const turn = designer.stream("Sketch.");
    const events: string[] = [];
    for await (const event of turn) {
      events.push(event.type);
    }
    expect(await turn.text).toBe("streamed");
    expect(events.at(-1)).toBe("finish");
  });

  it("spreads to a plain definition that agents.session takes", async () => {
    const engine = host(() => "ok");
    const designer = agent({ name: "designer", prompt: "Design." });
    const copy = { ...designer };
    expect(Object.keys(copy)).not.toContain("generate");
    const session = await engine.agents.session(copy);
    expect((await session.generate("Sketch.")).text).toBe("ok");
  });

  it("in a body, is one turn that a replay returns without running it again", async () => {
    const prompts: string[] = [];
    const designer = agent({ name: "designer", prompt: "Design." });
    const reviewer = agent({ name: "reviewer", prompt: "Review." });
    const sessions: string[] = [];
    const sketch = step("sketch").do(async () => {
      const { text } = await designer.generate("Sketch a logo.");
      const session = await reviewer.session();
      sessions.push(session.ref.id);
      await run.ask.approval({ title: "Keep it?" });
      return text;
    });
    const store = openFeed(undefined, { id: "ws", root });
    const engine = await startEngine({
      artifacts: store.artifacts,
      askable: true,
      collect: [designer, reviewer, sketch],
      print: () => undefined,
      reply: ({ prompt }) => {
        prompts.push(prompt);
        return "a logo";
      },
      root,
    });
    engines.push(engine);
    const launched = await engine.launch<string>("sketch", {});
    const question = await openEntry(
      store.read,
      (entry) => entry.input?.status === "open"
    );
    if (!question) {
      throw new Error("expected an open approval");
    }
    await engine.answer(question.id, { choice: "approve" });
    await expect(launched.result).resolves.toBe("a logo");
    expect(
      prompts.filter((prompt) => prompt.includes("Sketch a logo."))
    ).toHaveLength(1);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]).toBe(sessions[1]);
    await engine.stop();
  });
});

describe("a step or workflow", () => {
  it("runs a step no engine registered on the host's engine", async () => {
    host();
    const double = step("double")
      .input(z.object({ n: z.number() }))
      .do((input) => input.n * 2);
    await expect(run.invoke(double, { n: 2 })).resolves.toBe(4);
  });

  it("runs a workflow's tree", async () => {
    host();
    const one = step("one").do(() => 1);
    const sum = step("sum")
      .input(z.object({ a: z.number(), b: z.number() }))
      .do((input) => input.a + input.b);
    const pair = workflow("pair").parallel({ a: one, b: one }).next(sum);
    await expect(run.invoke(pair)).resolves.toBe(2);
  });

  it("in a body, joins the run and is replayed from the ledger", async () => {
    let inner = 0;
    const count = step("count").do(() => {
      inner += 1;
      return "counted";
    });
    const outer = step("outer").do(async () => {
      const value = await run.invoke(count);
      await run.ask.approval({ title: "Go on?" });
      return value;
    });
    const store = openFeed(undefined, { id: "ws", root });
    const engine = await startEngine({
      artifacts: store.artifacts,
      askable: true,
      collect: [count, outer],
      print: () => undefined,
      root,
    });
    engines.push(engine);
    const launched = await engine.launch<string>("outer", {});
    const question = await openEntry(
      store.read,
      (entry) => entry.input?.status === "open"
    );
    if (!question) {
      throw new Error("expected an open approval");
    }
    await engine.answer(question.id, { choice: "approve" });
    await expect(launched.result).resolves.toBe("counted");
    expect(inner).toBe(1);
    await engine.stop();
  });

  it("says when a step asked a person with no one to answer", async () => {
    host();
    const asks = step("asks").do(() => run.ask.question({ title: "Name?" }));
    await expect(run.invoke(asks)).rejects.toThrow(ASKED_PATTERN);
  });
});

describe("a workspace, a sandbox, or an artifact", () => {
  it("a workspace is its handle, loaded on first use", async () => {
    const repo = await seedRepository();
    const engine = testEngine({ live: true, print: () => undefined, root });
    engines.push(engine);
    try {
      setHost(engine);
      const site = workspace({ path: repo });
      expect(site.root).toBe(repo);
      expect(site.git.root).toBe(repo);
      const files = await site.files();
      expect(files.map((file) => file.path)).toContain("README.md");
      const readme = files.find((file) => file.path === "README.md");
      expect(readme && (await site.read(readme.id))).toMatchObject({
        kind: "text",
      });
      expect(await site.git.status()).toMatchObject({ branch: "main" });
      expect(Object.keys({ ...site })).toEqual(["id", "kind", "path"]);
    } finally {
      await engine.dispose();
      await rm(repo, { force: true, recursive: true });
    }
  });

  it("a sandbox starts at its first exec and keeps one container until closed", async () => {
    const commands: string[][] = [];
    const containers = createContainers({
      driver: createFakeDriver({
        exec: (command) => {
          commands.push([...command]);
          return { exitCode: 0, stderr: "", stdout: "ok" };
        },
      }) as never,
      instanceLabel: "test",
      store: new MemoryContainerStore(),
    });
    const engine = testEngine({
      containers: () => Promise.resolve(containers),
      print: () => undefined,
      root: await realpath(root),
    });
    engines.push(engine);
    setHost(engine);
    const box = sandbox({ image: "docker.io/oven/bun:1-slim" });
    expect("files" in box).toBe(false);
    expect(Object.keys({ ...box })).not.toContain("exec");
    const seeded = sandbox({ files: { "main.py": "print(1)" } });
    expect("files" in seeded && seeded.files).toEqual({
      "main.py": "print(1)",
    });
    expect("filesystem" in seeded).toBe(false);
    await expect(box.exec(["bun", "test"])).resolves.toMatchObject({
      exitCode: 0,
      stdout: "ok",
    });
    await box.exec(["bun", "run", "build"]);
    expect(commands).toEqual([
      ["bun", "test"],
      ["bun", "run", "build"],
    ]);
    expect(await containers.list()).toHaveLength(1);
    await expect(box.filesystem.isDirectory("/workspace")).resolves.toBeTypeOf(
      "boolean"
    );
    expect(await containers.list()).toHaveLength(1);
    await box.close();
    await box.exec(["true"]);
    expect(await containers.list()).toHaveLength(2);
    await containers.shutdown();
  });

  it("an artifact adds a version per write, in a body or outside one", async () => {
    const report = artifact({ name: "Weekly", type: "text/markdown" });
    const weekly = step("weekly").do(() =>
      report.write({ "report.md": "# Two" })
    );
    const store = openFeed(undefined, { id: "ws", root });
    const engine = await startEngine({
      artifacts: store.artifacts,
      collect: [report, weekly],
      print: () => undefined,
      root,
    });
    engines.push(engine);
    setHost(engine);
    const first = await report.write({ "report.md": "# One" });
    const launched = await engine.launch<{ artifactId: string }>("weekly", {});
    const second = await launched.result;
    expect(second.artifactId).toBe(first.artifactId);
    expect(second).not.toEqual(first);
    await engine.stop();
  });
});

it("direct calls publish through their host engine and stop using it after disposal", async () => {
  const engine = host();
  const publish = step("direct-report").do(async () => {
    await feed.post({ title: "Direct result" });
    return run.id;
  });
  const id = await run.invoke(publish);
  expect((await engine.feed()).map((entry) => entry.run)).toEqual([id]);
  expect((await engine.runs()).map((entry) => entry.id)).toEqual([id]);
  await engine.dispose();
  setDefaultRuntime(() => Promise.resolve(testEngine({ root })));
  const next = await run.invoke(publish);
  expect(next).not.toBe(id);
});
