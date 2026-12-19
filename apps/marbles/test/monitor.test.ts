import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { globToRegExp } from "@foundry/lib/glob";
import {
  schedule as declareSchedule,
  monitor,
  run,
  step,
  workflow,
} from "@foundry.sh/marbles";
import { Catalog } from "@foundry.sh/marbles/lib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { AnyDefinition } from "~/lib/definitions";
import { registration, rollSchedule } from "~/lib/schedule";
import type { Fetch, MonitorSpec } from "~/lib/schedule/monitor";
import { detector } from "~/lib/schedule/monitor";
import type { TriggerStore } from "~/lib/schedule/store";
import { isRecord } from "~/state/json";

import { declared, startEngine } from "./helpers/engine";
import { launch } from "./helpers/launch";
import {
  createMonitorHarness,
  httpSpec,
  jsonReply,
  recorder,
  stubFetch,
} from "./helpers/monitor";
import { temporaryDirectory } from "./helpers/temporary";

const SHA_256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const SHA_256_HEX_PATTERN_2 = /^[0-9a-f]{64}$/;
const SOURCE_PATTERN = /source is required/;
const CADENCE_PATTERN = /cadence/;
const KEY_PATTERN = /^[a-z0-9-]+-[0-9a-f]{6}$/;
const INPUT_AS_VALUES_PATTERN =
  /monitor\(".+"\)\.do\(\): give the input as values, as in \.with\(\{ key: value \}\)/;
const RETURNED_TARGET_PATTERN =
  /monitor ".+": a handler cannot return or await a step or workflow; pass it to \.do\(\.\.\.\) directly, or launch it from the handler with run\.enqueue\(\.\.\.\)/;
const NAMELESS_TARGET_PATTERN =
  /monitor\(\)\.do\(\): this workflow has no name/;
const TARGET_PATTERN = /expected a step, a workflow, or a handler/;
const REQUEST_PATTERN = /only an http or https source sends a request/;
const RETRIES_PATTERN = /non-negative integer/;
const STRICT_PATTERN = /only an http or https source can be strict/;

const harness = createMonitorHarness();

afterEach(async () => {
  await harness.cleanup();
});

describe("glob", () => {
  it("matches ** across directories, * within one, and {a,b} alternatives", () => {
    const guides = globToRegExp("**/{CLAUDE,AGENTS}.md");
    expect(guides.test("CLAUDE.md")).toBe(true);
    expect(guides.test("packages/ui/AGENTS.md")).toBe(true);
    expect(guides.test("packages/ui/README.md")).toBe(false);

    const top = globToRegExp("*.md");
    expect(top.test("a.md")).toBe(true);
    expect(top.test("docs/a.md")).toBe(false);
    expect(globToRegExp("docs/**").test("docs/x/y.txt")).toBe(true);
    expect(globToRegExp("a,b").test("a,b")).toBe(true);
  });
});

