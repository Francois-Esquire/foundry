import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { globToRegExp } from "@foundry/lib/glob";
import { Workspaces } from "@foundry/workspaces";
import { directory } from "@foundry/workspaces/node";
import { git } from "@foundry/workspaces/node/git";
import {
  schedule as declareSchedule,
  monitor,
  run,
  step,
  workflow,
} from "@foundry.sh/marbles";
import { Catalog } from "@foundry.sh/marbles/lib";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { defaultWorkspaceTriggers } from "~/database/managed";
import type { LocalWorkspaces } from "~/host/workspaces";
import type { AnyDefinition } from "~/lib/definitions";
import type { EngineOptions } from "~/lib/engine";
import { registration, rollSchedule } from "~/lib/schedule";
import type {
  Change,
  DetectorOptions,
  Fetch,
  MonitorContext,
  MonitorHandler,
  MonitorHost,
  MonitorSpec,
} from "~/lib/schedule/monitor";
import { detector, handlerResponse } from "~/lib/schedule/monitor";
import type { TriggerStore } from "~/lib/schedule/store";
import { MemoryTriggerStore } from "~/lib/schedule/store";
import { createLog, type Log } from "~/lib/shared/log";
import { isRecord, NotStorableError } from "~/state/json";
import { triggerRows } from "~/tui/state/dashboard-rows";
import { hostWorkspace } from "~/workspace/host";

import { declared, startEngine, testEngine } from "./helpers/engine";
import { bindLaunch, launch } from "./helpers/launch";
import { temporaryDirectory } from "./helpers/temporary";

const SHA_256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const SHA_256_HEX_PATTERN_2 = /^[0-9a-f]{64}$/;
const SOURCE_PATTERN = /source is required/;
const CADENCE_PATTERN = /cadence/;
const KEY_PATTERN = /^[a-z0-9-]+-[0-9a-f]{6}$/;
const WRAP_PATTERN = /wrap it in a named workflow/;
const REQUEST_PATTERN = /only an http or https source sends a request/;
const RETRIES_PATTERN = /non-negative integer/;
const STRICT_PATTERN = /only an http or https source can be strict/;

const catalogues: LocalWorkspaces[] = [];

afterEach(async () => {
  await Promise.all(catalogues.splice(0).map((open) => open.closeAll()));
});

let hosted: MonitorHost & { readonly triggers: TriggerStore } & Pick<
    EngineOptions,
    "root" | "state" | "workspaces"
  >;
let hostedLog: Log;
let hostedSignal: AbortSignal;

function hostIn(root: string, state?: string) {
  const lines: string[] = [];
  const log = createLog((_level, message) => lines.push(message));
  const { signal } = new AbortController();
  const catalogue = new Workspaces().extend(directory(), git());
  catalogues.push(catalogue);
  const stateOption = state === undefined ? {} : { state };
  const triggers =
    state === undefined
      ? new MemoryTriggerStore()
      : defaultWorkspaceTriggers(state, root, "test");
  hosted = { catalogue, root, triggers, workspaces: catalogue, ...stateOption };
  hostedLog = log;
  hostedSignal = signal;
  bindLaunch(
    testEngine({
      print: (line) => lines.push(line),
      root,
      triggers,
      workspaces: catalogue,
      ...stateOption,
    }).bindings
  );
  return { lines, log, signal };
}

const detectorIn = (
  key: string,
  spec: MonitorSpec,
  handler: MonitorHandler,
  options: DetectorOptions = {}
) =>
  detector(key, spec, handlerResponse(key, handler), {
    host: () => hosted,
    log: hostedLog,
    signal: hostedSignal,
    ...options,
  });

