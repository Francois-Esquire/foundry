import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, rm } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { onError } from "@orpc/server";
import { RPCHandler as FetchRPCHandler } from "@orpc/server/fetch";
import { RPCHandler as NodeRPCHandler } from "@orpc/server/node";
import type { RouterContext } from "./context";
import type { RemoteDesktopHost } from "./desktop-relay";
import { router } from "./router";

export const DETACHED_RPC_PREFIX = "/rpc";

interface DetachedWorksHandlerOptions {
  readonly allowedOrigins?: readonly string[];
  readonly context: RouterContext;
  readonly desktopRelay?: Pick<RemoteDesktopHost, "available">;
  readonly onError?: (error: unknown) => void;
  readonly token: string;
}

export type DetachedListenTarget =
  | {
      readonly host?: string;
      readonly kind: "tcp";
      readonly port: number;
    }
  | {
      readonly kind: "unix";
      readonly socketPath: string;
    };

interface DetachedWorksServerOptions {
  readonly allowedOrigins?: readonly string[];
  readonly context: RouterContext;
  readonly desktopRelay?: Pick<RemoteDesktopHost, "available">;
  readonly listen: DetachedListenTarget;
  readonly onError?: (error: unknown) => void;
  readonly token?: string;
}

export interface DetachedWorksServer {
  readonly address: string;
  close(): Promise<void>;
  readonly rpcUrl: string;
  readonly token: string;
}

function bearerMatches(
  authorizationHeader: string | null | undefined,
  expectedToken: string
): boolean {
  if (!authorizationHeader?.startsWith("Bearer ")) {
    return false;
  }
  const actual = Buffer.from(
    authorizationHeader.slice("Bearer ".length),
    "utf8"
  );
  const expected = Buffer.from(expectedToken, "utf8");
  if (actual.byteLength !== expected.byteLength) {
    return false;
  }
  return timingSafeEqual(actual, expected);
}

function corsHeaders(
  origin: string | null | undefined,
  allowedOrigins: readonly string[] | undefined
): Record<string, string> {
  if (!(origin && allowedOrigins?.includes(origin))) {
    return {};
  }
  return {
    "access-control-allow-headers": "authorization, content-type",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-origin": origin,
    vary: "origin",
  };
}

function withCors(response: Response, cors: Record<string, string>): Response {
  const entries = Object.entries(cors);
  if (entries.length === 0) {
    return response;
  }
  const headers = new Headers(response.headers);
  for (const [key, value] of entries) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

function isRpcPath(pathname: string): boolean {
  return (
    pathname === DETACHED_RPC_PREFIX ||
    pathname.startsWith(`${DETACHED_RPC_PREFIX}/`)
  );
}

export function createDetachedWorksFetchHandler(
  options: DetachedWorksHandlerOptions
): (request: Request) => Promise<Response> {
  const rpcHandler = new FetchRPCHandler(router, {
    interceptors: [
      onError((error) => {
        options.onError?.(error);
      }),
    ],
  });

  return async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    const cors = corsHeaders(
      request.headers.get("origin"),
      options.allowedOrigins
    );

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: cors, status: 204 });
    }

    if (pathname === "/health" && request.method === "GET") {
      return Response.json(
        {
          desktopAttached: options.desktopRelay?.available() ?? false,
          ok: true,
        },
        { headers: cors }
      );
    }

    if (isRpcPath(pathname)) {
      if (!bearerMatches(request.headers.get("authorization"), options.token)) {
        return Response.json(
          { error: "Unauthorized" },
          { headers: cors, status: 401 }
        );
      }
      const result = await rpcHandler.handle(request, {
        context: options.context,
        prefix: DETACHED_RPC_PREFIX,
      });
      if (!result.matched) {
        return Response.json(
          { error: "Not found" },
          { headers: cors, status: 404 }
        );
      }
      return withCors(result.response, cors);
    }

    return Response.json(
      { error: "Not found" },
      { headers: cors, status: 404 }
    );
  };
}

function writeJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string>
): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    ...headers,
  });
  res.end(JSON.stringify(body));
}

export async function startDetachedWorksServer(
  options: DetachedWorksServerOptions
): Promise<DetachedWorksServer> {
  const token = options.token ?? randomBytes(32).toString("hex");
  const rpcHandler = new NodeRPCHandler(router, {
    interceptors: [
      onError((error) => {
        options.onError?.(error);
      }),
    ],
  });

  if (options.listen.kind === "unix") {
    await rm(options.listen.socketPath, { force: true });
  }

  const server: Server = createServer(
    (req: IncomingMessage, res: ServerResponse) => {
      const origin =
        typeof req.headers.origin === "string" ? req.headers.origin : undefined;
      const cors = corsHeaders(origin, options.allowedOrigins);
      for (const [key, value] of Object.entries(cors)) {
        res.setHeader(key, value);
      }

      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      const rawUrl = req.url ?? "/";
      const { pathname } = new URL(rawUrl, "http://works.local");

      if (pathname === "/health" && req.method === "GET") {
        writeJson(
          res,
          200,
          {
            desktopAttached: options.desktopRelay?.available() ?? false,
            ok: true,
          },
          cors
        );
        return;
      }

      if (
        pathname === DETACHED_RPC_PREFIX ||
        pathname.startsWith(`${DETACHED_RPC_PREFIX}/`)
      ) {
        const authHeader =
          typeof req.headers.authorization === "string"
            ? req.headers.authorization
            : undefined;
        if (!bearerMatches(authHeader, token)) {
          writeJson(res, 401, { error: "Unauthorized" }, cors);
          return;
        }
        rpcHandler
          .handle(req, res, {
            context: options.context,
            prefix: DETACHED_RPC_PREFIX,
          })
          .then((result) => {
            if (!(result.matched || res.writableEnded)) {
              writeJson(res, 404, { error: "Not found" }, cors);
            }
          })
          .catch((error: unknown) => {
            options.onError?.(error);
            if (!res.writableEnded) {
              writeJson(res, 500, { error: "Internal server error" }, cors);
            }
          });
        return;
      }

      writeJson(res, 404, { error: "Not found" }, cors);
    }
  );

  await new Promise<void>((resolve, reject) => {
    const onListenError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onListenError);
      resolve();
    };
    server.once("error", onListenError);
    server.once("listening", onListening);
    if (options.listen.kind === "unix") {
      server.listen(options.listen.socketPath);
    } else {
      server.listen(options.listen.port, options.listen.host ?? "127.0.0.1");
    }
  });

  let address: string;
  let rpcUrl: string;
  if (options.listen.kind === "unix") {
    await chmod(options.listen.socketPath, 0o600);
    address = options.listen.socketPath;
    rpcUrl = `http://works.local${DETACHED_RPC_PREFIX}`;
  } else {
    const bound = server.address() as AddressInfo;
    const host =
      bound.address.includes(":") && !bound.address.startsWith("[")
        ? `[${bound.address}]`
        : bound.address;
    address = `http://${host}:${bound.port}`;
    rpcUrl = `${address}${DETACHED_RPC_PREFIX}`;
  }

  return {
    address,
    async close(): Promise<void> {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        });
      });
      if (options.listen.kind === "unix") {
        await rm(options.listen.socketPath, { force: true });
      }
    },
    rpcUrl,
    token,
  };
}