describe("files detector", () => {
  const spec: MonitorSpec = { glob: "**/*.md", kind: "files" };

  it("reports everything added on the first tick, then only what moved", async () => {
    const root = temporaryDirectory("marbles-mon-");
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "a.md"), "one\n");
    writeFileSync(join(root, "sub", "b.md"), "two\n");
    writeFileSync(join(root, "c.txt"), "ignored\n");
    harness.hostIn(root);
    const { changes, contexts, handler } = recorder();
    const detect = harness.detectorIn("m", spec, handler);

    await expect(detect({})).resolves.toEqual({ changed: true });
    expect(changes[0]).toMatchObject({
      kind: "files",
      modified: [],
      removed: [],
    });
    expect(
      changes[0]?.kind === "files" && changes[0].added.map((f) => f.path)
    ).toEqual(["a.md", "sub/b.md"]);
    expect(contexts[0]?.files).toBe(changes[0]);

    await expect(detect({})).resolves.toEqual({ changed: false });
    expect(changes).toHaveLength(1);

    writeFileSync(join(root, "a.md"), "one more\n");
    await detect({});
    expect(changes[1]).toMatchObject({
      added: [],
      modified: [{ path: "a.md" }],
      removed: [],
    });

    rmSync(join(root, "sub", "b.md"));
    await detect({});
    const removed = changes[2]?.kind === "files" ? changes[2].removed : [];
    expect(removed).toHaveLength(1);
    expect(removed[0]?.path).toBe("sub/b.md");
    expect(removed[0]?.checksum).toMatch(SHA_256_HEX_PATTERN);
  });

  it("round-trips its state through the trigger store", async () => {
    const root = temporaryDirectory("marbles-mon-");
    const state = temporaryDirectory("marbles-mon-state-");
    writeFileSync(join(root, "a.md"), "one\n");

    harness.hostIn(root, state);
    const first = recorder();
    await harness.detectorIn("m", spec, first.handler)({});
    const stored = await harness.hosted.triggers.monitorState("m");
    const files = isRecord(stored?.observed.files) ? stored.observed.files : {};
    expect(files["a.md"]).toMatch(SHA_256_HEX_PATTERN_2);

    harness.hostIn(root, state);
    const second = recorder();
    const detect = harness.detectorIn("m", spec, second.handler);
    await expect(detect({})).resolves.toEqual({
      changed: false,
    });
    writeFileSync(join(root, "a.md"), "two\n");
    harness.hostIn(root, state);
    await detect({});
    expect(second.changes[0]).toMatchObject({ modified: [{ path: "a.md" }] });
  });

  it("ignores directories and links matching the file glob", async () => {
    const root = temporaryDirectory("marbles-mon-");
    try {
      mkdirSync(join(root, "empty.md"));
      writeFileSync(join(root, "a.md"), "one\n");
      symlinkSync("a.md", join(root, "link.md"));
      harness.hostIn(root);
      const { changes, handler } = recorder();
      const detect = harness.detectorIn("m", spec, handler);

      await expect(detect({})).resolves.toEqual({ changed: true });
      expect(changes[0]).toEqual({
        added: [
          {
            checksum: expect.stringMatching(SHA_256_HEX_PATTERN),
            path: "a.md",
          },
        ],
        kind: "files",
        modified: [],
        removed: [],
      });
      rmSync(join(root, "empty.md"), { recursive: true });
      rmSync(join(root, "link.md"));
      await expect(detect({})).resolves.toEqual({
        changed: false,
      });
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("runs as the registered step with an empty poll input", async () => {
    const root = temporaryDirectory("marbles-mon-");
    writeFileSync(join(root, "guide.md"), "one\n");
    const { changes, handler } = recorder();
    const paths: (readonly string[] | null)[] = [];
    const collected = Catalog.collect([
      monitor("**/*.md").do((context) => {
        paths.push(run.path);
        return handler(context);
      }),
    ]);
    harness.hostIn(root);
    const [key] = [...collected.monitors.keys()] as [string];
    const guides = declared(collected).definitions.get(key);
    if (!guides) {
      throw new Error("expected the detector step");
    }

    await expect(launch(guides)).resolves.toEqual({ changed: true });
    expect(changes[0]).toMatchObject({
      added: [{ path: "guide.md" }],
      kind: "files",
    });
    expect(paths).toEqual([[key]]);
    await expect(launch(guides)).resolves.toEqual({ changed: false });
  });

  it("asks the tick to start what `.do` is given: a step, a workflow, or either with its input", async () => {
    const root = temporaryDirectory("marbles-mon-");
    writeFileSync(join(root, "guide.md"), "one\n");
    const ship = step("ship")
      .input(z.object({ task: z.string() }))
      .do((input) => input.task);
    const tidy = step("tidy").do(() => "tidied");
    const release = workflow("release").next(step("tag", () => "tagged"));
    const collected = Catalog.collect([
      ship,
      tidy,
      release,
      monitor("**/*.md").name("watch-step").do(tidy),
      monitor("**/*.md").name("watch-workflow").do(release),
      monitor("**/*.md")
        .name("watch-input")
        .do(ship.with({ task: "guide.md" })),
    ]);
    harness.hostIn(root);
    const detectorOf = (key: string) =>
      declared(collected).definitions.get(key) as AnyDefinition;

    await expect(launch(detectorOf("watch-step"))).resolves.toEqual({
      changed: true,
      launch: { input: null, workflow: "tidy" },
    });
    await expect(launch(detectorOf("watch-workflow"))).resolves.toEqual({
      changed: true,
      launch: { input: null, workflow: "release" },
    });
    await expect(launch(detectorOf("watch-input"))).resolves.toEqual({
      changed: true,
      launch: { input: { task: "guide.md" }, workflow: "ship" },
    });

    const flow = workflow().next(step("tag-flow", () => "tagged"));
    const exported = Catalog.collect({
      flow,
      watchFlow: monitor("**/*.md").name("watch-export").do(flow),
    });
    await expect(
      launch(
        declared(exported).definitions.get("watch-export") as AnyDefinition
      ),
      "a target named only by its export"
    ).resolves.toEqual({
      changed: true,
      launch: { input: null, workflow: "flow" },
    });

    const lone = step("lone").do(() => "alone");
    expect(() =>
      Catalog.collect([declareSchedule(lone).every("1h")]).validate()
    ).toThrow(
      'schedule "lone": target "lone" is not registered in this workspace'
    );
    expect(() =>
      Catalog.collect([
        monitor("**/*.md").name("watch-lone").do(lone),
      ]).validate()
    ).toThrow(
      'monitor "watch-lone": target "lone" is not registered in this workspace'
    );
    expect(() =>
      Catalog.collect([
        monitor("**/*.md").do(workflow().next(step("unnamed", () => 1))),
      ])
    ).toThrow(NAMELESS_TARGET_PATTERN);
  });

  it("launches what a handler enqueues, once however often the handler is retried, and once per key across polls", async () => {
    const root = temporaryDirectory("marbles-mon-");
    const state = temporaryDirectory("marbles-mon-state-");
    writeFileSync(join(root, "guide.md"), "one\n");
    const shipped: string[] = [];
    const ship = step("ship")
      .input(z.object({ task: z.string() }))
      .do((input) => {
        shipped.push(input.task);
        return input.task;
      });
    const announced: string[] = [];
    const announce = step("announce").do(() => {
      announced.push("announced");
    });
    const enqueued: string[] = [];
    const keyed: string[] = [];
    let attempts = 0;
    const watched = monitor("**/*.md")
      .name("watch-enqueue")
      .do(async ({ files }) => {
        attempts += 1;
        const task = [...(files?.added ?? []), ...(files?.modified ?? [])]
          .map((file) => file.path)
          .join(",");
        const { id } = await run.enqueue(ship, { task });
        enqueued.push(id);
        keyed.push((await run.enqueue(announce, {}, { key: "once" })).id);
        if (attempts === 1) {
          throw new Error("flaky after enqueueing");
        }
        return { ignored: true };
      });
    const collected = Catalog.collect([ship, announce, watched]);
    harness.hostIn(root, state);
    const schedule = declared(collected).schedules.get("watch-enqueue");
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
        rollSchedule(engine, schedule, { print: () => undefined }),
        "what the handler returns starts nothing"
      ).resolves.toEqual({ value: { changed: true } });
      expect(attempts).toBe(2);
      expect(enqueued[1], "the retry got the same run back").toBe(enqueued[0]);
      await vi.waitFor(() => expect(shipped).toEqual(["guide.md"]));

      writeFileSync(join(root, "guide.md"), "two\n");
      await expect(
        rollSchedule(engine, schedule, { print: () => undefined })
      ).resolves.toEqual({ value: { changed: true } });
      await vi.waitFor(() => expect(shipped).toEqual(["guide.md", "guide.md"]));
      expect(enqueued[2]).not.toBe(enqueued[0]);
      expect(new Set(keyed).size, "one key is one run on every poll").toBe(1);
      expect(announced).toEqual(["announced"]);
    } finally {
      await engine.stop();
    }
  });

  it("refuses a handler that returns or awaits a step, a workflow, or a target with input, without retrying it or running the target", async () => {
    const root = temporaryDirectory("marbles-mon-");
    const state = temporaryDirectory("marbles-mon-state-");
    writeFileSync(join(root, "guide.md"), "one\n");
    let shipped = 0;
    const ship = step("ship").do(() => {
      shipped += 1;
    });
    const release = workflow("release").next(ship);
    const calls = new Map<string, number>();
    const counted = (name: string, returned: () => unknown) =>
      monitor("**/*.md")
        .name(name)
        .do(() => {
          calls.set(name, (calls.get(name) ?? 0) + 1);
          return returned();
        });
    const collected = Catalog.collect([
      ship,
      release,
      counted("returns-step", () => ship),
      counted("returns-step-async", async () => ship),
      counted("awaits-step", async () => {
        await ship;
      }),
      counted("returns-workflow", () => release),
      counted("returns-input", () => ship.with({})),
    ]);
    harness.hostIn(root, state);
    const engine = await startEngine({
      ...harness.hosted,
      catalog: collected,
      print: () => undefined,
    });
    try {
      for (const key of collected.monitors.keys()) {
        const schedule = declared(collected).schedules.get(key);
        if (!schedule) {
          throw new Error("expected the monitor's schedule");
        }
        await expect(
          rollSchedule(engine, schedule, { print: () => undefined }),
          key
        ).rejects.toThrow(RETURNED_TARGET_PATTERN);
        expect(calls.get(key), key).toBe(1);
        expect(await harness.hosted.triggers.monitorState(key)).toMatchObject({
          failure: { count: 1, stage: "handler" },
        });
      }
      expect(shipped).toBe(0);
    } finally {
      await engine.stop();
    }
  });

  it("hands a launch out again every tick until the tick that started it acknowledges", async () => {
    const root = temporaryDirectory("marbles-mon-");
    const state = temporaryDirectory("marbles-mon-state-");
    writeFileSync(join(root, "guide.md"), "one\n");
    const ship = step("ship")
      .input(z.object({ task: z.string() }))
      .do((input) => input.task);
    harness.hostIn(root, state);
    const detect = harness.detectorIn(
      "m",
      spec,
      ship.with({ task: "guide.md" })
    );
    const expected = {
      changed: true,
      launch: { input: { task: "guide.md" }, workflow: "ship" },
    };
    await expect(detect({})).resolves.toEqual(expected);
    expect(await harness.hosted.triggers.monitorState("m")).toMatchObject({
      pending: expected.launch,
    });
    await expect(detect({})).resolves.toEqual(expected);
    await harness.hosted.triggers.clearPendingLaunch("m");
    expect(
      (await harness.hosted.triggers.monitorState("m"))?.pending
    ).toBeUndefined();
    await expect(detect({})).resolves.toEqual({ changed: false });
  });

  it("a tick starts the launch once, and a target that fails is not started again", async () => {
    const root = temporaryDirectory("marbles-mon-");
    const state = temporaryDirectory("marbles-mon-state-");
    writeFileSync(join(root, "guide.md"), "one\n");
    let attempts = 0;
    const ship = step("ship")
      .input(z.object({ task: z.string() }))
      .do((input) => {
        attempts += 1;
        throw new Error(`cannot ship ${input.task}`);
      });
    const watched = monitor("**/*.md").do(ship.with({ task: "guide.md" }));
    const collected = Catalog.collect([ship, watched]);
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
    await expect(
      rollSchedule(engine, schedule, { print: () => undefined })
    ).rejects.toThrow("cannot ship guide.md");
    expect(attempts).toBe(1);
    expect(
      (await harness.hosted.triggers.monitorState(key))?.pending
    ).toBeUndefined();
    await expect(
      rollSchedule(engine, schedule, { print: () => undefined })
    ).resolves.toEqual({ value: { changed: false } });
    expect(attempts).toBe(1);
    await engine.stop();
  });

  it.each([
    ["the database", true],
    ["memory", false],
  ])(
    "drops a launch a monitor left once a schedule is dispatched under its key, so it never goes out, kept in %s",
    async (_where, persisted) => {
      const root = temporaryDirectory("marbles-mon-");
      const state = temporaryDirectory("marbles-mon-state-");
      writeFileSync(join(root, "guide.md"), "one\n");
      let shipped = 0;
      const ship = step("ship").do(() => {
        shipped += 1;
      });
      const tidy = step("tidy").do(() => "tidied");
      const watched = monitor("**/*.md").do(() => undefined);
      const collected = Catalog.collect([ship, tidy, watched]);
      harness.hostIn(root, persisted ? state : undefined);
      const [key] = [...collected.monitors.keys()] as [string];
      const watching = declared(collected).schedules.get(key);
      if (!watching) {
        throw new Error("expected the monitor's schedule");
      }
      await harness.hosted.triggers.saveMonitorState(key, {
        observed: {},
        pending: { input: null, workflow: "ship" },
      });
      const engine = await startEngine({
        ...harness.hosted,
        catalog: collected,
        print: () => undefined,
      });
      const scheduled = {
        ...watching,
        kind: "schedule" as const,
        workflow: "tidy",
      };
      await expect(
        rollSchedule(engine, scheduled, { print: () => undefined })
      ).resolves.toEqual({ value: "tidied" });
      expect(shipped).toBe(0);
      expect(await harness.hosted.triggers.monitorState(key)).toBeUndefined();
      await expect(
        rollSchedule(engine, watching, { print: () => undefined })
      ).resolves.toEqual({ value: { changed: true } });
      expect(shipped).toBe(0);
      await engine.stop();
    }
  );

  it("registers a declared schedule as a schedule's and a monitor as a monitor's", () => {
    const root = temporaryDirectory("marbles-mon-");
    const tidy = step("tidy").do(() => "tidied");
    const scheduled = declareSchedule(tidy).every("1h");
    const watched = monitor("**/*.md").do(() => undefined);
    harness.hostIn(root);
    const kinds = [
      ...declared([tidy, scheduled, watched]).schedules.values(),
    ].map((entry) => registration(entry, undefined, 0)?.target.input);
    expect(kinds).toEqual([
      expect.objectContaining({ kind: "schedule", label: "tidy" }),
      expect.objectContaining({ kind: "monitor", label: "**/*.md" }),
    ]);
  });

  it.each([
    ["the database", true],
    ["memory", false],
  ])(
    "keeps the launch a monitor hands over on its first poll after a schedule was dispatched under its key, until it is started, kept in %s",
    async (_where, persisted) => {
      const root = temporaryDirectory("marbles-mon-");
      const state = temporaryDirectory("marbles-mon-state-");
      writeFileSync(join(root, "guide.md"), "one\n");
      const ship = step("ship")
        .input(z.object({ task: z.string() }))
        .do((input) => input.task);
      harness.hostIn(root, persisted ? state : undefined);
      const detect = harness.detectorIn(
        "m",
        spec,
        ship.with({ task: "guide.md" })
      );
      await harness.hosted.triggers.forgetMonitor("m");
      const expected = {
        changed: true,
        launch: { input: { task: "guide.md" }, workflow: "ship" },
      };
      await expect(detect({})).resolves.toEqual(expected);
      await expect(detect({})).resolves.toEqual(expected);
      await harness.hosted.triggers.clearPendingLaunch("m");
      await expect(detect({})).resolves.toEqual({ changed: false });
    }
  );

  it("refuses input given to `.do` as a function, and anything that is neither a target nor a handler", () => {
    const b = step("b")
      .input(z.object({ a: z.number() }))
      .do((input) => input.a);
    expect(() => monitor("**/*.md").do(b.with(() => ({ a: 1 })))).toThrow(
      INPUT_AS_VALUES_PATTERN
    );
    expect(() => monitor("**/*.md").do({} as never)).toThrow(TARGET_PATTERN);
  });
});

