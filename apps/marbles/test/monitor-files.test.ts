import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { globToRegExp } from "@foundry/lib/glob";
import {
  schedule as declareSchedule,
  monitor,
  run,
  step,
} from "@foundry.sh/marbles";
import { Catalog } from "@foundry.sh/marbles/lib";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { LocalWorkspaces } from "~/host/workspaces";
import type { AnyDefinition } from "~/lib/definitions";
import { registration } from "~/lib/schedule";
import type { MonitorSpec } from "~/lib/schedule/monitor";
import { isRecord } from "~/state/json";
import { declared } from "./helpers/engine";
import { launch } from "./helpers/launch";
import { monitorRecorder, openMonitorHost } from "./helpers/monitors";
import { temporaryDirectory } from "./helpers/temporary";

const SHA_256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const SOURCE_PATTERN = /source is required/;
const CADENCE_PATTERN = /cadence/;
const KEY_PATTERN = /^[a-z0-9-]+-[0-9a-f]{6}$/;
const WRAP_PATTERN = /wrap it in a named workflow/;
const REQUEST_PATTERN = /only an http or https source sends a request/;
const STRICT_SOURCE_PATTERN =
  /only an http or https source receives HTTP statuses/;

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
  let env: ReturnType<typeof openMonitorHost>;

  beforeEach(() => {
    root = temporaryDirectory("marbles-mon-");
    env = openMonitorHost(root);
  });

  it("reports everything added on the first tick, then only what moved", async () => {
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "a.md"), "one\n");
    writeFileSync(join(root, "sub", "b.md"), "two\n");
    writeFileSync(join(root, "c.txt"), "ignored\n");
    const { changes, contexts, handler } = monitorRecorder();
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

    const firstHost = openMonitorHost(root, state);
    const first = monitorRecorder();
    await firstHost.detect("m", spec, first.handler)({});
    const stored = await firstHost.host.triggers.monitorState("m");
    const files = isRecord(stored?.observed.files) ? stored.observed.files : {};
    expect(files["a.md"]).toMatch(SHA_256_HEX_PATTERN);

    const secondHost = openMonitorHost(root, state);
    const second = monitorRecorder();
    const detect = secondHost.detect("m", spec, second.handler);
    await expect(detect({})).resolves.toEqual({ changed: false });
    writeFileSync(join(root, "a.md"), "two\n");
    await openMonitorHost(root, state).detect("m", spec, second.handler)({});
    expect(second.changes[0]).toMatchObject({ modified: [{ path: "a.md" }] });
  });

  it("ignores directories and links matching the file glob", async () => {
    mkdirSync(join(root, "empty.md"));
    writeFileSync(join(root, "a.md"), "one\n");
    symlinkSync("a.md", join(root, "link.md"));
    const { changes, handler } = monitorRecorder();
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
    const { changes, handler } = monitorRecorder();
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

  it("asks the host to accept a locked node the handler returns", async () => {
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
    expect(env.accepted).toEqual([
      { key, launch: { input: { task: "guide.md" }, workflow: "ship" } },
    ]);
  });

  it("hands a launch out again every tick until the tick that started it acknowledges", async () => {
    const state = temporaryDirectory("marbles-mon-state-");
    writeFileSync(join(root, "guide.md"), "one\n");
    const ship = step("ship")
      .input(z.object({ task: z.string() }))
      .do((input) => input.task);
    const persisted = openMonitorHost(root, state);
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
      const currentHost = openMonitorHost(root, persisted ? state : undefined);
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
    const { changes, handler } = monitorRecorder();
    let scans = 0;
    const baseCatalogue = env.host.catalogue;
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
    expect(failed?.pollFailure).toEqual({
      error: "EACCES: permission denied",
      since: failed?.failure?.since,
    });
    await expect(detect({})).resolves.toEqual({ changed: false });
    expect(
      (await env.host.triggers.monitorState("m-scan"))?.failure
    ).toBeUndefined();
    expect(
      (await env.host.triggers.monitorState("m-scan"))?.pollFailure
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

  it("records a handler's own AbortError as an ordinary handler failure", async () => {
    writeFileSync(join(root, "guide.md"), "one\n");
    const detect = env.detect("m-handler-abort", spec, () => {
      const own = new AbortController();
      own.abort(new DOMException("downstream request timed out", "AbortError"));
      own.signal.throwIfAborted();
    });

    await expect(detect({})).rejects.toThrow("downstream request timed out");
    expect(await env.host.triggers.monitorState("m-handler-abort")).toEqual({
      failure: {
        count: 1,
        error: "downstream request timed out",
        since: expect.any(String),
        stage: "handler",
      },
      observed: {},
    });
  });

  it("preserves since and increments count when the failure stage changes mid-outage", async () => {
    writeFileSync(join(root, "guide.md"), "one\n");
    let scans = 0;
    const baseCatalogue = env.host.catalogue;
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
