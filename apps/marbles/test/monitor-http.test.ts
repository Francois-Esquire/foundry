import { run, step } from "@foundry.sh/marbles";
import { beforeEach, describe, expect, it } from "vitest";
import type { Fetch, MonitorSpec } from "~/lib/schedule/monitor";
import { detector } from "~/lib/schedule/monitor";
import type { MonitorEvent } from "~/lib/schedule/store";
import { NotStorableError } from "~/state/json";
import { jsonResponse, stubFetch } from "./helpers/fetch";
import { launch } from "./helpers/launch";
import { monitorRecorder, openMonitorHost } from "./helpers/monitors";
import { temporaryDirectory } from "./helpers/temporary";

describe("http monitors", () => {
  const httpSpec = (url = "https://example.test"): MonitorSpec => ({
    kind: "http",
    url,
  });
  let env: ReturnType<typeof openMonitorHost>;

  beforeEach(() => {
    env = openMonitorHost("/nowhere");
  });

  it("hands the body on first sight and on change only", async () => {
    const { fetch, calls } = stubFetch([
      jsonResponse({ tags: ["v1"] }),
      jsonResponse({ tags: ["v1"] }),
      jsonResponse({ tags: ["v1", "v2"] }),
    ]);
    const { changes, contexts, handler } = monitorRecorder();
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
      const { changes, handler } = monitorRecorder();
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
    const { changes, handler } = monitorRecorder();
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
        const currentHost = openMonitorHost("/nowhere", state);
        const { changes, handler } = monitorRecorder();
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
    const currentHost = openMonitorHost(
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

  it("keeps the HTTP 503 poll failure and emits both monitor.failed events when the handler throws", async () => {
    const events: MonitorEvent[] = [];
    if (env.host.triggers.monitorEvents.kind === "external") {
      env.host.triggers.monitorEvents.observe((batch) => {
        events.push(...batch);
      });
    }
    const { fetch } = stubFetch([jsonResponse("down", 503)]);
    const detect = env.detect(
      "r-503-throw",
      httpSpec(),
      () => {
        throw new Error("handler crashed on 503");
      },
      { fetch }
    );

    await expect(detect({})).rejects.toThrow("handler crashed on 503");
    const state = await env.host.triggers.monitorState("r-503-throw");
    expect(state).toMatchObject({
      failure: {
        count: 2,
        error: "handler crashed on 503",
        stage: "handler",
      },
      observed: {},
      pollFailure: {
        error: "HTTP 503 from https://example.test",
      },
    });
    expect(state?.pollFailure?.since).toBe(state?.failure?.since);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      count: 1,
      error: "HTTP 503 from https://example.test",
      stage: "poll",
      type: "monitor.failed",
    });
    expect(events[1]).toMatchObject({
      count: 2,
      error: "handler crashed on 503",
      stage: "handler",
      type: "monitor.failed",
    });
  });

  it("keeps the HTTP 503 poll failure and emits both monitor.failed events when the returned launch input is unstorable", async () => {
    const events: MonitorEvent[] = [];
    if (env.host.triggers.monitorEvents.kind === "external") {
      env.host.triggers.monitorEvents.observe((batch) => {
        events.push(...batch);
      });
    }
    const { fetch } = stubFetch([jsonResponse("down", 503)]);
    const detect = detector(
      "r-503-unstorable",
      httpSpec(),
      () => Promise.resolve({ input: { at: 1n }, workflow: "repair" }),
      {
        fetch,
        host: () => env.host,
        log: env.log,
        signal: env.signal,
      }
    );

    await expect(detect({})).rejects.toThrow(NotStorableError);
    const state = await env.host.triggers.monitorState("r-503-unstorable");
    expect(state).toMatchObject({
      failure: {
        count: 2,
        stage: "launch",
      },
      observed: { current: "down" },
      pollFailure: {
        error: "HTTP 503 from https://example.test",
      },
    });
    expect(state?.pending).toBeUndefined();
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      count: 1,
      error: "HTTP 503 from https://example.test",
      stage: "poll",
      type: "monitor.failed",
    });
    expect(events[1]).toMatchObject({
      count: 2,
      stage: "launch",
      type: "monitor.failed",
    });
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
    const { changes, contexts, handler } = monitorRecorder();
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
    const { handler } = monitorRecorder();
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
    const { changes, contexts, handler } = monitorRecorder();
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
});
