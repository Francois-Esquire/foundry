import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
} from "@foundry.sh/marbles";
import { Catalog } from "@foundry.sh/marbles/lib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { defaultWorkspaceTriggers } from "~/database/managed";
import type { LocalWorkspaces } from "~/host/workspaces";
import type { AnyDefinition } from "~/lib/definitions";
import type { EngineOptions } from "~/lib/engine";
import { registration } from "~/lib/schedule";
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
import { declared, testEngine } from "./helpers/engine";
import { jsonResponse, stubFetch } from "./helpers/fetch";
import { bindLaunch, launch } from "./helpers/launch";
import { temporaryDirectory } from "./helpers/temporary";

const SHA_256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const SOURCE_PATTERN = /source is required/;
const CADENCE_PATTERN = /cadence/;
const KEY_PATTERN = /^[a-z0-9-]+-[0-9a-f]{6}$/;
const WRAP_PATTERN = /wrap it in a named workflow/;
const REQUEST_PATTERN = /only an http or https source sends a request/;
const STRICT_SOURCE_PATTERN =
  /only an http or https source receives HTTP statuses/;

const catalogues: LocalWorkspaces[] = [];
const triggerStores: TriggerStore[] = [];

afterEach(async () => {
  await Promise.all(
    triggerStores.splice(0).map((store) => store.close().catch(() => undefined))
  );
  await Promise.all(catalogues.splice(0).map((open) => open.closeAll()));
});

type HostedDetector = MonitorHost & {
  readonly triggers: TriggerStore;
} & Pick<EngineOptions, "root" | "state" | "workspaces">;

function openHost(root: string, state?: string) {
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
  triggerStores.push(triggers);
  const host: HostedDetector = {
    catalogue,
    root,
    triggers,
    workspaces: catalogue,
    ...stateOption,
  };
  bindLaunch(
    testEngine({
      print: (line) => lines.push(line),
      root,
      triggers,
      workspaces: catalogue,
      ...stateOption,
    }).bindings
  );
  const detect = (
    key: string,
    spec: MonitorSpec,
    handler: MonitorHandler,
    options: DetectorOptions = {}
  ) =>
    detector(key, spec, handlerResponse(key, handler), {
      host: () => host,
      log,
      signal,
      ...options,
    });
  return { detect, host, lines, log, signal };
}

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

