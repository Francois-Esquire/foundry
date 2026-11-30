import http from "node:http";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { RouterClient } from "@orpc/server";
import type { AppRouter } from "./router";

interface DetachedWorksClientOptions {
  readonly fetch?: typeof fetch;
  readonly token: string;
  readonly url: string;
}

export function createDetachedWorksClient(
  options: DetachedWorksClientOptions
): RouterClient<AppRouter> {
  const link = new RPCLink({
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    headers: () => ({
      authorization: `Bearer ${options.token}`,
    }),
    url: options.url,
  });
  return createORPCClient(link);
}

function toFetchHeaders(raw: http.IncomingHttpHeaders): Headers {
  const responseHeaders = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        responseHeaders.append(key, item);
      }
    } else if (value !== undefined) {
      responseHeaders.set(key, value);
    }
  }
  return responseHeaders;
}

export function createUnixSocketFetch(socketPath: string): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const body =
      request.body === null
        ? undefined
        : Buffer.from(await request.arrayBuffer());
    const headers: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      headers[key] = value;
    });
    if (body !== undefined) {
      headers["content-length"] = String(body.byteLength);
    }

    return await new Promise<Response>((resolve, reject) => {
      const req = http.request(
        {
          headers,
          method: request.method,
          path: `${url.pathname}${url.search}`,
          socketPath,
        },
        (res) => {
          const responseHeaders = toFetchHeaders(res.headers);
          const stream = new ReadableStream<Uint8Array>({
            cancel() {
              res.destroy();
            },
            start(controller) {
              res.on("data", (chunk: Buffer) => {
                controller.enqueue(new Uint8Array(chunk));
              });
              res.on("end", () => {
                controller.close();
              });
              res.on("error", (error) => {
                controller.error(error);
              });
            },
          });
          resolve(
            new Response(stream, {
              headers: responseHeaders,
              status: res.statusCode ?? 200,
              statusText: res.statusMessage ?? "",
            })
          );
        }
      );

      const onAbort = () => {
        req.destroy(request.signal.reason ?? new Error("Request aborted"));
      };
      if (request.signal.aborted) {
        onAbort();
        return;
      }
      request.signal.addEventListener("abort", onAbort, { once: true });
      req.on("error", (error) => {
        request.signal.removeEventListener("abort", onAbort);
        reject(error);
      });
      req.on("close", () => {
        request.signal.removeEventListener("abort", onAbort);
      });
      if (body !== undefined) {
        req.write(body);
      }
      req.end();
    });
  }) as typeof fetch;
}
