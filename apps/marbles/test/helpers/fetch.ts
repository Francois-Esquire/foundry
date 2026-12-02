import { onTestFinished } from "vitest";
import type { Fetch } from "~/lib/schedule/monitor";

export type FetchReply = () => Response | Promise<Response>;

export function jsonResponse(value: unknown, status = 200): FetchReply {
  return () => new Response(JSON.stringify(value), { status });
}

export function stubFetch(replies: FetchReply[]): {
  readonly calls: RequestInit[];
  readonly fetch: Fetch;
} {
  const queue = [...replies];
  const calls: RequestInit[] = [];
  const fetchImpl: Fetch = (_url, init) => {
    calls.push(init);
    const next = queue.shift();
    if (!next) {
      throw new Error("no reply queued");
    }
    return Promise.resolve(next());
  };
  return { calls, fetch: fetchImpl };
}

export function withGlobalFetch(input: Fetch | FetchReply[]): {
  readonly calls: RequestInit[];
  restore(): void;
} {
  const original = globalThis.fetch;
  const stubbed = Array.isArray(input)
    ? stubFetch(input)
    : { calls: [] as RequestInit[], fetch: input };
  let restored = false;
  const restore = (): void => {
    if (!restored) {
      restored = true;
      globalThis.fetch = original;
    }
  };
  globalThis.fetch = Object.assign(
    (request: string | URL | Request, init?: RequestInit) =>
      stubbed.fetch(
        typeof request === "string" ? request : String(request),
        init ?? {}
      ),
    { preconnect: original.preconnect }
  ) as typeof globalThis.fetch;
  onTestFinished(restore);
  return { calls: stubbed.calls, restore };
}
