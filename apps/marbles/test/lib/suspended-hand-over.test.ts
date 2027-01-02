import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { thisProcess } from "@foundry/lib/node/process-identity";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { step } from "~/authoring/builder";
import { agent } from "~/authoring/resources";
import { run } from "~/authoring/run";
import type { Engine } from "~/lib/engine";
import { bindMock } from "../helpers/bindings";
import { startEngine } from "../helpers/engine";
import { openFeed } from "../helpers/feed";
import { storedRun } from "../helpers/stored-runs";

let root: string;
const engines: Engine[] = [];
const ACROSS = { timeout: 10_000 };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "marbles-hand-over-"));
});

afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.dispose()));
  await rm(root, { force: true, recursive: true });
});

function generation(
  options: Parameters<typeof startEngine>[0] = {}
): Promise<{ readonly engine: Engine; readonly lines: string[] }> {
  const lines: string[] = [];
  return startEngine({
    artifacts: openFeed(join(root, "feed"), { id: "ws", root }).artifacts,
    askable: true,
    dataDir: join(root, "state"),
    print: (line) => lines.push(line),
    root,
    ...options,
  }).then((engine) => {
    engines.push(engine);
    return { engine, lines };
  });
}

it("a retiring engine finishes its running run untouched, and the next engine answers its suspended run and finishes it", async () => {
  const state = join(root, "state");
  const linger = Promise.withResolvers<void>();
  let lingered = 0;
  const release = step("release").do(
    async () => (await run.ask.approval({ title: "Ship?" })).approved
  );
  const lingerStep = step("linger").do(async () => {
    lingered += 1;
    await linger.promise;
    return "lingered";
  });
  const old = await generation({
    collect: [release, lingerStep],
    pools: { default: 2 },
  });
  const suspended = await old.engine.launch<boolean>("release", {});
  suspended.result.catch(() => undefined);
  const running = await old.engine.launch<string>("linger", {});
  await vi.waitFor(
    async () =>
      expect((await storedRun(state, suspended.id))?.status).toBe("suspended"),
    ACROSS
  );
  const next = await generation({
    collect: [release, lingerStep],
    pools: { default: 2 },
  });
  const { ended } = await old.engine.retire(thisProcess());

  const question = (await next.engine.feed()).find(
    (entry) => entry.input?.status === "open"
  );
  if (!question) {
    throw new Error("expected the question to stay open");
  }
  await next.engine.answer(question.id, "approve");
  await vi.waitFor(
    async () =>
      expect((await storedRun(state, suspended.id))?.status).toBe("complete"),
    ACROSS
  );
  expect(next.lines).toContain(`[run] release taken up ${suspended.id}`);
  expect(old.lines.join("\n")).not.toContain("taken up");
  expect((await storedRun(state, running.id))?.status).toBe("running");

  linger.resolve();
  await expect(running.result).resolves.toBe("lingered");
  await ended;
  expect(lingered).toBe(1);
  await vi.waitFor(
    () =>
      expect(next.engine.executions.get(suspended.id)?.status).toBe("complete"),
    ACROSS
  );
});

it("a run paused on a retiring engine, resumed there, runs on the next one with the prompt it was resumed with", async () => {
  const state = join(root, "state");
  const sessions = new MemorySessionStore();
  const prompts: string[] = [];
  const reply = ({ prompt }: { readonly prompt: string }) => {
    prompts.push(prompt);
    return "ok";
  };
  const reviewer = agent({ prompt: "Review." });
  const sessionIds: string[] = [];
  const readyToPause = Promise.withResolvers<void>();
  const review = step("review").do(async () => {
    const session = await reviewer.session();
    sessionIds.push(session.ref.id);
    const answer = await session.generate("look at the tests");
    if (sessionIds.length === 1) {
      await new Promise((resolve) => {
        run.signal?.addEventListener("abort", resolve, { once: true });
        readyToPause.resolve();
      });
    }
    return answer.text;
  });
  const first = bindMock(reply, { root, sessions });
  const old = await generation({
    ...first.instances,
    collect: [reviewer, review],
  });
  const launched = await old.engine.launch<string>("review", {});
  launched.result.catch(() => undefined);
  await readyToPause.promise;
  expect(prompts).toHaveLength(1);
  expect(old.engine.pause(launched.id, "review", "hold")).toBe(true);
  await vi.waitFor(
    async () =>
      expect((await storedRun(state, launched.id))?.status).toBe("suspended"),
    ACROSS
  );
  const second = bindMock(reply, { root, sessions });
  const next = await generation({
    ...second.instances,
    collect: [reviewer, review],
  });
  await (await old.engine.retire(thisProcess())).ended;

  await old.engine.resume(launched.id, "review", "focus on flaky ones");
  expect(old.engine.executions.get(launched.id)?.status).not.toBe("running");
  await vi.waitFor(
    async () =>
      expect((await storedRun(state, launched.id))?.status).toBe("complete"),
    ACROSS
  );
  expect(next.lines).toContain(`[run] review taken up ${launched.id}`);
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain("focus on flaky ones\n\nlook at the tests");
  expect(sessionIds).toHaveLength(2);
  expect(sessionIds[1]).toBe(sessionIds[0]);
  await first.dispose();
  await second.dispose();
});

it("cancels a suspended run, and closes its question, from an engine that never ran it", async () => {
  const state = join(root, "state");
  const release = step("release").do(
    async () => (await run.ask.approval({ title: "Ship?" })).approved
  );
  const old = await generation({ collect: [release] });
  const launched = await old.engine.launch<boolean>("release", {});
  const outcome = launched.result.catch((error: unknown) => error);
  await vi.waitFor(
    async () =>
      expect((await storedRun(state, launched.id))?.status).toBe("suspended"),
    ACROSS
  );
  const next = await generation({ collect: [release] });

  const question = (await next.engine.feed()).find(
    (entry) => entry.input?.status === "open"
  );
  await next.engine.cancel(launched.id);
  await vi.waitFor(
    async () =>
      expect((await storedRun(state, launched.id))?.status).toBe("cancelled"),
    ACROSS
  );
  expect(
    (await next.engine.feed()).find((entry) => entry.id === question?.id)?.input
      ?.status
  ).toBe("cancelled");
  expect(await outcome).toBeInstanceOf(Error);
  await vi.waitFor(
    () =>
      expect(old.engine.executions.get(launched.id)?.status).toBe("cancelled"),
    ACROSS
  );
});