function recorder() {
  const changes: Change[] = [];
  const contexts: MonitorContext[] = [];
  return {
    changes,
    contexts,
    handler: (context: MonitorContext) => {
      changes.push(context.change);
      contexts.push(context);
      return Promise.resolve(changes.length);
    },
  };
}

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
    hostIn(root);
    const { changes, contexts, handler } = recorder();
    const detect = detectorIn("m", spec, handler);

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

    hostIn(root, state);
    const first = recorder();
    await detectorIn("m", spec, first.handler)({});
    const stored = await hosted.triggers.monitorState("m");
    const files = isRecord(stored?.observed.files) ? stored.observed.files : {};
    expect(files["a.md"]).toMatch(SHA_256_HEX_PATTERN_2);

    hostIn(root, state);
    const second = recorder();
    const detect = detectorIn("m", spec, second.handler);
    await expect(detect({})).resolves.toEqual({
      changed: false,
    });
    writeFileSync(join(root, "a.md"), "two\n");
    hostIn(root, state);
    await detect({});
    expect(second.changes[0]).toMatchObject({ modified: [{ path: "a.md" }] });
  });

  it("ignores directories and links matching the file glob", async () => {
    const root = temporaryDirectory("marbles-mon-");
    try {
      mkdirSync(join(root, "empty.md"));
      writeFileSync(join(root, "a.md"), "one\n");
      symlinkSync("a.md", join(root, "link.md"));
      hostIn(root);
      const { changes, handler } = recorder();
      const detect = detectorIn("m", spec, handler);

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
    hostIn(root);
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

  it("asks the tick to start a locked node the handler returns", async () => {
    const root = temporaryDirectory("marbles-mon-");
    writeFileSync(join(root, "guide.md"), "one\n");
    const ship = step("ship")
      .input(z.object({ task: z.string() }))
      .do((input) => input.task);
    const watched = monitor("**/*.md").do(({ files }) =>
      ship({}, { task: files?.added[0]?.path ?? "" })
    );
    const collected = Catalog.collect([ship, watched]);
    hostIn(root);
    const [key] = [...collected.monitors.keys()] as [string];
    const detect = declared(collected).definitions.get(key) as AnyDefinition;

    await expect(launch(detect)).resolves.toEqual({
      changed: true,
      launch: { input: { task: "guide.md" }, workflow: "ship" },
    });
  });

  it("hands a launch out again every tick until the tick that started it acknowledges", async () => {
    const root = temporaryDirectory("marbles-mon-");
    const state = temporaryDirectory("marbles-mon-state-");
    writeFileSync(join(root, "guide.md"), "one\n");
    const ship = step("ship")
      .input(z.object({ task: z.string() }))
      .do((input) => input.task);
    hostIn(root, state);
    let handled = 0;
    const detect = detectorIn("m", spec, ({ files }) => {
      handled += 1;
      return ship({}, { task: files?.added[0]?.path ?? "" });
    });
    const expected = {
      changed: true,
      launch: { input: { task: "guide.md" }, workflow: "ship" },
    };
    await expect(detect({})).resolves.toEqual(expected);
    expect(await hosted.triggers.monitorState("m")).toMatchObject({
      pending: expected.launch,
    });
    await expect(detect({})).resolves.toEqual(expected);
    expect(handled).toBe(1);
    await hosted.triggers.clearPendingLaunch("m");
    expect((await hosted.triggers.monitorState("m"))?.pending).toBeUndefined();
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
    const watched = monitor("**/*.md").do(({ files }) =>
      ship({}, { task: files?.added[0]?.path ?? "" })
    );
    const collected = Catalog.collect([ship, watched]);
    hostIn(root, state);
    const [key] = [...collected.monitors.keys()] as [string];
    const schedule = declared(collected).schedules.get(key);
    if (!schedule) {
      throw new Error("expected the monitor's schedule");
    }
    const engine = await startEngine({
      ...hosted,
      catalog: collected,
      print: () => undefined,
    });
    await expect(
      rollSchedule(engine, schedule, { print: () => undefined })
    ).rejects.toThrow("cannot ship guide.md");
    expect(attempts).toBe(1);
    expect((await hosted.triggers.monitorState(key))?.pending).toBeUndefined();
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
      hostIn(root, persisted ? state : undefined);
      const [key] = [...collected.monitors.keys()] as [string];
      const watching = declared(collected).schedules.get(key);
      if (!watching) {
        throw new Error("expected the monitor's schedule");
      }
      await hosted.triggers.saveMonitorState(key, {
        observed: {},
        pending: { input: null, workflow: "ship" },
      });
      const engine = await startEngine({
        ...hosted,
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
      expect(await hosted.triggers.monitorState(key)).toBeUndefined();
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
    const scheduled = declareSchedule(tidy({})).every("1h");
    const watched = monitor("**/*.md").do(() => undefined);
    hostIn(root);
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
      hostIn(root, persisted ? state : undefined);
      let handled = 0;
      const detect = detectorIn("m", spec, ({ files }) => {
        handled += 1;
        return ship({}, { task: files?.added[0]?.path ?? "" });
      });
      await hosted.triggers.forgetMonitor("m");
      const expected = {
        changed: true,
        launch: { input: { task: "guide.md" }, workflow: "ship" },
      };
      await expect(detect({})).resolves.toEqual(expected);
      await expect(detect({})).resolves.toEqual(expected);
      expect(handled).toBe(1);
      await hosted.triggers.clearPendingLaunch("m");
      await expect(detect({})).resolves.toEqual({ changed: false });
      expect(handled).toBe(1);
    }
  );

  it("a pending launch whose target is gone fails one tick, not every tick", async () => {
    const root = temporaryDirectory("marbles-mon-");
    const state = temporaryDirectory("marbles-mon-state-");
    writeFileSync(join(root, "guide.md"), "one\n");
    const watched = monitor("**/*.md").do(() => undefined);
    const collected = Catalog.collect([watched]);
    hostIn(root, state);
    const [key] = [...collected.monitors.keys()] as [string];
    const schedule = declared(collected).schedules.get(key);
    if (!schedule) {
      throw new Error("expected the monitor's schedule");
    }
    await hosted.triggers.saveMonitorState(key, {
      observed: {},
      pending: { input: null, workflow: "gone" },
    });
    const engine = await startEngine({
      ...hosted,
      catalog: collected,
      print: () => undefined,
    });
    await expect(
      rollSchedule(engine, schedule, { print: () => undefined })
    ).rejects.toThrow();
    const afterFailure = await hosted.triggers.monitorState(key);
    expect(afterFailure?.pending).toBeUndefined();
    expect(afterFailure?.failure).toMatchObject({
      count: 1,
      stage: "launch",
    });
    expect(afterFailure?.failure?.error).toContain("gone");
    await expect(
      rollSchedule(engine, schedule, { print: () => undefined })
    ).resolves.toEqual({ value: { changed: true } });
    expect((await hosted.triggers.monitorState(key))?.failure).toBeUndefined();
    await engine.stop();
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
    hostIn(root, state);
    const [key] = [...collected.monitors.keys()] as [string];
    const schedule = declared(collected).schedules.get(key);
    if (!schedule) {
      throw new Error("expected the monitor's schedule");
    }
    const engine = await startEngine({
      ...hosted,
      catalog: collected,
      print: () => undefined,
    });
    await expect(
      rollSchedule(engine, schedule, { print: () => undefined })
    ).rejects.toThrow("not yet");
    expect(await hosted.triggers.monitorState(key)).toMatchObject({
      failure: { count: 1, error: "not yet", stage: "launch" },
      pending: { workflow: "flaky" },
    });
    await expect(
      rollSchedule(engine, schedule, { print: () => undefined })
    ).resolves.toEqual({ value: "shipped" });
    expect((await hosted.triggers.monitorState(key))?.failure).toBeUndefined();
    expect(handled).toBe(1);
    expect(bodies).toEqual(["shipped"]);
    await engine.stop();
  });

  it("refuses a tree with children from the handler", async () => {
    const root = temporaryDirectory("marbles-mon-");
    writeFileSync(join(root, "guide.md"), "one\n");
    const a = step("a").do(() => 1);
    const b = step("b")
      .input(z.object({ a: z.number() }))
      .do((input) => input.a);
    const watched = monitor("**/*.md").do(() => b({ a: a({}) }));
    const collected = Catalog.collect([a, b, watched]);
    hostIn(root);
    const [key] = [...collected.monitors.keys()] as [string];
    const detect = declared(collected).definitions.get(key) as AnyDefinition;
    await expect(launch(detect)).rejects.toThrow(WRAP_PATTERN);
  });

  it("preserves an unrecovered handler failure across transient poll failures and clears poll failures on the next good poll", async () => {
    const root = temporaryDirectory("marbles-mon-");
    writeFileSync(join(root, "a.md"), "one\n");
    hostIn(root);
    let attempts = 0;
    const detect = detectorIn(
      "m",
      spec,
      () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("handler boom");
        }
      },
      { retries: 0 }
    );

    await expect(detect({})).rejects.toThrow("handler boom");
    const first = (await hosted.triggers.monitorState("m"))?.failure;
    expect(first).toMatchObject({
      count: 1,
      error: "handler boom",
      stage: "handler",
    });

    rmSync(root, { force: true, recursive: true });
    await expect(detect({})).rejects.toThrow();
    expect((await hosted.triggers.monitorState("m"))?.failure).toEqual(first);

    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "a.md"), "one\n");
    await expect(detect({})).resolves.toEqual({ changed: false });
    expect((await hosted.triggers.monitorState("m"))?.failure).toEqual(first);

    writeFileSync(join(root, "a.md"), "two\n");
    await expect(detect({})).resolves.toEqual({ changed: true });
    expect((await hosted.triggers.monitorState("m"))?.failure).toBeUndefined();

    rmSync(root, { force: true, recursive: true });
    await expect(detect({})).rejects.toThrow();
    expect((await hosted.triggers.monitorState("m"))?.failure).toMatchObject({
      count: 1,
      stage: "poll",
    });

    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "a.md"), "two\n");
    await expect(detect({})).resolves.toEqual({ changed: false });
    expect((await hosted.triggers.monitorState("m"))?.failure).toBeUndefined();
  });

  it("retries a throwing handler three times by default, keeps failure visible until the next change succeeds, and gives a fresh retry budget", async () => {
    const root = temporaryDirectory("marbles-mon-");
    writeFileSync(join(root, "a.md"), "v1\n");
    hostIn(root);
    let calls = 0;
    let failRemaining = 3;
    const detect = detectorIn("m", spec, () => {
      calls += 1;
      if (failRemaining > 0) {
        failRemaining -= 1;
        throw new Error(`fluke ${String(calls)}`);
      }
    });

    await expect(detect({})).resolves.toEqual({ changed: true });
    expect(calls).toBe(4);
    expect((await hosted.triggers.monitorState("m"))?.failure).toBeUndefined();

    writeFileSync(join(root, "a.md"), "v2\n");
    calls = 0;
    failRemaining = 4;
    await expect(detect({})).rejects.toThrow("fluke 4");
    expect(calls).toBe(4);
    const exhausted = (await hosted.triggers.monitorState("m"))?.failure;
    expect(exhausted).toMatchObject({
      count: 1,
      error: "fluke 4",
      stage: "handler",
    });

    await expect(detect({})).resolves.toEqual({ changed: false });
    expect(calls).toBe(4);
    expect((await hosted.triggers.monitorState("m"))?.failure).toEqual(
      exhausted
    );

    writeFileSync(join(root, "a.md"), "v3\n");
    calls = 0;
    failRemaining = 3;
    await expect(detect({})).resolves.toEqual({ changed: true });
    expect(calls).toBe(4);
    expect((await hosted.triggers.monitorState("m"))?.failure).toBeUndefined();
  });

  it("honors a custom retries count and stops retrying when aborted", async () => {
    const root = temporaryDirectory("marbles-mon-");
    writeFileSync(join(root, "a.md"), "v1\n");
    hostIn(root);
    let calls = 0;
    const detect = detectorIn(
      "m-custom",
      spec,
      () => {
        calls += 1;
        throw new Error(`fail ${String(calls)}`);
      },
      { retries: 1 }
    );

    await expect(detect({})).rejects.toThrow("fail 2");
    expect(calls).toBe(2);
    expect(
      (await hosted.triggers.monitorState("m-custom"))?.failure
    ).toMatchObject({
      count: 1,
      error: "fail 2",
      stage: "handler",
    });

    const controller = new AbortController();
    let abortedCalls = 0;
    const aborting = detectorIn(
      "m-abort",
      spec,
      () => {
        abortedCalls += 1;
        controller.abort(new Error("stop retrying"));
        throw new Error("handler error");
      },
      { retries: 3, signal: controller.signal }
    );

    await expect(aborting({})).rejects.toThrow("stop retrying");
    expect(abortedCalls).toBe(1);
    expect(await hosted.triggers.monitorState("m-abort")).toBeUndefined();
  });
});

