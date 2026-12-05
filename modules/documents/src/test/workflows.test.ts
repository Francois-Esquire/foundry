// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

function mountWorkflowDom(): void {
  document.body.innerHTML = [
    '<p id="status"></p>',
    '<p id="run"></p>',
    '<button disabled id="cancel" type="button">Cancel</button>',
    '<input id="count" type="number" value="5">',
    '<input id="interval" type="number" value="500">',
    '<button id="ticker" type="button">Start</button>',
    '<button id="list" type="button">List</button>',
    '<ul id="files"></ul>',
    '<p id="summary"></p>',
  ].join("");
}

function makeDroppingSseResponse(tick: number): Response {
  const payload = `data: ${JSON.stringify({
    event: {
      error: null,
      execution: "exec-reconnect",
      output: null,
      progress: { count: 5, tick },
      status: "running",
      workflow: "works.examples.ticker",
    },
    kind: "gateway-event",
  })}\n\n`;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream" },
    status: 200,
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
  document.body.innerHTML = "";
  delete document.body.dataset.status;
  delete document.body.dataset.tick;
  delete document.body.dataset.execution;
  delete document.body.dataset.error;
  delete document.body.dataset.ready;
});

describe("Workflows view reconnect guard", () => {
  it("stops reconnecting after bounded attempts and reports unwatched", async () => {
    vi.useFakeTimers();
    mountWorkflowDom();

    let watchCalls = 0;
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/_module/execution") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              output: { execution: "exec-reconnect", status: "running" },
            }),
            {
              headers: { "content-type": "application/json" },
              status: 200,
            }
          )
        );
      }
      if (url.startsWith("/_module/execution/watch")) {
        watchCalls += 1;
        return Promise.resolve(makeDroppingSseResponse(watchCalls));
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    await import("../workflows");
    const tickerButton = document.getElementById("ticker") as HTMLButtonElement;
    tickerButton.click();

    await vi.runAllTimersAsync();

    expect(watchCalls, "1 initial watch + 5 bounded reconnect attempts").toBe(
      6
    );
    expect(document.body.dataset.status, "marked unwatched after cap").toBe(
      "unwatched"
    );
    expect(
      document.getElementById("status")?.textContent,
      "reports unwatched status"
    ).toBe("This app can no longer follow the workflow");
  });
});
