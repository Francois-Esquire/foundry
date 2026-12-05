import { createModuleGatewayClient } from "@foundry/agentic-kit/view";
import { expect, it, vi } from "vitest";
import type { WatchEvent } from "../draft";
import { ArtifactWorkbookHost } from "../editor/artifact-host";
import { serverSentEvents } from "../events";

function stream(...events: string[]) {
  const cancel = vi.fn();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const response = new Response(
    new ReadableStream<Uint8Array>({
      cancel,
      start(opened) {
        controller = opened;
        for (const event of events) {
          opened.enqueue(new TextEncoder().encode(event));
        }
      },
    })
  );
  return { cancel, end: () => controller?.close(), response };
}

const removed: WatchEvent = { contentId: null, entry: null, kind: "removed" };

it("cancels the response when the caller stops after one event", async () => {
  const { cancel, response } = stream('data: {"n":1}\n\ndata: {"n":2}\n\n');
  const events = serverSentEvents(response);
  expect((await events.next()).value).toEqual({ n: 1 });
  await events.return(undefined);
  expect(cancel).toHaveBeenCalledOnce();
  expect(response.body?.locked).toBe(false);
});

it("cancels the response when an event is not JSON", async () => {
  const { cancel, response } = stream("data: {broken\n\n");
  await expect(serverSentEvents(response).next()).rejects.toThrow(SyntaxError);
  expect(cancel).toHaveBeenCalledOnce();
  expect(response.body?.locked).toBe(false);
});

it("releases the response when the stream ends", async () => {
  const { end, response } = stream('data: {"n":1}\n\n');
  end();
  const seen: unknown[] = [];
  for await (const event of serverSentEvents(response)) {
    seen.push(event);
  }
  expect(seen).toEqual([{ n: 1 }]);
  expect(response.body?.locked).toBe(false);
});

it("ends and cancels the response when aborted while waiting", async () => {
  const { cancel, response } = stream();
  const controller = new AbortController();
  const waiting = serverSentEvents(response, controller.signal).next();
  controller.abort();
  expect(await waiting).toEqual({ done: true, value: undefined });
  expect(cancel).toHaveBeenCalledOnce();
  expect(response.body?.locked).toBe(false);
});

it("closes the watch response once the editor stops reading it", async () => {
  const { cancel, response } = stream(
    `data: ${JSON.stringify({ event: removed, kind: "gateway-event" })}\n\n`
  );
  const gateway = createModuleGatewayClient({
    fetch: () => Promise.resolve(response),
  });
  const after = { contentId: "content", digest: "d1" };
  for await (const event of new ArtifactWorkbookHost(gateway).watch(
    "b",
    after,
    new AbortController().signal
  )) {
    expect(event).toEqual(removed);
    break;
  }
  expect(cancel).toHaveBeenCalledOnce();
  expect(response.body?.locked).toBe(false);
});

it("closes failed and malformed watch responses before reconnecting", async () => {
  const refused = stream();
  const malformed = stream("data: {broken\n\n");
  const responses = [
    new Response(refused.response.body, { status: 503 }),
    malformed.response,
  ];
  const controller = new AbortController();
  const gateway = createModuleGatewayClient({
    fetch: () => {
      const next = responses.shift();
      if (!next) {
        controller.abort();
        return Promise.reject(new Error("no more"));
      }
      return Promise.resolve(next);
    },
  });
  const events = new ArtifactWorkbookHost(gateway, {
    reconnectDelay: () => Promise.resolve(),
  }).watch("b", { contentId: "content", digest: "d1" }, controller.signal);
  const seen: unknown[] = [];
  for await (const event of events) {
    seen.push(event);
  }
  expect(seen).toHaveLength(2);
  expect(seen).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "unavailable", terminal: false }),
    ])
  );
  expect(refused.cancel).toHaveBeenCalledOnce();
  expect(malformed.cancel).toHaveBeenCalledOnce();
});

it("reports a denied watch once and stops reconnecting", async () => {
  const fetchSpy = vi.fn(() =>
    Promise.resolve(new Response(null, { status: 403 }))
  );
  const gateway = createModuleGatewayClient({ fetch: fetchSpy });
  const iterator = new ArtifactWorkbookHost(gateway)
    .watch(
      "b",
      { contentId: "content", digest: "d1" },
      new AbortController().signal
    )
    [Symbol.asyncIterator]();
  expect((await iterator.next()).value).toMatchObject({
    kind: "unavailable",
    terminal: true,
  });
  expect((await iterator.next()).done).toBe(true);
  expect(fetchSpy).toHaveBeenCalledOnce();
});
