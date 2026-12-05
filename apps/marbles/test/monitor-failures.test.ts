import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { monitor, run, step, workflow } from "@foundry.sh/marbles";
import { Catalog } from "@foundry.sh/marbles/lib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { rollSchedule } from "~/lib/schedule";
import type { Fetch, MonitorSpec } from "~/lib/schedule/monitor";
import { detector } from "~/lib/schedule/monitor";
import { NotStorableError } from "~/state/json";
import { triggerRows } from "~/tui/state/dashboard-rows";
import { hostWorkspace } from "~/workspace/host";

import { declared, startEngine } from "./helpers/engine";
import {
  createMonitorHarness,
  httpSpec,
  jsonReply,
  recorder,
  stubFetch,
} from "./helpers/monitor";
import { temporaryDirectory } from "./helpers/temporary";

const harness = createMonitorHarness();

afterEach(async () => {
  await harness.cleanup();
});

describe("monitor failure tracking and retries", () => {
  const fileSpec: MonitorSpec = { glob: "**/*.md", kind: "files" };

  it("a pending launch whose target is gone fails one tick, not every tick", async () => {
    const root = temporaryDirectory("marbles-mon-");
    const state = temporaryDirectory("marbles-mon-state-");
    writeFileSync(join(root, "guide.md"), "one\n");
    const watched = monitor("**/*.md").do(() => undefined);
    const collected = Catalog.collect([watched]);
    harness.hostIn(root, state);
    const [key] = [...collected.monitors.keys()] as [string];
    const schedule = declared(collected).schedules.get(key);
    if (!schedule) {
      throw new Error("expected the monitor's schedule");
    }
    await harness.hosted.triggers.saveMonitorState(key, {
      observed: {},
      pending: { input: null, workflow: "gone" },
    });
    const engine = await startEngine({
      ...harness.hosted,
      catalog: collected,
      print: () => undefined,
    });
    try {
      await expect(
        rollSchedule(engine, schedule, { print: () => undefined })
      ).rejects.toThrow();
      const afterFailure = await harness.hosted.triggers.monitorState(key);
      expect(afterFailure?.pending).toBeUndefined();
      expect(afterFailure?.failure).toMatchObject({
        count: 1,
        stage: "launch",
      });
      expect(afterFailure?.failure?.error).toContain("gone");
      await expect(
        rollSchedule(engine, schedule, { print: () => undefined })
      ).resolves.toEqual({ value: { changed: true } });
      expect(
        (await harness.hosted.triggers.monitorState(key))?.failure
      ).toBeUndefined();
    } finally {
      await engine.stop();
    }
  });

  it("a launch whose start fails for now stays pending and goes out next tick", async () => {
    const root = temporaryDirectory("marbles-mon-");
    const state = temporaryDirectory("marbles-mon-state-");
    writeFileSync(join(root, "guide.md"), "one\n");
    let setups = 0;
    const bodies: string[] = [];
    const ship = step("ship").do(() => {
      bodies.push("shipped");
      return "shipped";
    });
    const flaky = workflow("flaky").do(() => {
      setups += 1;
      if (setups === 1) {
        throw new Error("not yet");
      }
      return ship({});
    });
    let handled = 0;
    const watched = monitor("**/*.md").do(() => {
      handled += 1;
      return flaky({});
    });
    const collected = Catalog.collect([ship, flaky, watched]);
    harness.hostIn(root, state);
    const [key] = [...collected.monitors.keys()] as [string];
    const schedule = declared(collected).schedules.get(key);
    if (!schedule) {
      throw new Error("expected the monitor's schedule");
    }
    const engine = await startEngine({
      ...harness.hosted,
      catalog: collected,
      print: () => undefined,
    });
    try {
      await expect(
        rollSchedule(engine, schedule, { print: () => undefined })
      ).rejects.toThrow("not yet");
      expect(await harness.hosted.triggers.monitorState(key)).toMatchObject({
        failure: { count: 1, error: "not yet", stage: "launch" },
        pending: { workflow: "flaky" },
      });
      await expect(
        rollSchedule(engine, schedule, { print: () => undefined })
      ).resolves.toEqual({ value: "shipped" });
      expect(
        (await harness.hosted.triggers.monitorState(key))?.failure
      ).toBeUndefined();
      expect(handled).toBe(1);
      expect(bodies).toEqual(["shipped"]);
    } finally {
      await engine.stop();
    }
  });

  it("preserves an unrecovered handler failure across transient poll failures and clears poll failures on the next good poll", async () => {
    const root = temporaryDirectory("marbles-mon-");
    writeFileSync(join(root, "a.md"), "one\n");
    harness.hostIn(root);
    let attempts = 0;
    const detect = harness.detectorIn(
      "m",
      fileSpec,
      () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("handler boom");
        }
      },
      { retries: 0 }
    );

    await expect(detect({})).rejects.toThrow("handler boom");
    const first = (await harness.hosted.triggers.monitorState("m"))?.failure;
    expect(first).toMatchObject({
      count: 1,
      error: "handler boom",
      stage: "handler",
    });

    rmSync(root, { force: true, recursive: true });
    await expect(detect({})).rejects.toThrow();
    expect((await harness.hosted.triggers.monitorState("m"))?.failure).toEqual(
      first
    );

    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "a.md"), "one\n");
    await expect(detect({})).resolves.toEqual({ changed: false });
    expect((await harness.hosted.triggers.monitorState("m"))?.failure).toEqual(
      first
    );

    writeFileSync(join(root, "a.md"), "two\n");
    await expect(detect({})).resolves.toEqual({ changed: true });
    expect(
      (await harness.hosted.triggers.monitorState("m"))?.failure
    ).toBeUndefined();

    rmSync(root, { force: true, recursive: true });
    await expect(detect({})).rejects.toThrow();
    expect(
      (await harness.hosted.triggers.monitorState("m"))?.failure
    ).toMatchObject({
      count: 1,
      stage: "poll",
    });

    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "a.md"), "two\n");
    await expect(detect({})).resolves.toEqual({ changed: false });
    expect(
      (await harness.hosted.triggers.monitorState("m"))?.failure
    ).toBeUndefined();
  });

  it("retries a throwing handler three times by default, keeps failure visible until the next change succeeds, and gives a fresh retry budget", async () => {
    const root = temporaryDirectory("marbles-mon-");
    writeFileSync(join(root, "a.md"), "v1\n");
    harness.hostIn(root);
    let calls = 0;
    let failRemaining = 3;
    const detect = harness.detectorIn("m", fileSpec, () => {
      calls += 1;
      if (failRemaining > 0) {
        failRemaining -= 1;
        throw new Error(`fluke ${String(calls)}`);
      }
    });

    await expect(detect({})).resolves.toEqual({ changed: true });
    expect(calls).toBe(4);
    expect(
      (await harness.hosted.triggers.monitorState("m"))?.failure
    ).toBeUndefined();

    writeFileSync(join(root, "a.md"), "v2\n");
    calls = 0;
    failRemaining = 4;
    await expect(detect({})).rejects.toThrow("fluke 4");
    expect(calls).toBe(4);
    const exhausted = (await harness.hosted.triggers.monitorState("m"))
      ?.failure;
    expect(exhausted).toMatchObject({
      count: 1,
      error: "fluke 4",
      stage: "handler",
    });

    await expect(detect({})).resolves.toEqual({ changed: false });
    expect(calls).toBe(4);
    expect((await harness.hosted.triggers.monitorState("m"))?.failure).toEqual(
      exhausted
    );

    writeFileSync(join(root, "a.md"), "v3\n");
    calls = 0;
    failRemaining = 3;
    await expect(detect({})).resolves.toEqual({ changed: true });
    expect(calls).toBe(4);
    expect(
      (await harness.hosted.triggers.monitorState("m"))?.failure
    ).toBeUndefined();
  });

  it("honors a custom retries count and stops retrying when aborted", async () => {
    const root = temporaryDirectory("marbles-mon-");
    writeFileSync(join(root, "a.md"), "v1\n");
    harness.hostIn(root);
    let calls = 0;
    const detect = harness.detectorIn(
      "m-custom",
      fileSpec,
      () => {
        calls += 1;
        throw new Error(`fail ${String(calls)}`);
      },
      { retries: 1 }
    );

    await expect(detect({})).rejects.toThrow("fail 2");
    expect(calls).toBe(2);
    expect(
      (await harness.hosted.triggers.monitorState("m-custom"))?.failure
    ).toMatchObject({
      count: 1,
      error: "fail 2",
      stage: "handler",
    });

    const controller = new AbortController();
    let abortedCalls = 0;
    const aborting = harness.detectorIn(
      "m-abort",
      fileSpec,
      () => {
        abortedCalls += 1;
        controller.abort(new Error("stop retrying"));
        throw new Error("handler error");
      },
      { retries: 3, signal: controller.signal }
    );

    await expect(aborting({})).rejects.toThrow("stop retrying");
    expect(abortedCalls).toBe(1);
    expect(
      await harness.hosted.triggers.monitorState("m-abort")
    ).toBeUndefined();
  });

  it("suspends and resumes a monitor handler awaiting run.ask.question without retrying or recording a failure", async () => {
    const root = temporaryDirectory("marbles-mon-suspend-");
    writeFileSync(join(root, "guide.md"), "one\n");
    let handlerCalls = 0;
    const shipped: string[] = [];
    const ship = step("ship")
      .input(z.object({ answer: z.string() }))
      .do((input) => {
        shipped.push(input.answer);
        return input.answer;
      });
    const watched = monitor("**/*.md")
      .name("ask-before-ship")
      .do(async ({ files }) => {
        handlerCalls += 1;
        const answer = await run.ask.question({
          choices: ["yes", "no"],
          title: `Ship ${files?.added[0]?.path ?? ""}?`,
        });
        return answer === "yes" ? ship({}, { answer }) : undefined;
      });
    const collected = Catalog.collect([ship, watched]);
    harness.hostIn(root);
    const engine = await startEngine({
      ...harness.hosted,
      askable: true,
      catalog: collected,
      print: () => undefined,
    });
    try {
      const started = await engine.launch("ask-before-ship", null);
      const question = await vi.waitFor(async () => {
        const open = (await engine.feed()).find(
          (entry) => entry.input?.status === "open"
        );
        expect(open).toBeDefined();
        return open;
      });
      expect(handlerCalls, "not retried on suspension").toBe(1);
      expect(
        await engine.triggers.monitorState("ask-before-ship"),
        "observed not advanced and no failure recorded while suspended"
      ).toBeUndefined();

      await engine.answer(question?.id ?? "", "yes");
      await expect(started.result).resolves.toEqual({
        changed: true,
        launch: { input: { answer: "yes" }, workflow: "ship" },
      });
      expect(handlerCalls, "replayed once on resume").toBe(2);
      const saved = await engine.triggers.monitorState("ask-before-ship");
      expect(saved?.failure, "no failure after resume").toBeUndefined();
      expect(saved?.pending).toEqual({
        input: { answer: "yes" },
        workflow: "ship",
      });
    } finally {
      await engine.stop();
      await engine.dispose();
    }
  });
});