describe("http detector", () => {
  it("hands the body on first sight and on change only", async () => {
    const { fetch, calls } = stubFetch([
      jsonReply({ tags: ["v1"] }),
      jsonReply({ tags: ["v1"] }),
      jsonReply({ tags: ["v1", "v2"] }),
    ]);
    const spec: MonitorSpec = {
      kind: "http",
      url: "https://example.test/releases",
    };
    harness.hostIn("/nowhere");
    const { changes, contexts, handler } = recorder();
    const detect = harness.detectorIn("r", spec, handler, { fetch });

    await expect(detect({})).resolves.toEqual({ changed: true });
    expect(changes[0]).toEqual({
      current: { tags: ["v1"] },
      kind: "http",
      previous: undefined,
      status: 200,
    });
    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);
    await expect(contexts[0]?.response?.json()).resolves.toEqual({
      tags: ["v1"],
    });
    expect(contexts[0]).not.toHaveProperty("files");

    await expect(detect({})).resolves.toEqual({ changed: false });

    await detect({});
    expect(changes[1]).toMatchObject({
      current: { tags: ["v1", "v2"] },
      previous: { tags: ["v1"] },
    });
  });

  it.each([
    ["-0", '{"n":-0}', { n: 0 }],
    ["a number too large to be finite", '{"n":1e400}', { n: null }],
  ])(
    "hands a body holding %s on in the form it is kept, once, in memory and in the database",
    async (_name, body, seen) => {
      for (const state of [
        undefined,
        temporaryDirectory("marbles-mon-state-"),
      ]) {
        const { fetch } = stubFetch([
          () => new Response(body),
          () => new Response(body),
        ]);
        harness.hostIn("/nowhere", state);
        const { changes, handler } = recorder();
        const detect = harness.detectorIn("r", httpSpec(), handler, { fetch });

        await expect(detect({})).resolves.toEqual({ changed: true });
        await expect(detect({})).resolves.toEqual({ changed: false });
        expect(changes).toEqual([
          expect.objectContaining({ current: seen, kind: "http" }),
        ]);
        await harness.hosted.triggers.close();
      }
    }
  );

  it("sends the monitor's request, calling a function at every poll", async () => {
    const { fetch, calls } = stubFetch([jsonReply("a"), jsonReply("a")]);
    const spec: MonitorSpec = { kind: "http", url: "https://example.test" };
    harness.hostIn("/nowhere");
    const { handler } = recorder();
    let polls = 0;
    const detect = harness.detectorIn("r", spec, handler, {
      fetch,
      request: () => {
        polls += 1;
        return { headers: { "X-Token": `t${String(polls)}` }, method: "POST" };
      },
    });

    await detect({});
    await detect({});
    expect(polls).toBe(2);
    expect(
      calls.map((call) => new Headers(call.headers).get("X-Token"))
    ).toEqual(["t1", "t2"]);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("hashes a binary body as bytes and keeps how the response described itself", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]);
    const { fetch } = stubFetch([
      () => {
        const reply = new Response(png, {
          headers: { "content-type": "image/png" },
          status: 200,
          statusText: "Fine",
        });
        Object.defineProperties(reply, {
          redirected: { value: true },
          url: { value: "https://cdn.example.test/logo.png" },
        });
        return reply;
      },
    ]);
    const spec: MonitorSpec = {
      kind: "http",
      url: "https://example.test/logo",
    };
    harness.hostIn("/nowhere");
    const { changes, contexts, handler } = recorder();
    await harness.detectorIn("r", spec, handler, { fetch })({});

    expect(changes[0]?.kind === "http" && changes[0].current).toEqual({
      bytes: 6,
      contentType: "image/png",
    });
    const response = contexts[0]?.response;
    expect(new Uint8Array(await (response as Response).arrayBuffer())).toEqual(
      png
    );
    expect(response).toMatchObject({
      redirected: true,
      statusText: "Fine",
      url: "https://cdn.example.test/logo.png",
    });
  });

  it("honors active run cancellation even when an explicit live options.signal is supplied", async () => {
    harness.hostIn("/nowhere");
    const callerController = new AbortController();
    let handled = 0;
    let seenSignal: AbortSignal | null | undefined;
    const fetchImpl: Fetch = (_url, init) => {
      seenSignal = init.signal;
      run.abort("run cancelled");
      return Promise.resolve(jsonReply({ v: 1 })());
    };
    const detect = detector(
      "r-abort",
      httpSpec(),
      () => {
        handled += 1;
      },
      {
        fetch: fetchImpl,
        host: () => harness.hosted,
        log: harness.log,
        signal: callerController.signal,
      }
    );
    const poll = step("poll-abort").do(() => detect({}));

    await expect(launch(poll)).rejects.toThrow();
    expect(callerController.signal.aborted).toBe(false);
    expect(seenSignal?.aborted).toBe(true);
    expect(handled).toBe(0);
    expect(
      await harness.hosted.triggers.monitorState("r-abort")
    ).toBeUndefined();
  });

  it("stops instead of returning a pending launch when aborted while reading monitor state", async () => {
    harness.hostIn("/nowhere");
    const controller = new AbortController();
    const baseTriggers = harness.hosted.triggers;
    await baseTriggers.saveMonitorState("r-pending-abort", {
      observed: { hash: "h1" },
      pending: { input: null, workflow: "ship" },
    });
    const triggers: TriggerStore = {
      clearMonitorFailure: (key, stage) =>
        baseTriggers.clearMonitorFailure(key, stage),
      clearPendingLaunch: (key) => baseTriggers.clearPendingLaunch(key),
      close: () => baseTriggers.close(),
      forgetMonitor: (key) => baseTriggers.forgetMonitor(key),
      monitorFailures: () => baseTriggers.monitorFailures(),
      monitorState: async (key) => {
        const kept = await baseTriggers.monitorState(key);
        controller.abort(new Error("poll cancelled during state read"));
        return kept;
      },
      saveMonitorFailure: (key, failure) =>
        baseTriggers.saveMonitorFailure(key, failure),
      saveMonitorState: (key, state) =>
        baseTriggers.saveMonitorState(key, state),
      schedules: () => baseTriggers.schedules(),
    };
    const detect = detector("r-pending-abort", httpSpec(), () => undefined, {
      host: () => ({ ...harness.hosted, triggers }),
      log: harness.log,
      signal: controller.signal,
    });

    await expect(detect({})).rejects.toThrow(
      "poll cancelled during state read"
    );
  });
});