describe("file monitors", () => {
  const spec: MonitorSpec = { glob: "**/*.md", kind: "files" };
  let root: string;
  let env: ReturnType<typeof openHost>;

  beforeEach(() => {
    root = temporaryDirectory("marbles-mon-");
    env = openHost(root);
  });

  it("reports everything added on the first tick, then only what moved", async () => {
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "a.md"), "one\n");
    writeFileSync(join(root, "sub", "b.md"), "two\n");
    writeFileSync(join(root, "c.txt"), "ignored\n");
    const { changes, contexts, handler } = recorder();
    const detect = env.detect("m", spec, handler);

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
    const state = temporaryDirectory("marbles-mon-state-");
    writeFileSync(join(root, "a.md"), "one\n");

    const firstHost = openHost(root, state);
    const first = recorder();
    await firstHost.detect("m", spec, first.handler)({});
    const stored = await firstHost.host.triggers.monitorState("m");
    const files = isRecord(stored?.observed.files) ? stored.observed.files : {};
    expect(files["a.md"]).toMatch(SHA_256_HEX_PATTERN);

    const secondHost = openHost(root, state);
    const second = recorder();
    const detect = secondHost.detect("m", spec, second.handler);
    await expect(detect({})).resolves.toEqual({ changed: false });
    writeFileSync(join(root, "a.md"), "two\n");
    await openHost(root, state).detect("m", spec, second.handler)({});
    expect(second.changes[0]).toMatchObject({ modified: [{ path: "a.md" }] });
  });

  it("ignores directories and links matching the file glob", async () => {
    mkdirSync(join(root, "empty.md"));
    writeFileSync(join(root, "a.md"), "one\n");
    symlinkSync("a.md", join(root, "link.md"));
    const { changes, handler } = recorder();
    const detect = env.detect("m", spec, handler);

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
    await expect(detect({})).resolves.toEqual({ changed: false });
  });

  it("runs as the registered step with an empty poll input", async () => {
    writeFileSync(join(root, "guide.md"), "one\n");
    const { changes, handler } = recorder();
    const paths: (readonly string[] | null)[] = [];
    const collected = Catalog.collect([
      monitor("**/*.md").do((context) => {
        paths.push(run.path);
        return handler(context);
      }),
    ]);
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
    writeFileSync(join(root, "guide.md"), "one\n");
    const ship = step("ship")
      .input(z.object({ task: z.string() }))
      .do((input) => input.task);
    const watched = monitor("**/*.md").do(({ files }) =>
      ship({}, { task: files?.added[0]?.path ?? "" })
    );
    const collected = Catalog.collect([ship, watched]);
    const [key] = [...collected.monitors.keys()] as [string];
    const detect = declared(collected).definitions.get(key) as AnyDefinition;

    await expect(launch(detect)).resolves.toEqual({
      changed: true,
      launch: { input: { task: "guide.md" }, workflow: "ship" },
    });
  });

  it("hands a launch out again every tick until the tick that started it acknowledges", async () => {
    const state = temporaryDirectory("marbles-mon-state-");
    writeFileSync(join(root, "guide.md"), "one\n");
    const ship = step("ship")
      .input(z.object({ task: z.string() }))
      .do((input) => input.task);
    const persisted = openHost(root, state);
    let handled = 0;
    const detect = persisted.detect("m", spec, ({ files }) => {
      handled += 1;
      return ship({}, { task: files?.added[0]?.path ?? "" });
    });
    const expected = {
      changed: true,
      launch: { input: { task: "guide.md" }, workflow: "ship" },
    };
    await expect(detect({})).resolves.toEqual(expected);
    expect(await persisted.host.triggers.monitorState("m")).toMatchObject({
      pending: expected.launch,
    });
    await expect(detect({})).resolves.toEqual(expected);
    expect(handled).toBe(1);
    await persisted.host.triggers.clearPendingLaunch("m");
    expect(
      (await persisted.host.triggers.monitorState("m"))?.pending
    ).toBeUndefined();
    await expect(detect({})).resolves.toEqual({ changed: false });
  });

  it.each([
    ["the database", true],
    ["memory", false],
  ])(
    "keeps the launch a monitor hands over on its first poll after a schedule was dispatched under its key, until it is started, kept in %s",
    async (_where, persisted) => {
      const state = temporaryDirectory("marbles-mon-state-");
      writeFileSync(join(root, "guide.md"), "one\n");
      const ship = step("ship")
        .input(z.object({ task: z.string() }))
        .do((input) => input.task);
      const currentHost = openHost(root, persisted ? state : undefined);
      let handled = 0;
      const detect = currentHost.detect("m", spec, ({ files }) => {
        handled += 1;
        return ship({}, { task: files?.added[0]?.path ?? "" });
      });
      await currentHost.host.triggers.forgetMonitor("m");
      const expected = {
        changed: true,
        launch: { input: { task: "guide.md" }, workflow: "ship" },
      };
      await expect(detect({})).resolves.toEqual(expected);
      await expect(detect({})).resolves.toEqual(expected);
      expect(handled).toBe(1);
      await currentHost.host.triggers.clearPendingLaunch("m");
      await expect(detect({})).resolves.toEqual({ changed: false });
      expect(handled).toBe(1);
    }
  );

  it("records a poll failure when scanning files fails and clears it on the next good poll", async () => {
    writeFileSync(join(root, "guide.md"), "one\n");
    const { changes, handler } = recorder();
    let scans = 0;
    const baseCatalogue = env.host.catalogue as LocalWorkspaces;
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
    const detect = env.detect("m-scan", spec, handler, {
      host: () => ({ ...env.host, catalogue }),
    });

    await expect(detect({})).resolves.toEqual({ changed: true });
    await expect(detect({})).rejects.toThrow("EACCES: permission denied");
    const failed = await env.host.triggers.monitorState("m-scan");
    expect(failed?.failure).toEqual({
      count: 1,
      error: "EACCES: permission denied",
      since: expect.any(String),
      stage: "poll",
    });
    await expect(detect({})).resolves.toEqual({ changed: false });
    expect(
      (await env.host.triggers.monitorState("m-scan"))?.failure
    ).toBeUndefined();
    expect(changes).toHaveLength(1);
  });

  it("records a handler failure without advancing observed state and clears it once the handler succeeds", async () => {
    writeFileSync(join(root, "guide.md"), "one\n");
    let attempts = 0;
    const detect = env.detect("m-handler", spec, () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("handler exploded");
      }
    });

    await expect(detect({})).rejects.toThrow("handler exploded");
    expect(await env.host.triggers.monitorState("m-handler")).toEqual({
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
      (await env.host.triggers.monitorState("m-handler"))?.failure
    ).toBeUndefined();
    expect(attempts).toBe(2);
  });

  it("preserves since and increments count when the failure stage changes mid-outage", async () => {
    writeFileSync(join(root, "guide.md"), "one\n");
    let scans = 0;
    const baseCatalogue = env.host.catalogue as LocalWorkspaces;
    const catalogue: LocalWorkspaces = {
      ...baseCatalogue,
      closeAll: () => baseCatalogue.closeAll(),
      load: async (source) => {
        const workspace = await baseCatalogue.load(source);
        return {
          ...workspace,
          refresh: () => {
            scans += 1;
            if (scans === 1) {
              return Promise.reject(new Error("temporary scan fault"));
            }
            return workspace.refresh();
          },
        };
      },
    } as LocalWorkspaces;
    let handlerCalls = 0;
    const detect = env.detect(
      "m-stage-shift",
      spec,
      () => {
        handlerCalls += 1;
        if (handlerCalls === 1) {
          throw new Error("handler failed after scan recovered");
        }
      },
      { host: () => ({ ...env.host, catalogue }) }
    );

    await expect(detect({})).rejects.toThrow("temporary scan fault");
    const first = (await env.host.triggers.monitorState("m-stage-shift"))
      ?.failure;
    expect(first).toEqual({
      count: 1,
      error: "temporary scan fault",
      since: expect.any(String),
      stage: "poll",
    });

    await expect(detect({})).rejects.toThrow(
      "handler failed after scan recovered"
    );
    expect(
      (await env.host.triggers.monitorState("m-stage-shift"))?.failure
    ).toEqual({
      count: 2,
      error: "handler failed after scan recovered",
      since: first?.since,
      stage: "handler",
    });

    await expect(detect({})).resolves.toEqual({ changed: true });
    expect(
      (await env.host.triggers.monitorState("m-stage-shift"))?.failure
    ).toBeUndefined();
  });

  it("refuses a tree with children from the handler", async () => {
    writeFileSync(join(root, "guide.md"), "one\n");
    const a = step("a").do(() => 1);
    const b = step("b")
      .input(z.object({ a: z.number() }))
      .do((input) => input.a);
    const watched = monitor("**/*.md").do(() => b({ a: a({}) }));
    const collected = Catalog.collect([a, b, watched]);
    const [key] = [...collected.monitors.keys()] as [string];
    const detect = declared(collected).definitions.get(key) as AnyDefinition;
    await expect(launch(detect)).rejects.toThrow(WRAP_PATTERN);
  });
});

