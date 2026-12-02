import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { globToRegExp } from "@foundry/lib/glob";
import { Workspaces } from "@foundry/workspaces";
import { directory } from "@foundry/workspaces/node";
import { git } from "@foundry/workspaces/node/git";
import {
  schedule as declareSchedule,
  type MonitorEvent,
  monitor,
  observe,
  run,
  step,
  workflow,
} from "@foundry.sh/marbles";
import { Catalog } from "@foundry.sh/marbles/lib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  defaultWorkspaceTriggers,
  openWorkspaceDatabase,
} from "~/database/managed";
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
const HTTP_ERROR_OPT_IN_PATTERN =
  /only an http or https source receives HTTP statuses/;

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
    expect((await hosted.triggers.monitorState(key))?.pending).toBeUndefined();
    await expect(
      rollSchedule(engine, schedule, { print: () => undefined })
    ).resolves.toEqual({ value: { changed: true } });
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
      failure: {
        count: 1,
        error: "not yet",
        stage: "launch",
      },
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

  it("records a poll failure when scanning files fails and clears it on the next good poll", async () => {
    const root = temporaryDirectory("marbles-mon-");
    writeFileSync(join(root, "guide.md"), "one\n");
    hostIn(root);
    const { changes, handler } = recorder();
    let scans = 0;
    const baseCatalogue = hosted.catalogue as LocalWorkspaces;
    const catalogue: LocalWorkspaces = {
      ...baseCatalogue,
      closeAll: () => baseCatalogue.closeAll(),
      load: async (source) => {
        const workspace = await baseCatalogue.load(source);
        return {
          ...workspace,
          refresh: () => {
            scans += 1;
            if (scans === 2) {
              return Promise.reject(new Error("EACCES: permission denied"));
            }
            return workspace.refresh();
          },
        };
      },
    } as LocalWorkspaces;
    const detect = detectorIn("m-scan", spec, handler, {
      host: () => ({ ...hosted, catalogue }),
    });

    await expect(detect({})).resolves.toEqual({ changed: true });
    await expect(detect({})).rejects.toThrow("EACCES: permission denied");
    const failed = await hosted.triggers.monitorState("m-scan");
    expect(failed?.failure).toEqual({
      count: 1,
      error: "EACCES: permission denied",
      since: expect.any(String),
      stage: "poll",
    });
    await expect(detect({})).resolves.toEqual({ changed: false });
    expect(
      (await hosted.triggers.monitorState("m-scan"))?.failure
    ).toBeUndefined();
    expect(changes).toHaveLength(1);
  });

  it("records a handler failure without advancing observed state and clears it once the handler succeeds", async () => {
    const root = temporaryDirectory("marbles-mon-");
    writeFileSync(join(root, "guide.md"), "one\n");
    hostIn(root);
    let attempts = 0;
    const detect = detectorIn("m-handler", spec, () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("handler exploded");
      }
    });

    await expect(detect({})).rejects.toThrow("handler exploded");
    expect(await hosted.triggers.monitorState("m-handler")).toEqual({
      failure: {
        count: 1,
        error: "handler exploded",
        since: expect.any(String),
        stage: "handler",
      },
      observed: {},
    });
    await expect(detect({})).resolves.toEqual({ changed: true });
    expect(
      (await hosted.triggers.monitorState("m-handler"))?.failure
    ).toBeUndefined();
    expect(attempts).toBe(2);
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

  it("fails the poll on bad HTTP statuses and network errors, keeps the last state, and clears on recovery", async () => {
    const { fetch } = stub([
      json("a"),
      json("denied", 401),
      json("down", 503),
      () => {
        throw new Error("offline");
      },
      json("a"),
    ]);
    const spec: MonitorSpec = { kind: "http", url: "https://example.test" };
    hostIn("/nowhere");
    const { changes, handler } = recorder();
    const detect = detectorIn("r", spec, handler, { fetch });

    await expect(detect({})).resolves.toEqual({ changed: true });
    await expect(detect({})).rejects.toThrow(
      "HTTP 401 from https://example.test; check the credentials its request sends"
    );
    const firstFailure = (await hosted.triggers.monitorState("r"))?.failure;
    expect(firstFailure).toEqual({
      count: 1,
      error:
        "HTTP 401 from https://example.test; check the credentials its request sends",
      since: expect.any(String),
      stage: "poll",
    });

    await expect(detect({})).rejects.toThrow(
      "HTTP 503 from https://example.test"
    );
    expect((await hosted.triggers.monitorState("r"))?.failure).toEqual({
      count: 2,
      error: "HTTP 503 from https://example.test",
      since: firstFailure?.since,
      stage: "poll",
    });

    await expect(detect({})).rejects.toThrow("offline");
    const thirdState = await hosted.triggers.monitorState("r");
    expect(thirdState?.failure).toEqual({
      count: 3,
      error: "offline",
      since: firstFailure?.since,
      stage: "poll",
    });
    expect(thirdState?.observed).toMatchObject({ current: "a" });

    await expect(detect({})).resolves.toEqual({ changed: false });
    expect((await hosted.triggers.monitorState("r"))?.failure).toBeUndefined();
    expect(changes).toHaveLength(1);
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
    expect((await hosted.triggers.monitorState("r"))?.failure).toMatchObject({
      count: 1,
      stage: "launch",
    });
    await expect(detect({})).resolves.toEqual({ changed: false });
    expect(handled).toBe(1);
    expect(await hosted.triggers.monitorState("r")).toMatchObject({
      observed: { current: { n: 1 } },
    });
    expect((await hosted.triggers.monitorState("r"))?.failure).toBeUndefined();
    expect((await hosted.triggers.monitorState("r"))?.pending).toBeUndefined();
    await hosted.triggers.close();
  });

  it("hands a bad HTTP status to the handler when runOnHttpError is opted in, while still failing the poll", async () => {
    const { fetch } = stub([
      json("a"),
      json("a", 500),
      json("a", 500),
      json("a"),
    ]);
    const spec: MonitorSpec = { kind: "http", url: "https://example.test" };
    hostIn("/nowhere");
    const { changes, contexts, handler } = recorder();
    const detect = detectorIn("r", spec, handler, {
      fetch,
      runOnHttpError: true,
    });

    await expect(detect({})).resolves.toEqual({ changed: true });
    await expect(detect({})).rejects.toThrow(
      "HTTP 500 from https://example.test"
    );
    expect(changes[1]).toMatchObject({ current: "a", status: 500 });
    expect(contexts[1]?.response?.status).toBe(500);
    const firstFailure = (await hosted.triggers.monitorState("r"))?.failure;
    expect(firstFailure).toEqual({
      count: 1,
      error: "HTTP 500 from https://example.test",
      since: expect.any(String),
      stage: "poll",
    });

    await expect(detect({})).rejects.toThrow(
      "HTTP 500 from https://example.test"
    );
    expect(changes).toHaveLength(2);
    expect((await hosted.triggers.monitorState("r"))?.failure).toEqual({
      count: 2,
      error: "HTTP 500 from https://example.test",
      since: firstFailure?.since,
      stage: "poll",
    });

    await expect(detect({})).resolves.toEqual({ changed: true });
    expect(changes[2]).toMatchObject({ status: 200 });
    expect((await hosted.triggers.monitorState("r"))?.failure).toBeUndefined();
  });

  it("runs a repair workflow returned under runOnHttpError while keeping the poll failure", async () => {
    const repaired: number[] = [];
    const repair = step("repair")
      .input(z.object({ status: z.number() }))
      .do(({ status }) => {
        repaired.push(status);
        return `repaired-${String(status)}`;
      });
    const watched = monitor("https://repair.example.test/health")
      .name("health")
      .runOnHttpError()
      .do(({ change }) => {
        if (change.kind === "http" && change.status >= 500) {
          return repair({}, { status: change.status });
        }
      });
    const collected = Catalog.collect([repair, watched]);
    const schedule = declared(collected).schedules.get("health");
    if (!schedule) {
      throw new Error("expected the monitor's schedule");
    }
    const { fetch } = stub([json({ ok: false }, 503), json({ ok: true }, 200)]);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetch as typeof globalThis.fetch;
    const engine = await startEngine({
      catalog: collected,
      print: () => undefined,
    });
    try {
      await expect(
        rollSchedule(engine, schedule, { print: () => undefined })
      ).rejects.toThrow("HTTP 503 from https://repair.example.test/health");
      expect(repaired).toEqual([503]);
      expect(await engine.triggers.monitorState("health")).toMatchObject({
        failure: {
          count: 1,
          error: "HTTP 503 from https://repair.example.test/health",
          stage: "poll",
        },
      });
      expect(
        (await engine.triggers.monitorState("health"))?.pending
      ).toBeUndefined();

      await expect(
        rollSchedule(engine, schedule, { print: () => undefined })
      ).resolves.toEqual({ value: { changed: true } });
      expect(
        (await engine.triggers.monitorState("health"))?.failure
      ).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
      await engine.dispose();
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
      monitorState: async (key) => {
        const kept = await baseTriggers.monitorState(key);
        controller.abort(new Error("poll cancelled during state read"));
        return kept;
      },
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

  it("takes runOnHttpError only for an http source, outside the key", () => {
    expect(() => monitor("*.md").runOnHttpError()).toThrow(
      HTTP_ERROR_OPT_IN_PATTERN
    );
    const optedIn = monitor("https://example.test/status")
      .runOnHttpError()
      .do(handler);
    const optedOut = monitor("https://example.test/status")
      .runOnHttpError()
      .runOnHttpError(false)
      .do(handler);
    const first = Catalog.collect([optedIn]);
    const second = Catalog.collect([optedOut]);
    const [enabled] = [...first.monitors.values()];
    const [disabled] = [...second.monitors.values()];
    expect(enabled?.runOnHttpError).toBe(true);
    expect(disabled?.runOnHttpError).toBeUndefined();
    expect(enabled?.key).toBe(disabled?.key);
  });
});

describe("observing monitor failures", () => {
  it.each([
    ["memory", undefined],
    ["the database", true],
  ])(
    "emits monitor.failed on each failed poll and monitor.recovered on recovery, kept in %s",
    async (_where, persisted) => {
      const state = persisted
        ? temporaryDirectory("marbles-mon-observe-")
        : undefined;
      const seen: MonitorEvent[] = [];
      const watched = monitor("https://observe.example.test/health")
        .name("health")
        .do(() => undefined);
      const alert = observe(
        monitor,
        (event) => {
          seen.push(event);
        },
        { name: "monitor-alerts" }
      );
      const collected = Catalog.collect([watched, alert]);
      const schedule = declared(collected).schedules.get("health");
      if (!schedule) {
        throw new Error("expected the monitor's schedule");
      }
      const replies = [
        () => new Response("bad gateway", { status: 502 }),
        () => {
          throw new Error("socket closed");
        },
        () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      ];
      const originalFetch = globalThis.fetch;
      globalThis.fetch = Object.assign(
        () => {
          const next = replies.shift();
          if (!next) {
            throw new Error("no reply queued");
          }
          return Promise.resolve(next());
        },
        { preconnect: originalFetch.preconnect }
      );
      const workspaceDb =
        state === undefined
          ? undefined
          : openWorkspaceDatabase({ state, workspaceId: "test" });
      const engine = await startEngine({
        catalog: collected,
        print: () => undefined,
        ...(workspaceDb === undefined
          ? {}
          : {
              records: workspaceDb.records,
              state,
              triggers: workspaceDb.triggers,
            }),
      });
      try {
        await expect(
          rollSchedule(engine, schedule, { print: () => undefined })
        ).rejects.toThrow("HTTP 502 from https://observe.example.test/health");
        await expect(
          rollSchedule(engine, schedule, { print: () => undefined })
        ).rejects.toThrow("socket closed");
        await expect(
          rollSchedule(engine, schedule, { print: () => undefined })
        ).resolves.toEqual({ value: { changed: true } });

        await vi.waitFor(() => expect(seen).toHaveLength(3), { timeout: 5000 });
        expect(seen[0]).toMatchObject({
          count: 1,
          error: "HTTP 502 from https://observe.example.test/health",
          monitorKey: "health",
          stage: "poll",
          type: "monitor.failed",
        });
        expect(seen[1]).toMatchObject({
          count: 2,
          error: "socket closed",
          monitorKey: "health",
          since: seen[0]?.type === "monitor.failed" ? seen[0].since : "",
          stage: "poll",
          type: "monitor.failed",
        });
        expect(seen[2]).toMatchObject({
          failures: 2,
          monitorKey: "health",
          since: seen[0]?.type === "monitor.failed" ? seen[0].since : "",
          type: "monitor.recovered",
        });
      } finally {
        globalThis.fetch = originalFetch;
        await engine.dispose();
        await workspaceDb?.close();
      }
    }
  );

  it("surfaces a failing monitor on hostWorkspace describe and dashboard snapshot", async () => {
    const root = temporaryDirectory("marbles-mon-host-");
    const state = temporaryDirectory("marbles-mon-host-state-");
    const artifacts = temporaryDirectory("marbles-mon-host-artifacts-");
    const source = join(root, "marbles.ts");
    writeFileSync(
      source,
      `import { monitor } from "@foundry.sh/marbles";
export const apiHealth = monitor("https://host.example.test/health")
  .name("api-health")
  .do(() => undefined);
`
    );
    const originalFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(
      () => Promise.resolve(new Response("down", { status: 503 })),
      { preconnect: originalFetch.preconnect }
    );
    const host = await hostWorkspace({
      artifacts,
      print: () => undefined,
      source,
      state,
    });
    try {
      await expect(host.roll("api-health")).rejects.toThrow(
        "HTTP 503 from https://host.example.test/health"
      );
      const described = await host.describe();
      expect(described.monitors).toEqual([
        expect.objectContaining({
          failure: {
            count: 1,
            error: "HTTP 503 from https://host.example.test/health",
            since: expect.any(String),
            stage: "poll",
          },
          key: "api-health",
        }),
      ]);
      const snapshot = await host.snapshot();
      expect(snapshot.triggers).toContainEqual(
        expect.objectContaining({
          failure: {
            count: 1,
            error: "HTTP 503 from https://host.example.test/health",
            since: expect.any(String),
            stage: "poll",
          },
          id: "api-health",
          status: "failed",
        })
      );
    } finally {
      globalThis.fetch = originalFetch;
      await host.close();
    }
  });
});