describe("monitor factory", () => {
  const handler = () => Promise.resolve(null);

  it("routes a glob to files and a URL to http, keyed by source", () => {
    const first = monitor("**/CLAUDE.md").do(handler);
    const second = monitor("https://example.test/releases")
      .every("5m")
      .do(handler);
    const collected = Catalog.collect([first, second]);
    const [guides, releases] = [...collected.monitors.keys()] as [
      string,
      string,
    ];
    expect(guides).toMatch(KEY_PATTERN);
    expect(guides.startsWith("claude-md-")).toBe(true);
    expect(collected.monitors.get(guides)?.source).toEqual({
      glob: "**/CLAUDE.md",
      kind: "files",
    });
    expect(collected.monitors.get(releases)?.source).toEqual({
      kind: "http",
      url: "https://example.test/releases",
    });
    const registry = declared(collected);
    expect(registry.definitions.has(guides)).toBe(true);
    expect(registry.schedules.get(guides)).toEqual({
      input: null,
      key: guides,
      kind: "monitor",
      label: "**/CLAUDE.md",
      trigger: { kind: "interval", ms: 60_000 },
      workflow: guides,
    });
    expect(registry.schedules.get(releases)?.trigger).toEqual({
      kind: "interval",
      ms: 300_000,
    });
    expect(registry.entries()).toEqual([]);
  });

  it("gives the same source a second key", () => {
    const first = monitor("*.md").do(handler);
    const second = monitor("*.md").do(handler);
    const keys = [...Catalog.collect([first, second]).monitors.keys()];
    expect(keys[1]).toBe(`${keys[0] as string}-2`);
  });

  it("rejects an empty source and a bad cadence at registration", () => {
    expect(() => monitor(" ")).toThrow(SOURCE_PATTERN);
    expect(() => monitor("*.md").every("soon")).toThrow(CADENCE_PATTERN);
  });

  it("takes request options only for an http source, outside the key and spec", () => {
    expect(() => monitor("*.md").request({ method: "POST" })).toThrow(
      REQUEST_PATTERN
    );
    const withRequest = monitor("https://example.test/b")
      .request({ headers: { Authorization: "Bearer secret" } })
      .every("5m")
      .do(handler);
    const first = Catalog.collect([withRequest]);
    const [sent] = [...first.monitors.values()];
    expect(sent?.source).toEqual({
      kind: "http",
      url: "https://example.test/b",
    });
    expect(sent?.request).toEqual({
      headers: { Authorization: "Bearer secret" },
    });
    expect(sent?.trigger).toEqual({ kind: "interval", ms: 300_000 });
    expect(
      JSON.stringify(declared(first).schedules.get(sent?.key ?? ""))
    ).not.toContain("secret");
    const plain = Catalog.collect([
      monitor("https://example.test/b").do(handler),
    ]);
    expect([...plain.monitors.keys()]).toEqual([sent?.key]);
  });

  it("takes strict only for an http source", () => {
    expect(() => monitor("*.md").strict()).toThrow(STRICT_PATTERN);
    const strictMonitor = monitor("https://example.test/health")
      .strict()
      .do(handler);
    expect(strictMonitor.strict).toBe(true);
  });

  it("takes retries for any monitor and rejects negative or non-integer counts", () => {
    expect(() => monitor("*.md").retries(-1)).toThrow(RETRIES_PATTERN);
    expect(() => monitor("*.md").retries(1.5)).toThrow(RETRIES_PATTERN);
    expect(() => monitor("*.md").retries(Number.NaN)).toThrow(RETRIES_PATTERN);
    const fileMonitor = monitor("*.md").retries(0).do(handler);
    const httpMonitor = monitor("https://example.test/health")
      .retries(5)
      .do(handler);
    expect(fileMonitor.retries).toBe(0);
    expect(httpMonitor.retries).toBe(5);
  });
});