describe("http monitors", () => {
  const httpSpec = (url = "https://example.test"): MonitorSpec => ({
    kind: "http",
    url,
  });
  let env: ReturnType<typeof openHost>;

  beforeEach(() => {
    env = openHost("/nowhere");
  });

  it("hands the body on first sight and on change only", async () => {
    const { fetch, calls } = stubFetch([
      jsonResponse({ tags: ["v1"] }),
      jsonResponse({ tags: ["v1"] }),
      jsonResponse({ tags: ["v1", "v2"] }),
    ]);
    const { changes, contexts, handler } = recorder();
    const detect = env.detect(
      "r",
      httpSpec("https://example.test/releases"),
      handler,
      {
        fetch,
      }
    );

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
    ["default", false],
    ["strict", true],
  ])(
    "treats HTTP 304 Not Modified as no change, preserves previous state, and clears prior failures in %s mode",
    async (_mode, strict) => {
      const { fetch } = stubFetch([
        jsonResponse({ etag: "v1" }),
        () => new Response(null, { status: 304 }),
        jsonResponse("down", 503),
        () => new Response(null, { status: 304 }),
        jsonResponse({ etag: "v2" }),
      ]);
      const { changes, handler } = recorder();
      const detect = env.detect("r-304", httpSpec(), handler, {
        fetch,
        request: { headers: { "If-None-Match": '"v1"' } },
        ...(strict ? { strict: true } : {}),
      });

      await expect(detect({})).resolves.toEqual({ changed: true });
      await expect(detect({})).resolves.toEqual({ changed: false });
      expect(
        (await env.host.triggers.monitorState("r-304"))?.failure
      ).toBeUndefined();
      expect(changes).toHaveLength(1);

      await expect(detect({})).rejects.toThrow(
        "HTTP 503 from https://example.test"
      );
      expect(
        (await env.host.triggers.monitorState("r-304"))?.failure
      ).toMatchObject({ count: 1, stage: "poll" });
      expect(changes).toHaveLength(strict ? 1 : 2);

      await expect(detect({})).resolves.toEqual({ changed: false });
      expect(
        (await env.host.triggers.monitorState("r-304"))?.failure
      ).toBeUndefined();

      await expect(detect({})).resolves.toEqual({ changed: true });
      expect(changes.at(-1)).toEqual({
        current: { etag: "v2" },
        kind: "http",
        previous: strict ? { etag: "v1" } : "down",
        status: 200,
      });
    }
  );

  it("skips the handler on bad HTTP statuses and network errors in strict mode, keeps the last state, and clears on recovery", async () => {
    const { fetch } = stubFetch([
      jsonResponse("a"),
      jsonResponse("denied", 401),
      () =>
        new Response("moved", {
          headers: { location: "https://example.test/next" },
          status: 302,
        }),
      jsonResponse("down", 503),
      () => {
        throw new Error("offline");
      },
      jsonResponse("a"),
    ]);
    const { changes, handler } = recorder();
    const detect = env.detect("r", httpSpec(), handler, {
      fetch,
      request: { redirect: "manual" },
      strict: true,
    });

    await expect(detect({})).resolves.toEqual({ changed: true });
    await expect(detect({})).rejects.toThrow(
      "HTTP 401 from https://example.test; check the credentials its request sends"
    );
    const firstFailure = (await env.host.triggers.monitorState("r"))?.failure;
    expect(firstFailure).toEqual({
      count: 1,
      error:
        "HTTP 401 from https://example.test; check the credentials its request sends",
      since: expect.any(String),
      stage: "poll",
    });

    await expect(detect({})).rejects.toThrow(
      "HTTP 302 from https://example.test"
    );
    expect((await env.host.triggers.monitorState("r"))?.failure).toEqual({
      count: 2,
      error: "HTTP 302 from https://example.test",
      since: firstFailure?.since,
      stage: "poll",
    });

    await expect(detect({})).rejects.toThrow(
      "HTTP 503 from https://example.test"
    );
    expect((await env.host.triggers.monitorState("r"))?.failure).toEqual({
      count: 3,
      error: "HTTP 503 from https://example.test",
      since: firstFailure?.since,
      stage: "poll",
    });

    await expect(detect({})).rejects.toThrow("offline");
    const fourthState = await env.host.triggers.monitorState("r");
    expect(fourthState?.failure).toEqual({
      count: 4,
      error: "offline",
      since: firstFailure?.since,
      stage: "poll",
    });
    expect(fourthState?.observed).toMatchObject({ current: "a" });

    await expect(detect({})).resolves.toEqual({ changed: false });
    expect(
      (await env.host.triggers.monitorState("r"))?.failure
    ).toBeUndefined();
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
        const { fetch } = stubFetch([
          () => new Response(body),
          () => new Response(body),
        ]);
        const currentHost = openHost("/nowhere", state);
        const { changes, handler } = recorder();
        const detect = currentHost.detect("r", httpSpec(), handler, { fetch });

        await expect(detect({})).resolves.toEqual({ changed: true });
        await expect(detect({})).resolves.toEqual({ changed: false });
        expect(changes).toEqual([
          expect.objectContaining({ current: seen, kind: "http" }),
        ]);
      }
    }
  );

  it("keeps what the handler saw when the launch it asks for cannot be kept, and never hands it the change again", async () => {
    const { fetch } = stubFetch([
      jsonResponse({ n: 1 }),
      jsonResponse({ n: 1 }),
    ]);
    const currentHost = openHost(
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
      {
        fetch,
        host: () => currentHost.host,
        log: currentHost.log,
        signal: currentHost.signal,
      }
    );

    await expect(detect({})).rejects.toThrow(NotStorableError);
    expect(
      (await currentHost.host.triggers.monitorState("r"))?.failure
    ).toMatchObject({
      count: 1,
      stage: "launch",
    });
    await expect(detect({})).resolves.toEqual({ changed: false });
    expect(handled).toBe(1);
    expect(await currentHost.host.triggers.monitorState("r")).toMatchObject({
      observed: { current: { n: 1 } },
    });
    expect(
      (await currentHost.host.triggers.monitorState("r"))?.failure
    ).toBeUndefined();
    expect(
      (await currentHost.host.triggers.monitorState("r"))?.pending
    ).toBeUndefined();
  });

  it("hands bad HTTP statuses including 3xx, 401, and 403 to the handler by default while still failing the poll, and skips the handler on network errors", async () => {
    const { fetch } = stubFetch([
      jsonResponse("a"),
      jsonResponse("a", 500),
      jsonResponse("a", 500),
      () =>
        new Response("moved", {
          headers: { location: "https://example.test/next" },
          status: 302,
        }),
      jsonResponse("unauthorized", 401),
      jsonResponse("forbidden", 403),
      () => {
        throw new Error("offline");
      },
      jsonResponse("a"),
    ]);
    const { changes, contexts, handler } = recorder();
    const detect = env.detect("r", httpSpec(), handler, {
      fetch,
      request: { redirect: "manual" },
    });

    await expect(detect({})).resolves.toEqual({ changed: true });
    await expect(detect({})).rejects.toThrow(
      "HTTP 500 from https://example.test"
    );
    expect(changes[1]).toMatchObject({ current: "a", status: 500 });
    expect(contexts[1]?.response?.status).toBe(500);
    const firstFailure = (await env.host.triggers.monitorState("r"))?.failure;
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
    expect((await env.host.triggers.monitorState("r"))?.failure).toEqual({
      count: 2,
      error: "HTTP 500 from https://example.test",
      since: firstFailure?.since,
      stage: "poll",
    });

    await expect(detect({})).rejects.toThrow(
      "HTTP 302 from https://example.test"
    );
    expect(changes[2]).toMatchObject({ current: "moved", status: 302 });
    expect(contexts[2]?.response?.status).toBe(302);

    await expect(detect({})).rejects.toThrow(
      "HTTP 401 from https://example.test; check the credentials its request sends"
    );
    expect(changes[3]).toMatchObject({ current: "unauthorized", status: 401 });
    expect(contexts[3]?.response?.status).toBe(401);

    await expect(detect({})).rejects.toThrow(
      "HTTP 403 from https://example.test; check the credentials its request sends"
    );
    expect(changes[4]).toMatchObject({ current: "forbidden", status: 403 });
    expect(contexts[4]?.response?.status).toBe(403);

    await expect(detect({})).rejects.toThrow("offline");
    expect(changes).toHaveLength(5);
    expect((await env.host.triggers.monitorState("r"))?.failure).toEqual({
      count: 6,
      error: "offline",
      since: firstFailure?.since,
      stage: "poll",
    });

    await expect(detect({})).resolves.toEqual({ changed: true });
    expect(changes[5]).toMatchObject({ status: 200 });
    expect(
      (await env.host.triggers.monitorState("r"))?.failure
    ).toBeUndefined();
  });

  it("sends the monitor's request, calling a function at every poll", async () => {
    const { fetch, calls } = stubFetch([jsonResponse("a"), jsonResponse("a")]);
    const { handler } = recorder();
    let polls = 0;
    const detect = env.detect("r", httpSpec(), handler, {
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
    const { changes, contexts, handler } = recorder();
    await env.detect("r", httpSpec("https://example.test/logo"), handler, {
      fetch,
    })({});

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

  it("does not record a failure when a poll is cancelled or aborted", async () => {
    const controller = new AbortController();
    const fetchImpl: Fetch = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener(
          "abort",
          () =>
            reject(
              init.signal?.reason ?? new DOMException("Aborted", "AbortError")
            ),
          { once: true }
        );
        controller.abort(new Error("poll aborted"));
      });
    const detect = env.detect("r-cancel", httpSpec(), () => undefined, {
      fetch: fetchImpl,
      signal: controller.signal,
    });

    await expect(detect({})).rejects.toThrow("poll aborted");
    expect(await env.host.triggers.monitorState("r-cancel")).toBeUndefined();
  });

  it("honors active run cancellation even when an explicit live options.signal is supplied", async () => {
    const callerController = new AbortController();
    let handled = 0;
    let seenSignal: AbortSignal | null | undefined;
    const fetchImpl: Fetch = (_url, init) => {
      seenSignal = init.signal;
      run.abort("run cancelled");
      return Promise.resolve(jsonResponse({ v: 1 })());
    };
    const detect = detector(
      "r-abort",
      httpSpec(),
      () => {
        handled += 1;
      },
      {
        fetch: fetchImpl,
        host: () => env.host,
        log: env.log,
        signal: callerController.signal,
      }
    );
    const poll = step("poll-abort").do(() => detect({}));

    await expect(launch(poll)).rejects.toThrow();
    expect(callerController.signal.aborted).toBe(false);
    expect(seenSignal?.aborted).toBe(true);
    expect(handled).toBe(0);
    expect(await env.host.triggers.monitorState("r-abort")).toBeUndefined();
  });

  it("stops instead of returning a pending launch when aborted while reading monitor state", async () => {
    const controller = new AbortController();
    const baseTriggers = env.host.triggers;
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
      transitionMonitor: (key, transition) =>
        baseTriggers.transitionMonitor(key, transition),
    };
    const detect = detector("r-pending-abort", httpSpec(), () => undefined, {
      host: () => ({ ...env.host, triggers }),
      log: env.log as Log,
      signal: controller.signal,
    });

    await expect(detect({})).rejects.toThrow(
      "poll cancelled during state read"
    );
  });
});

