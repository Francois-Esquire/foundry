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

function abortReason(signal: AbortSignal): unknown {
  return (
    signal.reason ??
    new DOMException("The operation was aborted.", "AbortError")
  );
}

function isNullBodyResponse(method: string, status: number): boolean {
  return (
    method === "HEAD" || status === 204 || status === 205 || status === 304
  );
}

export function createUnixSocketFetch(socketPath: string): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.signal.aborted) {
      throw abortReason(request.signal);
    }
    const url = new URL(request.url);
    const body =
      request.body === null
        ? undefined
        : Buffer.from(await request.arrayBuffer());
    if (request.signal.aborted) {
      throw abortReason(request.signal);
    }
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
          const status = res.statusCode ?? 200;
          const statusText = res.statusMessage ?? "";
          if (isNullBodyResponse(request.method, status)) {
            request.signal.removeEventListener("abort", onAbort);
            res.resume();
            try {
              resolve(
                new Response(null, {
                  headers: responseHeaders,
                  status,
                  statusText,
                })
              );
            } catch (error) {
              res.destroy();
              reject(error);
            }
            return;
          }

          let settled = false;
          const stream = new ReadableStream<Uint8Array>({
            cancel() {
              settled = true;
              request.signal.removeEventListener("abort", onAbort);
              res.destroy();
            },
            pull() {
              if (!settled) {
                res.resume();
              }
            },
            start(controller) {
              const finishClose = () => {
                if (settled) {
                  return;
                }
                settled = true;
                request.signal.removeEventListener("abort", onAbort);
                controller.close();
              };
              const finishError = (error: unknown) => {
                if (settled) {
                  return;
                }
                settled = true;
                request.signal.removeEventListener("abort", onAbort);
                controller.error(error);
              };

              res.on("data", (chunk: Buffer) => {
                if (!settled) {
                  controller.enqueue(new Uint8Array(chunk));
                  if ((controller.desiredSize ?? 0) <= 0) {
                    res.pause();
                  }
                }
              });
              res.on("end", finishClose);
              res.on("error", finishError);
              res.on("close", () => {
                if (res.complete) {
                  finishClose();
                } else {
                  finishError(
                    request.signal.aborted
                      ? abortReason(request.signal)
                      : new Error("Unix socket response closed prematurely")
                  );
                }
              });
            },
          });
          try {
            resolve(
              new Response(stream, {
                headers: responseHeaders,
                status,
                statusText,
              })
            );
          } catch (error) {
            settled = true;
            request.signal.removeEventListener("abort", onAbort);
            res.destroy();
            reject(error);
          }
        }
      );

      const onAbort = () => {
        const reason = abortReason(request.signal);
        req.destroy(
          reason instanceof Error ? reason : new Error(String(reason))
        );
      };
      req.on("error", (error) => {
        request.signal.removeEventListener("abort", onAbort);
        reject(error);
      });
      req.on("close", () => {
        request.signal.removeEventListener("abort", onAbort);
      });
      request.signal.addEventListener("abort", onAbort, { once: true });
      if (body !== undefined) {
        req.write(body);
      }
      req.end();
    });
  }) as typeof fetch;
}
