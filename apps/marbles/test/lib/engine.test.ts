import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { step, workflow } from "~/authoring/builder";
import { feed } from "~/authoring/feed";
import { agent } from "~/authoring/resources";
import { run } from "~/authoring/run";
import type { FeedEntrySnapshot } from "~/lib/feed/read";
import { inTurn } from "~/lib/shared/in-turn";
import { bindMock } from "../helpers/bindings";
import { startEngine } from "../helpers/engine";
import { openFeed } from "../helpers/feed";
import { storedRun } from "../helpers/stored-runs";

const NOT_PAUSED_PATTERN = /is not paused/;
const CANCELLED_PATTERN = /cancelled/;

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "marbles-lib2-engine-"));
});

afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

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

describe("lib2 through the engine", () => {
  it("suspends on an approval, resumes on the answer, and settles the run scope", async () => {
    const release = step("release").do(async () => {
      await feed.post({ milestone: true, title: "Ready to release" });
      const { approved, note } = await run.ask.approval({
        body: "Ship v2?",
        title: "Release v2",
      });
      await feed.post({
        caption: approved ? "shipped" : "held",
        title: "Outcome",
      });
      return { approved, note, run: run.id };
    });
    const store = openFeed(undefined, { id: "ws", root });
    const engine = await startEngine({
      artifacts: store.artifacts,
      askable: true,
      collect: [release],
      print: () => undefined,
      root,
    });

    const launched = await engine.launch<{
      approved: boolean;
      note?: string;
      run: string;
    }>("release", {});
    const question = await openEntry(
      store.read,
      (entry) => entry.input?.status === "open"
    );
    expect(question).toMatchObject({
      input: {
        choices: ["approve", "reject"],
        mode: "approval",
        status: "open",
      },
      kind: "input",
      run: launched.id,
      step: "release",
      title: "Release v2",
    });
    expect(engine.scopes.has(launched.id)).toBe(true);
    if (!question) {
      throw new Error("expected an open approval");
    }

    await engine.answer(question.id, {
      choice: "approve",
      note: "after the docs land",
    });
    await expect(launched.result).resolves.toEqual({
      approved: true,
      note: "after the docs land",
      run: launched.id,
    });
    expect(engine.scopes.has(launched.id)).toBe(false);

    const entries = await store.read();
    expect(entries.map((entry) => [entry.kind, entry.title]).sort()).toEqual([
      ["input", "Release v2"],
      ["milestone", "Ready to release"],
      ["result", "Outcome"],
    ]);
    expect(entries.find((entry) => entry.kind === "input")?.input).toEqual({
      answer: "approve",
      choices: ["approve", "reject"],
      mode: "approval",
      note: "after the docs land",
      revision: 0,
      status: "answered",
      suspensionId: question.input?.suspensionId,
    });
    await engine.stop();
  });

  it("a run suspended on an approval survives a restart and replays with its ledger", async () => {
    const state = join(root, "state");
    const feedRoot = join(root, "feed");
    const sessions = new MemorySessionStore();
    const reviewer = agent({ prompt: "Review." });
    const bodies: number[] = [];
    const define = () =>
      step("release").do(async () => {
        bodies.push(run.session?.id.length ?? 0);
        const session = await agent.session(reviewer);
        const { approved } = await run.ask.approval({ title: "Release v2" });
        await feed.post({
          caption: JSON.stringify({
            approved,
            runSession: run.session?.id,
            session: session.ref.id,
          }),
          title: "Outcome",
        });
        return approved;
      });

    const firstRelease = define();
    const first = bindMock(() => "ok", { root, sessions });
    const feedOne = openFeed(feedRoot, { id: "ws", root });
    const one = await startEngine({
      ...first.instances,
      artifacts: feedOne.artifacts,
      askable: true,
      collect: [reviewer, firstRelease],
      dataDir: state,
      print: () => undefined,
      root,
    });
    const launched = await one.launch<boolean>("release", {});
    launched.result.catch(() => undefined);
    const question = await openEntry(
      feedOne.read,
      (entry) => entry.input?.status === "open"
    );
    if (!question) {
      throw new Error("expected an open approval");
    }
    const scope = one.scopes.get(launched.id);
    const recordedSession = scope?.ledger.toJSON();
    const runSession = scope?.session.id;
    const sessionEntries = Object.entries(recordedSession ?? {}).filter(
      ([key]) => key.includes("|agents.session|")
    );
    expect(sessionEntries).toHaveLength(1);
    await vi.waitFor(async () =>
      expect(await storedRun(state, launched.id)).toMatchObject({
        status: "suspended",
        suspensions: ["pending"],
      })
    );
    await one.stop();
    await first.dispose();
    expect(await storedRun(state, launched.id)).toMatchObject({
      recorded: {
        ledger: recordedSession,
        literals: { release: {} },
        session: runSession,
      },
      status: "suspended",
    });
    expect((await feedOne.read())[0]?.input?.status).toBe("open");

    const secondRelease = define();
    const second = bindMock(() => "ok", { root, sessions });
    const feedTwo = openFeed(feedRoot, { id: "ws", root });
    const lines: string[] = [];
    const two = await startEngine({
      ...second.instances,
      artifacts: feedTwo.artifacts,
      askable: true,
      collect: [reviewer, secondRelease],
      dataDir: state,
      print: (line) => lines.push(line),
      root,
    });
    const stillOpen = (await feedTwo.read()).find(
      (entry) => entry.id === question.id
    );
    expect(stillOpen?.input?.status).toBe("open");
    await two.answer(question.id, "approve");
    const outcome = await openEntry(
      feedTwo.read,
      (entry) => entry.title === "Outcome"
    );
    expect(JSON.parse(outcome?.body.split("\n").at(-2) ?? "{}")).toEqual({
      approved: true,
      runSession,
      session: (sessionEntries[0]?.[1] as { id: string } | undefined)?.id,
    });
    const done = await openEntry(
      async () =>
        (await two.runs()).map((entry) => ({ status: entry.status })) as never,
      (entry) => (entry as unknown as { status: string }).status === "complete"
    );
    expect(done).toBeDefined();
    expect(lines).toContain(`[run] release taken up ${launched.id}`);
    expect(bodies).toHaveLength(2);
    expect(two.scopes.has(launched.id)).toBe(false);
    expect((await storedRun(state, launched.id))?.status).toBe("complete");
    await two.stop();
    await second.dispose();
  });

  it("a quit that cancels running work keeps a suspended run for the next process", async () => {
    const state = join(root, "state");
    const feedRoot = join(root, "feed");
    let held: (() => void) | undefined;
    const define = () => [
      step("release").do(async () => {
        const { approved } = await run.ask.approval({ title: "Release v2" });
        return approved;
      }),
      step("linger").do(
        () =>
          new Promise<void>((resolve, reject) => {
            held = resolve;
            const { signal } = run;
            signal?.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          })
      ),
    ];

    const first = bindMock(() => "ok", { root });
    const feedOne = openFeed(feedRoot, { id: "ws", root });
    const one = await startEngine({
      ...first.instances,
      artifacts: feedOne.artifacts,
      askable: true,
      collect: define(),
      dataDir: state,
      print: () => undefined,
      root,
    });
    const suspended = await one.launch<boolean>("release", {});
    suspended.result.catch(() => undefined);
    const running = await one.launch<void>("linger", {});
    const lingered = running.result.catch((error: unknown) => error);
    const question = await openEntry(
      feedOne.read,
      (entry) => entry.input?.status === "open"
    );
    if (!question) {
      throw new Error("expected an open approval");
    }
    await one.stop({ cancel: true });
    await first.dispose();
    expect(held).toBeDefined();
    expect(await lingered).toBeInstanceOf(Error);
    expect((await storedRun(state, running.id))?.status).toBe("cancelled");
    expect((await storedRun(state, suspended.id))?.status).toBe("suspended");
    expect(
      (await feedOne.read()).find((entry) => entry.id === question.id)?.input
        ?.status
    ).toBe("open");

    const second = bindMock(() => "ok", { root });
    const feedTwo = openFeed(feedRoot, { id: "ws", root });
    const lines: string[] = [];
    const two = await startEngine({
      ...second.instances,
      artifacts: feedTwo.artifacts,
      askable: true,
      collect: define(),
      dataDir: state,
      print: (line) => lines.push(line),
      root,
    });
    await two.answer(question.id, "reject");
    const done = await openEntry(
      async () =>
        (await two.runs()).map((entry) => ({
          id: entry.id,
          status: entry.status,
        })) as never,
      (entry) => {
        const item = entry as unknown as { id: string; status: string };
        return item.id === suspended.id && item.status === "complete";
      }
    );
    expect(done).toBeDefined();
    expect(lines).toContain(`[run] release taken up ${suspended.id}`);
    expect(lines.join("\n")).not.toContain(running.id);
    await two.stop();
    await second.dispose();
  });

  it("leaves a suspended run and its question alone when this process cannot answer or the step is gone", async () => {
    const state = join(root, "state");
    const feedRoot = join(root, "feed");
    const release = step("release").do(
      async () => (await run.ask.approval({ title: "Go?" })).approved
    );
    const feedOne = openFeed(feedRoot, { id: "ws", root });
    const one = await startEngine({
      artifacts: feedOne.artifacts,
      askable: true,
      collect: [release],
      dataDir: state,
      print: () => undefined,
      root,
    });
    const launched = await one.launch<boolean>("release", {});
    launched.result.catch(() => undefined);
    const question = await openEntry(
      feedOne.read,
      (entry) => entry.input?.status === "open"
    );
    await one.stop();
    const untouched = async () => {
      expect((await storedRun(state, launched.id))?.status).toBe("suspended");
      expect(
        (await openFeed(feedRoot, { id: "ws", root }).read()).find(
          (entry) => entry.id === question?.id
        )?.input?.status
      ).toBe("open");
    };

    const quiet = await startEngine({
      artifacts: openFeed(feedRoot, { id: "ws", root }).artifacts,
      collect: [
        step("release").do(
          async () => (await run.ask.approval({ title: "Go?" })).approved
        ),
      ],
      dataDir: state,
      print: () => undefined,
      root,
    });
    await quiet.stop();
    await untouched();

    const later = await startEngine({
      artifacts: openFeed(feedRoot, { id: "ws", root }).artifacts,
      askable: true,
      collect: [
        step("ship").do(
          async () => (await run.ask.approval({ title: "Go?" })).approved
        ),
      ],
      dataDir: state,
      print: () => undefined,
      root,
    });
    await later.stop();
    await untouched();
  });

  it("pauses a running step and resumes it with a prompt on the recorded session", async () => {
    const prompts: string[] = [];
    const mock = bindMock(
      ({ prompt }) => {
        prompts.push(prompt);
        return "ok";
      },
      { root }
    );
    const reviewer = agent({ prompt: "Review." });
    let release: () => void = () => undefined;
    let gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const attempts: string[] = [];
    const review = step("review").do(async () => {
      const session = await agent.session(reviewer);
      attempts.push(session.ref.id);
      const reply = await session.generate("look at the tests");
      run.stream.write("waiting\n");
      const { signal } = run;
      await Promise.race([
        gate,
        new Promise((_, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        }),
      ]);
      return reply.text;
    });
    const engine = await startEngine({
      ...mock.instances,
      collect: [reviewer, review],
      print: () => undefined,
      root,
    });
    const launched = await engine.launch<string>("review", {});
    const status = async (wanted: string) =>
      openEntry(
        async () =>
          (await engine.runs())
            .filter((entry) => entry.id === launched.id)
            .map((entry) => ({ status: entry.status })) as never,
        (entry) => (entry as unknown as { status: string }).status === wanted
      );
    await openEntry(
      async () => (attempts.length > 0 ? [{}] : []) as never,
      () => true
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(engine.pause(launched.id, "review", "hold")).toBe(true);
    expect(await status("suspended")).toBeDefined();
    expect(engine.pause(launched.id, "review")).toBe(false);

    gate = Promise.resolve();
    release();
    await engine.resume(launched.id, "review", "focus on flaky ones");
    await expect(launched.result).resolves.toBe("ok");
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toBe(attempts[1]);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("focus on flaky ones\n\nlook at the tests");
    await expect(engine.resume(launched.id, "review", "again")).rejects.toThrow(
      NOT_PAUSED_PATTERN
    );
    await engine.stop();
    await mock.dispose();
  });

  it("pausing a workflow root suspends its running child, and nothing runs after the cut turn", async () => {
    const mock = bindMock(
      ({ prompt }) => `reply to ${prompt.split("\n").at(-1) ?? ""}`,
      { hold: ({ prompt }) => prompt.endsWith("count slowly"), root }
    );
    const reviewer = agent({ prompt: "Review." });
    const after: string[] = [];
    let turns = 0;
    let stop: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      stop = resolve;
    });
    const child = step("child").do(async () => {
      const session = await agent.session(reviewer);
      turns += 1;
      const turn = session.generate(turns === 1 ? "count slowly" : "again");
      if (turns === 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        stop?.();
      }
      const reply = await turn;
      after.push(run.signal?.aborted ? "ran while aborted" : "ran");
      return reply.text;
    });
    const parent = step("parent")
      .input(z.object({ text: z.string() }))
      .do((input) => input.text.toUpperCase());
    const flow = workflow("flow").parallel({ text: child }).next(parent);
    const engine = await startEngine({
      ...mock.instances,
      collect: [reviewer, child, parent, flow],
      print: () => undefined,
      root,
    });
    const launched = await engine.launch<string>("flow", {});
    await started;
    expect(engine.pause(launched.id, "flow", "hold")).toBe(true);
    const suspended = await openEntry(
      async () =>
        (await engine.runs())
          .filter(
            (entry) => entry.id === launched.id && entry.status === "suspended"
          )
          .map(() => ({})) as never,
      () => true
    );
    expect(suspended).toBeDefined();
    expect(after).toEqual([]);
    await engine.resume(launched.id, "flow");
    await expect(launched.result).resolves.toBe("REPLY TO AGAIN");
    expect(after).toEqual(["ran"]);
    expect(turns).toBe(2);
    await engine.stop();
    await mock.dispose();
  });

  it("commits the answer before the run goes on", async () => {
    const state = join(root, "state");
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gated = step("gated").do(async () => {
      const { approved } = await run.ask.approval({ title: "Go?" });
      const { signal } = run;
      await Promise.race([
        gate,
        new Promise((_, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        }),
      ]);
      return approved;
    });
    const store = openFeed(undefined, { id: "ws", root });
    const engine = await startEngine({
      artifacts: store.artifacts,
      askable: true,
      collect: [gated],
      dataDir: state,
      print: () => undefined,
      root,
    });
    const launched = await engine.launch<boolean>("gated", {});
    const question = await openEntry(
      store.read,
      (entry) => entry.input?.status === "open"
    );
    if (!question) {
      throw new Error("expected an open approval");
    }
    const read = async () => {
      const stored = await storedRun(state, launched.id);
      if (stored === undefined) {
        throw new Error("the run is not stored");
      }
      return stored;
    };
    expect((await read()).status).toBe("suspended");
    await engine.answer(question.id, "approve");
    await vi.waitFor(async () =>
      expect((await read()).status).not.toBe("suspended")
    );
    expect((await read()).suspensions).toEqual(["resolved"]);
    release?.();
    await expect(launched.result).resolves.toBe(true);
    expect((await read()).status).toBe("complete");
    await engine.stop();
  });

  it("a recovered step runs with the input it was locked with, not a rebuilt one", async () => {
    const state = join(root, "state");
    const feedRoot = join(root, "feed");
    let seed = 1;
    const define = () => {
      const tally = step("tally")
        .input(z.object({ n: z.number() }))
        .do(async (input) => {
          await run.ask.approval({ title: "Count?" });
          return input.n;
        });
      return [tally, workflow("counting").next(tally.with({ n: seed }))];
    };
    const one = await startEngine({
      artifacts: openFeed(feedRoot, { id: "ws", root }).artifacts,
      askable: true,
      collect: define(),
      dataDir: state,
      print: () => undefined,
      root,
    });
    const launched = await one.launch<number>("counting", {});
    launched.result.catch(() => undefined);
    const store = openFeed(feedRoot, { id: "ws", root });
    const question = await openEntry(
      store.read,
      (entry) => entry.input?.status === "open"
    );
    await one.stop();
    expect((await storedRun(state, launched.id))?.recorded.literals).toEqual({
      counting: { n: 1 },
    });

    seed = 2;
    const rebound = bindMock(() => "ok", { root });
    const two = await startEngine({
      ...rebound.instances,
      artifacts: openFeed(feedRoot, { id: "ws", root }).artifacts,
      askable: true,
      collect: define(),
      dataDir: state,
      print: () => undefined,
      root,
    });
    if (!question) {
      throw new Error("expected an open approval");
    }
    await two.answer(question.id, "approve");
    const done = await openEntry(
      async () =>
        (await two.runs())
          .filter(
            (entry) => entry.id === launched.id && entry.status === "complete"
          )
          .map((entry) => ({ output: entry.output })) as never,
      () => true
    );
    expect((done as unknown as { output: number }).output).toBe(1);
    await two.stop();
    await rebound.dispose();
  });

  it("cancelling a suspended run closes its question", async () => {
    const release = step("release").do(
      async () => (await run.ask.approval({ title: "Go?" })).approved
    );
    const store = openFeed(undefined, { id: "ws", root });
    const engine = await startEngine({
      artifacts: store.artifacts,
      askable: true,
      collect: [release],
      print: () => undefined,
      root,
    });
    const launched = await engine.launch<boolean>("release", {});
    const question = await openEntry(
      store.read,
      (entry) => entry.input?.status === "open"
    );
    if (!question) {
      throw new Error("expected an open approval");
    }
    await engine.cancel(launched.id);
    await expect(launched.result).rejects.toThrow(CANCELLED_PATTERN);
    const closed = await openEntry(
      store.read,
      (entry) => entry.id === question.id && entry.input?.status === "cancelled"
    );
    expect(closed).toBeDefined();
    await expect(engine.answer(question.id, "approve")).rejects.toThrow(
      "no longer waiting"
    );
    await engine.stop();
  });

  it("a launch with input the schema rejects fails at dispatch, parsing once", async () => {
    let parsed = 0;
    const typed = step("typed")
      .input(
        z.object({
          n: z.string().transform((value) => {
            parsed += 1;
            return Number(value);
          }),
        })
      )
      .do((input) => input.n);
    const engine = await startEngine({
      collect: [typed],
      print: () => undefined,
      root,
    });
    await expect(engine.launch("typed", { n: 3 })).rejects.toThrow(
      '"typed" input'
    );
    expect((await engine.runs()).length).toBe(0);
    await expect(engine.run<number>("typed", { n: "2" })).resolves.toBe(2);
    expect(parsed).toBe(1);
    await engine.stop();
  });

  it("cancels one run", async () => {
    const wait = step("wait").do(
      () =>
        new Promise((_, reject) => {
          const { signal } = run;
          signal?.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        })
    );
    const engine = await startEngine({
      collect: [wait],
      print: () => undefined,
      root,
    });
    const launched = await engine.launch("wait", {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    await engine.cancel(launched.id);
    await expect(launched.result).rejects.toThrow(CANCELLED_PATTERN);
    await engine.stop();
  });

  it("records a cancelled run as cancelled when its body rejects with its own error", async () => {
    const wait = step("wait").do(
      () =>
        new Promise((_, reject) => {
          run.signal?.addEventListener(
            "abort",
            () => reject(new Error("aborted inside")),
            { once: true }
          );
        })
    );
    const engine = await startEngine({
      collect: [wait],
      print: () => undefined,
      root,
    });
    const launched = await engine.launch("wait", {});
    const failure = launched.result.catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await engine.cancel(launched.id);
    const reason = String(await failure);
    expect(reason).toMatch(CANCELLED_PATTERN);
    expect(reason).not.toContain("aborted inside");
    expect(engine.executions.get(launched.id)?.status).toBe("cancelled");
    await engine.stop();
  });

  it("a parallel child that asks suspends the run and its sibling finishes", async () => {
    const sibling: string[] = [];
    const asks = step("asks").do(async () =>
      (await run.ask.approval({ title: "Go?" })).approved ? "yes" : "no"
    );
    const slow = step("slow").do(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      sibling.push(run.signal?.aborted ? "aborted" : "done");
      return "slow";
    });
    const both = step("both")
      .input(z.object({ a: z.string(), b: z.string() }))
      .do((input) => `${input.a}+${input.b}`);
    const pair = workflow("pair").parallel({ a: asks, b: slow }).next(both);
    const store = openFeed(undefined, { id: "ws", root });
    const engine = await startEngine({
      artifacts: store.artifacts,
      askable: true,
      collect: [asks, slow, both, pair],
      print: () => undefined,
      root,
    });
    const launched = await engine.launch<string>("pair", {});
    const question = await openEntry(
      store.read,
      (entry) => entry.input?.status === "open"
    );
    if (!question) {
      throw new Error("expected an open approval");
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(sibling).toEqual(["done"]);
    await engine.answer(question.id, "approve");
    await expect(launched.result).resolves.toBe("yes+slow");
    await engine.stop();
  });
});

describe("a result that is not JSON", () => {
  it("fails the run with where it stops being JSON, instead of hanging", async () => {
    const listing = step("listing").do(() => ({
      files: [{ path: "a.md", updatedAt: new Date() }],
    }));
    const engine = await startEngine({
      collect: [listing],
      print: () => undefined,
      root,
    });
    const launched = await engine.launch("listing", {});
    await expect(launched.result).rejects.toThrow(
      "files[0].updatedAt is a Date"
    );
    await engine.stop();
  }, 5000);
});

describe("inTurn sequencing", () => {
  const fails = (message: string) => () => Promise.reject(new Error(message));
  const passes = () => Promise.resolve();

  it("runs the second whatever the first did, and reports every failure", async () => {
    const ran: string[] = [];
    const second = () => {
      ran.push("second");
    };
    await inTurn(passes, second, "both failed");
    await expect(
      inTurn(fails("dispose"), second, "both failed")
    ).rejects.toThrow("dispose");
    await expect(inTurn(passes, fails("close"), "both failed")).rejects.toThrow(
      "close"
    );
    const both = await inTurn(
      fails("dispose"),
      fails("close"),
      "both failed"
    ).catch((error: unknown) => error);
    expect(both).toBeInstanceOf(AggregateError);
    expect(
      (both as AggregateError).errors.map((error: Error) => error.message)
    ).toEqual(["dispose", "close"]);
    expect(ran).toEqual(["second", "second"]);
  });
});