describe("http detector", () => {
  function stub(replies: (() => Response)[]) {
    const calls: RequestInit[] = [];
    const fetchImpl: Fetch = (_, init) => {
      calls.push(init);
      const next = replies.shift();
      if (!next) {
        throw new Error("no reply queued");
      }
      return Promise.resolve(next());
    };
    return { calls, fetch: fetchImpl };
  }
  const httpSpec = (): MonitorSpec => ({
    kind: "http",
    url: "https://example.test",
  });
  const json =
    (value: unknown, status = 200) =>
    () =>
      new Response(JSON.stringify(value), { status });

  it("hands the body on first sight and on change only", async () => {
    const { fetch, calls } = stub([
      json({ tags: ["v1"] }),
      json({ tags: ["v1"] }),
      json({ tags: ["v1", "v2"] }),
    ]);
    const spec: MonitorSpec = {
      kind: "http",
      url: "https://example.test/releases",
    };
    hostIn("/nowhere");
    const { changes, contexts, handler } = recorder();
    const detect = detectorIn("r", spec, handler, { fetch });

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

  it("records a failed poll, treats 401 and 403 like other bad statuses, and clears on the next good poll", async () => {
    const { fetch } = stub([
      json("a"),
      json("denied", 401),
      json("forbidden", 403),
      () => {
        throw new Error("offline");
      },
      json("a"),
    ]);
    const spec: MonitorSpec = { kind: "http", url: "https://example.test" };
    const { lines } = hostIn("/nowhere");
    const { changes, contexts, handler } = recorder();
    const detect = detectorIn("r", spec, handler, { fetch });

    await detect({});
    await expect(detect({})).rejects.toThrow(
      "HTTP 401 from https://example.test"
    );
    expect(changes[1]).toMatchObject({ current: "denied", status: 401 });
    expect(contexts[1]?.response?.status).toBe(401);
    const first = (await hosted.triggers.monitorState("r"))?.failure;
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
    const second = (await hosted.triggers.monitorState("r"))?.failure;
    expect(second).toMatchObject({
      count: 2,
      error: "HTTP 403 from https://example.test",
      since: first?.since,
      stage: "poll",
    });
    await expect(detect({})).rejects.toThrow("offline");
    const third = (await hosted.triggers.monitorState("r"))?.failure;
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
    expect((await hosted.triggers.monitorState("r"))?.failure).toBeUndefined();
    expect(changes).toHaveLength(4);
  });

  it("treats 3xx as non-failure, follows redirects to the final response, and gives each handler retry a fresh response body", async () => {
    const { fetch, calls } = stub([
      json({ choices: ["a", "b"] }, 300),
      json({ version: 2 }, 200),
    ]);
    hostIn("/nowhere");
    const bodies: unknown[] = [];
    let failFirst = true;
    const detect = detectorIn(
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
      (await hosted.triggers.monitorState("r-3xx"))?.failure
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
      const liveDetect = detectorIn("r-redirect", redirectedSpec, handler);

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
        (await hosted.triggers.monitorState("r-redirect"))?.failure
      ).toBeUndefined();

      targetStatus = 404;
      await expect(liveDetect({})).rejects.toThrow("HTTP 404");
      expect(
        (await hosted.triggers.monitorState("r-redirect"))?.failure
      ).toMatchObject({
        count: 1,
        stage: "poll",
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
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
        const { fetch } = stub([
          () => new Response(body),
          () => new Response(body),
        ]);
        hostIn("/nowhere", state);
        const { changes, handler } = recorder();
        const detect = detectorIn("r", httpSpec(), handler, { fetch });

        await expect(detect({})).resolves.toEqual({ changed: true });
        await expect(detect({})).resolves.toEqual({ changed: false });
        expect(changes).toEqual([
          expect.objectContaining({ current: seen, kind: "http" }),
        ]);
        await hosted.triggers.close();
      }
    }
  );

  it("keeps what the handler saw when the launch it asks for cannot be kept, and never hands it the change again", async () => {
    const { fetch } = stub([json({ n: 1 }), json({ n: 1 })]);
    const { log, signal } = hostIn(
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
      { fetch, host: () => hosted, log, signal }
    );

    await expect(detect({})).rejects.toThrow(NotStorableError);
    await expect(detect({})).resolves.toEqual({ changed: false });
    expect(handled).toBe(1);
    expect(await hosted.triggers.monitorState("r")).toMatchObject({
      observed: { current: { n: 1 } },
    });
    expect((await hosted.triggers.monitorState("r"))?.pending).toBeUndefined();
    await hosted.triggers.close();
  });

  it("records a bad status as a failure while still running the handler, and clears on recovery", async () => {
    const { fetch } = stub([
      json("a"),
      json("a", 500),
      json("a", 500),
      json("a"),
    ]);
    const spec: MonitorSpec = { kind: "http", url: "https://example.test" };
    hostIn("/nowhere");
    const { changes, contexts, handler } = recorder();
    const detect = detectorIn("r", spec, handler, { fetch });

    await detect({});
    await expect(detect({})).rejects.toThrow(
      "HTTP 500 from https://example.test"
    );
    expect(changes[1]).toMatchObject({ current: "a", status: 500 });
    expect(contexts[1]?.response?.status).toBe(500);
    const first = (await hosted.triggers.monitorState("r"))?.failure;
    expect(first).toMatchObject({
      count: 1,
      error: "HTTP 500 from https://example.test",
      stage: "poll",
    });
    await expect(detect({})).rejects.toThrow(
      "HTTP 500 from https://example.test"
    );
    expect(changes).toHaveLength(2);
    expect((await hosted.triggers.monitorState("r"))?.failure).toMatchObject({
      count: 2,
      since: first?.since,
      stage: "poll",
    });
    await expect(detect({})).resolves.toEqual({ changed: true });
    expect(changes[2]).toMatchObject({ status: 200 });
    expect((await hosted.triggers.monitorState("r"))?.failure).toBeUndefined();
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
    const { fetch } = stub([
      json("a"),
      streaming(401),
      streaming(503),
      () => new Response(null, { status: 304 }),
      json("a"),
    ]);
    const spec: MonitorSpec = { kind: "http", url: "https://example.test" };
    hostIn("/nowhere");
    const { changes, handler } = recorder();
    const detect = detectorIn("r", spec, handler, { fetch, strict: true });

    await expect(detect({})).resolves.toEqual({ changed: true });
    await expect(detect({})).rejects.toThrow(
      "HTTP 401 from https://example.test"
    );
    expect(cancelled).toBe(1);
    expect(changes).toHaveLength(1);
    const first = (await hosted.triggers.monitorState("r"))?.failure;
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
    expect((await hosted.triggers.monitorState("r"))?.failure).toMatchObject({
      count: 2,
      error: "HTTP 503 from https://example.test",
      since: first?.since,
      stage: "poll",
    });
    await expect(detect({})).resolves.toEqual({ changed: false });
    expect((await hosted.triggers.monitorState("r"))?.failure).toBeUndefined();
    await expect(detect({})).resolves.toEqual({ changed: false });
    expect(changes).toHaveLength(1);
  });

  it("preserves a concurrent pending launch when a poll fails", async () => {
    hostIn("/nowhere");
    await hosted.triggers.saveMonitorState("r-race", {
      observed: { hash: "h1" },
    });
    const fetchImpl: Fetch = async () => {
      await hosted.triggers.saveMonitorState("r-race", {
        observed: { hash: "h2" },
        pending: { input: { task: "concurrent" }, workflow: "ship" },
      });
      throw new Error("network blip");
    };
    const detect = detectorIn("r-race", httpSpec(), () => undefined, {
      fetch: fetchImpl,
    });

    await expect(detect({})).rejects.toThrow("network blip");
    expect(await hosted.triggers.monitorState("r-race")).toMatchObject({
      failure: { count: 1, error: "network blip", stage: "poll" },
      observed: { hash: "h2" },
      pending: { input: { task: "concurrent" }, workflow: "ship" },
    });
  });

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
      hostIn(root, state);
      const [key] = [...collected.monitors.keys()] as [string];
      const schedule = declared(collected).schedules.get(key);
      if (!schedule) {
        throw new Error("expected the monitor's schedule");
      }
      const engine = await startEngine({
        ...hosted,
        catalog: collected,
        print: () => undefined,
      });
      try {
        await expect(
          rollSchedule(engine, schedule, { print: () => undefined })
        ).rejects.toThrow("HTTP 503");
        expect(alerts).toEqual([503]);
        const afterBad = await hosted.triggers.monitorState(key);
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
          (await hosted.triggers.monitorState(key))?.failure
        ).toBeUndefined();
      } finally {
        await engine.stop();
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("sends the monitor's request, calling a function at every poll", async () => {
    const { fetch, calls } = stub([json("a"), json("a")]);
    const spec: MonitorSpec = { kind: "http", url: "https://example.test" };
    hostIn("/nowhere");
    const { handler } = recorder();
    let polls = 0;
    const detect = detectorIn("r", spec, handler, {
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
    const { fetch } = stub([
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
    hostIn("/nowhere");
    const { changes, contexts, handler } = recorder();
    await detectorIn("r", spec, handler, { fetch })({});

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
    hostIn("/nowhere");
    const callerController = new AbortController();
    let handled = 0;
    let seenSignal: AbortSignal | null | undefined;
    const fetchImpl: Fetch = (_url, init) => {
      seenSignal = init.signal;
      run.abort("run cancelled");
      return Promise.resolve(json({ v: 1 })());
    };
    const detect = detector(
      "r-abort",
      httpSpec(),
      () => {
        handled += 1;
      },
      {
        fetch: fetchImpl,
        host: () => hosted,
        log: hostedLog,
        signal: callerController.signal,
      }
    );
    const poll = step("poll-abort").do(() => detect({}));

    await expect(launch(poll)).rejects.toThrow();
    expect(callerController.signal.aborted).toBe(false);
    expect(seenSignal?.aborted).toBe(true);
    expect(handled).toBe(0);
    expect(await hosted.triggers.monitorState("r-abort")).toBeUndefined();
  });

  it("stops instead of returning a pending launch when aborted while reading monitor state", async () => {
    hostIn("/nowhere");
    const controller = new AbortController();
    const baseTriggers = hosted.triggers;
    await baseTriggers.saveMonitorState("r-pending-abort", {
      observed: { hash: "h1" },
      pending: { input: null, workflow: "ship" },
    });
    const triggers: TriggerStore = {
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
      host: () => ({ ...hosted, triggers }),
      log: hostedLog,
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

  it("exposes a failing monitor on host describe and dashboard snapshot and keeps it visible across unchanged polls", async () => {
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
        `handler failed since ${trigger?.failure?.since ?? ""}: handler exploded`
      );

      host.engine.triggers.monitorFailures = () =>
        Promise.reject(new Error("trigger store unavailable"));
      const degraded = await host.describe();
      expect(degraded.monitors).toHaveLength(1);
      expect(degraded.monitors[0]?.failure).toBeUndefined();
    } finally {
      await host.close();
    }
  });
});