describe("http monitor failures and strict mode", () => {
  it("records a failed poll, treats 401 and 403 like other bad statuses, and clears on the next good poll", async () => {
    const { fetch } = stubFetch([
      jsonReply("a"),
      jsonReply("denied", 401),
      jsonReply("forbidden", 403),
      () => {
        throw new Error("offline");
      },
      jsonReply("a"),
    ]);
    const spec = httpSpec();
    const { lines } = harness.hostIn("/nowhere");
    const { changes, contexts, handler } = recorder();
    const detect = harness.detectorIn("r", spec, handler, { fetch });

    await detect({});
    await expect(detect({})).rejects.toThrow(
      "HTTP 401 from https://example.test"
    );
    expect(changes[1]).toMatchObject({ current: "denied", status: 401 });
    expect(contexts[1]?.response?.status).toBe(401);
    const first = (await harness.hosted.triggers.monitorState("r"))?.failure;
    expect(first).toMatchObject({
      count: 1,
      error: "HTTP 401 from https://example.test",
      stage: "poll",
    });
    await expect(detect({})).rejects.toThrow(
      "HTTP 403 from https://example.test"
    );
    expect(changes[2]).toMatchObject({ current: "forbidden", status: 403 });
    expect(contexts[2]?.response?.status).toBe(403);
    const second = (await harness.hosted.triggers.monitorState("r"))?.failure;
    expect(second).toMatchObject({
      count: 2,
      error: "HTTP 403 from https://example.test",
      since: first?.since,
      stage: "poll",
    });
    await expect(detect({})).rejects.toThrow("offline");
    const third = (await harness.hosted.triggers.monitorState("r"))?.failure;
    expect(third).toMatchObject({
      count: 3,
      error: "offline",
      since: first?.since,
      stage: "poll",
    });
    expect(lines).toEqual([
      "[monitor] r poll failed: Error: HTTP 401 from https://example.test",
      "[monitor] r poll failed: Error: HTTP 403 from https://example.test",
      "[monitor] r poll failed: Error: offline",
    ]);
    await expect(detect({})).resolves.toEqual({ changed: true });
    expect(
      (await harness.hosted.triggers.monitorState("r"))?.failure
    ).toBeUndefined();
    expect(changes).toHaveLength(4);
  });

  it("treats 3xx as non-failure, follows redirects to the final response, and gives each handler retry a fresh response body", async () => {
    const { fetch, calls } = stubFetch([
      jsonReply({ choices: ["a", "b"] }, 300),
      jsonReply({ version: 2 }, 200),
    ]);
    harness.hostIn("/nowhere");
    const bodies: unknown[] = [];
    let failFirst = true;
    const detect = harness.detectorIn(
      "r-3xx",
      httpSpec(),
      async ({ response }) => {
        const body = await response?.json();
        bodies.push(body);
        if (failFirst) {
          failFirst = false;
          throw new Error("transient parse issue");
        }
      },
      { fetch }
    );

    await expect(detect({})).resolves.toEqual({ changed: true });
    expect(calls[0]?.redirect).toBe("follow");
    expect(bodies).toEqual([{ choices: ["a", "b"] }, { choices: ["a", "b"] }]);
    expect(
      (await harness.hosted.triggers.monitorState("r-3xx"))?.failure
    ).toBeUndefined();

    await expect(detect({})).resolves.toEqual({ changed: true });
    expect(bodies).toHaveLength(3);

    let targetStatus = 200;
    const server = createServer((req, res) => {
      if (req.url === "/start") {
        res.writeHead(302, { location: "/final" });
        res.end();
        return;
      }
      res.writeHead(targetStatus, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: targetStatus }));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve)
    );
    try {
      const { port } = server.address() as AddressInfo;
      const url = `http://127.0.0.1:${String(port)}/start`;
      const redirectedSpec: MonitorSpec = { kind: "http", url };
      const { changes, contexts, handler } = recorder();
      const liveDetect = harness.detectorIn(
        "r-redirect",
        redirectedSpec,
        handler
      );

      await expect(liveDetect({})).resolves.toEqual({ changed: true });
      expect(changes[0]).toMatchObject({
        current: { status: 200 },
        status: 200,
      });
      expect(contexts[0]?.response?.redirected).toBe(true);
      expect(contexts[0]?.response?.url).toBe(
        `http://127.0.0.1:${String(port)}/final`
      );
      expect(
        (await harness.hosted.triggers.monitorState("r-redirect"))?.failure
      ).toBeUndefined();

      targetStatus = 404;
      await expect(liveDetect({})).rejects.toThrow("HTTP 404");
      expect(
        (await harness.hosted.triggers.monitorState("r-redirect"))?.failure
      ).toMatchObject({
        count: 1,
        stage: "poll",
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("keeps what the handler saw when the launch it asks for cannot be kept, and never hands it the change again", async () => {
    const { fetch } = stubFetch([jsonReply({ n: 1 }), jsonReply({ n: 1 })]);
    const { log, signal } = harness.hostIn(
      "/nowhere",
      temporaryDirectory("marbles-mon-state-")
    );
    let handled = 0;
    const detect = detector(
      "r",
      httpSpec(),
      () => {
        handled += 1;
        return Promise.resolve({ input: { at: 1n }, workflow: "ship" });
      },
      { fetch, host: () => harness.hosted, log, signal }
    );

    await expect(detect({})).rejects.toThrow(NotStorableError);
    await expect(detect({})).resolves.toEqual({ changed: false });
    expect(handled).toBe(1);
    expect(await harness.hosted.triggers.monitorState("r")).toMatchObject({
      observed: { current: { n: 1 } },
    });
    expect(
      (await harness.hosted.triggers.monitorState("r"))?.pending
    ).toBeUndefined();
    await harness.hosted.triggers.close();
  });

  it("records a bad status as a failure while still running the handler, and clears on recovery", async () => {
    const { fetch } = stubFetch([
      jsonReply("a"),
      jsonReply("a", 500),
      jsonReply("a", 500),
      jsonReply("a"),
    ]);
    const spec = httpSpec();
    harness.hostIn("/nowhere");
    const { changes, contexts, handler } = recorder();
    const detect = harness.detectorIn("r", spec, handler, { fetch });

    await detect({});
    await expect(detect({})).rejects.toThrow(
      "HTTP 500 from https://example.test"
    );
    expect(changes[1]).toMatchObject({ current: "a", status: 500 });
    expect(contexts[1]?.response?.status).toBe(500);
    const first = (await harness.hosted.triggers.monitorState("r"))?.failure;
    expect(first).toMatchObject({
      count: 1,
      error: "HTTP 500 from https://example.test",
      stage: "poll",
    });
    await expect(detect({})).rejects.toThrow(
      "HTTP 500 from https://example.test"
    );
    expect(changes).toHaveLength(2);
    expect(
      (await harness.hosted.triggers.monitorState("r"))?.failure
    ).toMatchObject({
      count: 2,
      since: first?.since,
      stage: "poll",
    });
    await expect(detect({})).resolves.toEqual({ changed: true });
    expect(changes[2]).toMatchObject({ status: 200 });
    expect(
      (await harness.hosted.triggers.monitorState("r"))?.failure
    ).toBeUndefined();
  });

  it("preserves a handler failure across repeated unchanged non-strict 503s and transitions to poll failure when a later 503 handler succeeds", async () => {
    const { fetch } = stubFetch([
      jsonReply({ err: "a" }, 503),
      jsonReply({ err: "a" }, 503),
      jsonReply({ err: "b" }, 503),
      jsonReply({ ok: true }, 200),
    ]);
    harness.hostIn("/nowhere");
    let calls = 0;
    const detect = harness.detectorIn(
      "r-503-handler",
      httpSpec(),
      () => {
        calls += 1;
        if (calls === 1) {
          throw new Error("handler choked on 503");
        }
      },
      { fetch, retries: 0 }
    );

    await expect(detect({})).rejects.toThrow("handler choked on 503");
    const handlerFail = (
      await harness.hosted.triggers.monitorState("r-503-handler")
    )?.failure;
    expect(handlerFail).toMatchObject({
      count: 1,
      error: "handler choked on 503",
      stage: "handler",
    });

    await expect(detect({})).rejects.toThrow(
      "HTTP 503 from https://example.test"
    );
    expect(
      (await harness.hosted.triggers.monitorState("r-503-handler"))?.failure,
      "unchanged 503 keeps handler failure visible"
    ).toEqual(handlerFail);

    await expect(detect({})).rejects.toThrow(
      "HTTP 503 from https://example.test"
    );
    expect(
      (await harness.hosted.triggers.monitorState("r-503-handler"))?.failure,
      "later changed 503 whose handler succeeds transitions to poll failure"
    ).toMatchObject({
      count: 1,
      error: "HTTP 503 from https://example.test",
      stage: "poll",
    });

    await expect(detect({})).resolves.toEqual({ changed: true });
    expect(
      (await harness.hosted.triggers.monitorState("r-503-handler"))?.failure
    ).toBeUndefined();
  });

  it("skips the handler and cancels the response body on a bad status when strict, and treats 304 as no change", async () => {
    let cancelled = 0;
    const streaming = (status: number) => () =>
      new Response(
        new ReadableStream({
          cancel() {
            cancelled += 1;
          },
          start(controller) {
            controller.enqueue(new TextEncoder().encode("error body"));
          },
        }),
        { status }
      );
    const { fetch } = stubFetch([
      jsonReply("a"),
      streaming(401),
      streaming(503),
      () => new Response(null, { status: 304 }),
      jsonReply("a"),
    ]);
    const spec = httpSpec();
    harness.hostIn("/nowhere");
    const { changes, handler } = recorder();
    const detect = harness.detectorIn("r", spec, handler, {
      fetch,
      strict: true,
    });

    await expect(detect({})).resolves.toEqual({ changed: true });
    await expect(detect({})).rejects.toThrow(
      "HTTP 401 from https://example.test"
    );
    expect(cancelled).toBe(1);
    expect(changes).toHaveLength(1);
    const first = (await harness.hosted.triggers.monitorState("r"))?.failure;
    expect(first).toMatchObject({
      count: 1,
      error: "HTTP 401 from https://example.test",
      stage: "poll",
    });
    await expect(detect({})).rejects.toThrow(
      "HTTP 503 from https://example.test"
    );
    expect(cancelled).toBe(2);
    expect(changes).toHaveLength(1);
    expect(
      (await harness.hosted.triggers.monitorState("r"))?.failure
    ).toMatchObject({
      count: 2,
      error: "HTTP 503 from https://example.test",
      since: first?.since,
      stage: "poll",
    });
    await expect(detect({})).resolves.toEqual({ changed: false });
    expect(
      (await harness.hosted.triggers.monitorState("r"))?.failure
    ).toBeUndefined();
    await expect(detect({})).resolves.toEqual({ changed: false });
    expect(changes).toHaveLength(1);
  });

  it("preserves a concurrent pending launch when a poll fails", async () => {
    harness.hostIn("/nowhere");
    await harness.hosted.triggers.saveMonitorState("r-race", {
      observed: { hash: "h1" },
    });
    const fetchImpl: Fetch = async () => {
      await harness.hosted.triggers.saveMonitorState("r-race", {
        observed: { hash: "h2" },
        pending: { input: { task: "concurrent" }, workflow: "ship" },
      });
      throw new Error("network blip");
    };
    const detect = harness.detectorIn("r-race", httpSpec(), () => undefined, {
      fetch: fetchImpl,
    });

    await expect(detect({})).rejects.toThrow("network blip");
    expect(await harness.hosted.triggers.monitorState("r-race")).toMatchObject({
      failure: { count: 1, error: "network blip", stage: "poll" },
      observed: { hash: "h2" },
      pending: { input: { task: "concurrent" }, workflow: "ship" },
    });
  });

  it.each([
    ["memory", false],
    ["the database", true],
  ])(
    "clears only a poll failure on 304 without clobbering a concurrent observation or pending launch, kept in %s",
    async (_where, persisted) => {
      const state = persisted
        ? temporaryDirectory("marbles-mon-clear-race-")
        : undefined;
      harness.hostIn("/nowhere", state);
      const pollFailure = {
        count: 1,
        error: "HTTP 503 from https://example.test",
        since: "2026-11-01T00:00:00.000Z",
        stage: "poll" as const,
      };
      await harness.hosted.triggers.saveMonitorState("r-clear-race", {
        failure: pollFailure,
        observed: { hash: "h1" },
      });
      const fetchImpl: Fetch = async () => {
        await harness.hosted.triggers.saveMonitorState("r-clear-race", {
          failure: pollFailure,
          observed: { hash: "h2" },
          pending: { input: { task: "concurrent" }, workflow: "ship" },
        });
        return new Response(null, { status: 304 });
      };
      const detect = harness.detectorIn(
        "r-clear-race",
        httpSpec(),
        () => undefined,
        { fetch: fetchImpl }
      );

      await expect(detect({})).resolves.toEqual({ changed: false });
      expect(
        await harness.hosted.triggers.monitorState("r-clear-race")
      ).toEqual({
        observed: { hash: "h2" },
        pending: { input: { task: "concurrent" }, workflow: "ship" },
      });

      // A concurrent handler failure written while a 304 is in flight is preserved.
      const handlerFailure = {
        count: 1,
        error: "handler boom",
        since: "2026-11-01T00:01:00.000Z",
        stage: "handler" as const,
      };
      await harness.hosted.triggers.saveMonitorState("r-clear-race-stage", {
        failure: pollFailure,
        observed: { hash: "h1" },
      });
      const stageFetch: Fetch = async () => {
        await harness.hosted.triggers.saveMonitorState("r-clear-race-stage", {
          failure: handlerFailure,
          observed: { hash: "h2" },
        });
        return new Response(null, { status: 304 });
      };
      const detectStage = harness.detectorIn(
        "r-clear-race-stage",
        httpSpec(),
        () => undefined,
        { fetch: stageFetch }
      );
      await expect(detectStage({})).resolves.toEqual({ changed: false });
      expect(
        await harness.hosted.triggers.monitorState("r-clear-race-stage")
      ).toEqual({
        failure: handlerFailure,
        observed: { hash: "h2" },
      });

      await harness.hosted.triggers.close();
    }
  );

  it("dispatches a launch returned from a non-strict bad-status poll on the same tick", async () => {
    const root = temporaryDirectory("marbles-mon-");
    const state = temporaryDirectory("marbles-mon-state-");
    let status = 503;
    const server = createServer((_req, res) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ status }));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve)
    );
    try {
      const { port } = server.address() as AddressInfo;
      const url = `http://127.0.0.1:${String(port)}/health`;
      const alerts: number[] = [];
      const alert = step("alert")
        .input(z.object({ status: z.number() }))
        .do((input) => {
          alerts.push(input.status);
          return input.status;
        });
      const watched = monitor(url).do(({ change }) =>
        change.kind === "http" && change.status >= 400
          ? alert({}, { status: change.status })
          : undefined
      );
      const collected = Catalog.collect([alert, watched]);
      harness.hostIn(root, state);
      const [key] = [...collected.monitors.keys()] as [string];
      const schedule = declared(collected).schedules.get(key);
      if (!schedule) {
        throw new Error("expected the monitor's schedule");
      }
      const engine = await startEngine({
        ...harness.hosted,
        catalog: collected,
        print: () => undefined,
      });
      try {
        await expect(
          rollSchedule(engine, schedule, { print: () => undefined })
        ).rejects.toThrow("HTTP 503");
        expect(alerts).toEqual([503]);
        const afterBad = await harness.hosted.triggers.monitorState(key);
        expect(afterBad?.pending).toBeUndefined();
        expect(afterBad?.failure).toMatchObject({
          count: 1,
          stage: "poll",
        });

        status = 200;
        await expect(
          rollSchedule(engine, schedule, { print: () => undefined })
        ).resolves.toEqual({ value: { changed: true } });
        expect(alerts).toEqual([503]);
        expect(
          (await harness.hosted.triggers.monitorState(key))?.failure
        ).toBeUndefined();
      } finally {
        await engine.stop();
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("host monitor failure surfacing", () => {
  it("exposes a failing monitor on host describe and dashboard snapshot, keeps it visible across unchanged polls, and records degraded store reads in diagnostics", async () => {
    const root = temporaryDirectory("marbles-mon-host-");
    const state = temporaryDirectory("marbles-mon-host-state-");
    const artifacts = temporaryDirectory("marbles-mon-host-artifacts-");
    writeFileSync(join(root, "a.md"), "one\n");
    const source = join(root, "marbles.ts");
    writeFileSync(
      source,
      `import { monitor } from "@foundry.sh/marbles";
export const broken = monitor("*.md").name("broken").retries(1).do(() => {
  throw new Error("handler exploded");
});
`
    );
    const host = await hostWorkspace({ artifacts, source, state });
    try {
      await expect(host.roll("broken")).rejects.toThrow("handler exploded");
      const described = await host.describe();
      const [describedMonitor] = described.monitors;
      expect(describedMonitor?.failure).toMatchObject({
        count: 1,
        error: "handler exploded",
        stage: "handler",
      });
      await expect(host.roll("broken")).resolves.toMatchObject({
        value: { changed: false },
      });
      const snapshot = await host.snapshot();
      const trigger = snapshot.triggers.find((item) => item.id === "broken");
      expect(trigger?.status).toBe("failed");
      expect(trigger?.failure).toMatchObject({
        count: 1,
        error: "handler exploded",
        stage: "handler",
      });
      const [row] = triggerRows(trigger ? [trigger] : []);
      expect(row?.detail).toBe(
        `handler failed ×1 since ${trigger?.failure?.since ?? ""}: handler exploded`
      );

      host.engine.triggers.monitorFailures = () =>
        Promise.reject(new Error("trigger store unavailable"));
      const degradedSnapshot = await host.snapshot();
      const matchingDiagnostics = (degradedSnapshot.diagnostics ?? []).filter(
        (entry) => entry.message.includes("trigger store unavailable")
      );
      expect(matchingDiagnostics).toHaveLength(1);
      expect(matchingDiagnostics[0]?.level).toBe("error");
      const degraded = await host.describe();
      expect(degraded.monitors).toHaveLength(1);
      expect(degraded.monitors[0]?.failure).toBeUndefined();
    } finally {
      await host.close();
    }
  });
});