describe("monitor declarations", () => {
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

  it("registers a declared schedule as a schedule's and a monitor as a monitor's", () => {
    const tidy = step("tidy").do(() => "tidied");
    const scheduled = declareSchedule(tidy({})).every("1h");
    const watched = monitor("**/*.md").do(() => undefined);
    const kinds = [
      ...declared([tidy, scheduled, watched]).schedules.values(),
    ].map((entry) => registration(entry, undefined, 0)?.target.input);
    expect(kinds).toEqual([
      expect.objectContaining({ kind: "schedule", label: "tidy" }),
      expect.objectContaining({ kind: "monitor", label: "**/*.md" }),
    ]);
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

  it("takes strict only for an http source, outside the key", () => {
    expect(() => monitor("*.md").strict()).toThrow(STRICT_SOURCE_PATTERN);
    const strictOn = monitor("https://example.test/status")
      .strict()
      .do(handler);
    const strictOff = monitor("https://example.test/status")
      .strict()
      .strict(false)
      .do(handler);
    const first = Catalog.collect([strictOn]);
    const second = Catalog.collect([strictOff]);
    const [enabled] = [...first.monitors.values()];
    const [disabled] = [...second.monitors.values()];
    expect(enabled?.strict).toBe(true);
    expect(disabled?.strict).toBeUndefined();
    expect(enabled?.key).toBe(disabled?.key);
  });
});
