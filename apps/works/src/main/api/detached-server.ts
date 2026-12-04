import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, lstat, rm } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { type AddressInfo, createConnection, type Socket } from "node:net";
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

interface SocketIdentity {
  readonly dev: number;
  readonly ino: number;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

const HEADER_SAFE_TOKEN = /^[!-~]+$/;

function assertNonEmptyToken(token: string): void {
  if (!HEADER_SAFE_TOKEN.test(token)) {
    throw new Error(
      "Detached Works server token must be non-empty header-safe ASCII without whitespace"
    );
  }
}

function bearerMatches(
  authorizationHeader: string | null | undefined,
  expectedToken: string
): boolean {
  if (
    expectedToken.length === 0 ||
    !authorizationHeader?.startsWith("Bearer ")
  ) {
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
    "access-control-allow-headers":
      "authorization, content-type, last-event-id",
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

function parsePathname(rawUrl: string): string | undefined {
  try {
    return new URL(rawUrl, "http://works.local").pathname;
  } catch {
    return undefined;
  }
}

function probeUnixSocket(socketPath: string): Promise<"active" | "stale"> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    const finish = (outcome: "active" | "stale" | Error) => {
      socket.removeAllListeners();
      socket.destroy();
      if (outcome instanceof Error) {
        reject(outcome);
      } else {
        resolve(outcome);
      }
    };
    socket.once("connect", () => finish("active"));
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT") {
        finish("stale");
        return;
      }
      finish(error);
    });
  });
}

async function prepareUnixSocketPath(socketPath: string): Promise<void> {
  let existing: Awaited<ReturnType<typeof lstat>>;
  try {
    existing = await lstat(socketPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return;
    }
    throw error;
  }
  if (!existing.isSocket()) {
    throw new Error(
      `Refusing to replace non-socket path for detached server: ${socketPath}`
    );
  }
  const status = await probeUnixSocket(socketPath);
  if (status === "active") {
    throw new Error(
      `Detached Works server socket is already in use: ${socketPath}`
    );
  }
  await rm(socketPath, { force: true });
}

async function unlinkOwnedSocket(
  socketPath: string,
  owner: SocketIdentity
): Promise<void> {
  let current: Awaited<ReturnType<typeof lstat>>;
  try {
    current = await lstat(socketPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return;
    }
    throw error;
  }
  if (
    current.isSocket() &&
    current.dev === owner.dev &&
    current.ino === owner.ino
  ) {
    await rm(socketPath, { force: true });
  }
}

export function createDetachedWorksFetchHandler(
  options: DetachedWorksHandlerOptions
): (request: Request) => Promise<Response> {
  assertNonEmptyToken(options.token);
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

function createNodeRequestListener(options: {
  readonly allowedOrigins?: readonly string[];
  readonly context: RouterContext;
  readonly desktopRelay?: Pick<RemoteDesktopHost, "available">;
  readonly onError?: (error: unknown) => void;
  readonly rpcHandler: NodeRPCHandler<RouterContext>;
  readonly token: string;
}): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const origin =
      typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    const cors = corsHeaders(origin, options.allowedOrigins);

    if (req.method === "OPTIONS") {
      res.writeHead(204, cors);
      res.end();
      return;
    }

    const pathname = parsePathname(req.url ?? "/");
    if (pathname === undefined) {
      writeJson(res, 400, { error: "Bad request" }, cors);
      return;
    }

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

    if (!isRpcPath(pathname)) {
      writeJson(res, 404, { error: "Not found" }, cors);
      return;
    }

    handleNodeRpcRequest(req, res, cors, options);
  };
}

function handleNodeRpcRequest(
  req: IncomingMessage,
  res: ServerResponse,
  cors: Record<string, string>,
  options: {
    readonly context: RouterContext;
    readonly onError?: (error: unknown) => void;
    readonly rpcHandler: NodeRPCHandler<RouterContext>;
    readonly token: string;
  }
): void {
  const authHeader =
    typeof req.headers.authorization === "string"
      ? req.headers.authorization
      : undefined;
  if (!bearerMatches(authHeader, options.token)) {
    writeJson(res, 401, { error: "Unauthorized" }, cors);
    return;
  }
  for (const [key, value] of Object.entries(cors)) {
    res.setHeader(key, value);
  }
  options.rpcHandler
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
}

export async function startDetachedWorksServer(
  options: DetachedWorksServerOptions
): Promise<DetachedWorksServer> {
  const token = options.token ?? randomBytes(32).toString("hex");
  assertNonEmptyToken(token);
  const rpcHandler = new NodeRPCHandler(router, {
    interceptors: [
      onError((error) => {
        options.onError?.(error);
      }),
    ],
  });

  if (options.listen.kind === "unix") {
    await prepareUnixSocketPath(options.listen.socketPath);
  }

  const server: Server = createServer(
    createNodeRequestListener({
      ...(options.allowedOrigins === undefined
        ? {}
        : { allowedOrigins: options.allowedOrigins }),
      context: options.context,
      ...(options.desktopRelay === undefined
        ? {}
        : { desktopRelay: options.desktopRelay }),
      ...(options.onError === undefined ? {} : { onError: options.onError }),
      rpcHandler,
      token,
    })
  );

  const sockets = new Set<Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
    });
  });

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

  let socketOwner: SocketIdentity | undefined;
  let closing: Promise<void> | undefined;
  const closeServer = (): Promise<void> => {
    closing ??= (async () => {
      try {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error && errorCode(error) !== "ERR_SERVER_NOT_RUNNING") {
              reject(error);
            } else {
              resolve();
            }
          });
          server.closeAllConnections();
          for (const socket of sockets) {
            socket.destroy();
          }
        });
      } finally {
        if (options.listen.kind === "unix" && socketOwner !== undefined) {
          await unlinkOwnedSocket(options.listen.socketPath, socketOwner);
        }
      }
    })();
    return closing;
  };

  let address: string;
  let rpcUrl: string;
  try {
    if (options.listen.kind === "unix") {
      const info = await lstat(options.listen.socketPath);
      socketOwner = { dev: info.dev, ino: info.ino };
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
  } catch (error) {
    await closeServer().catch(() => undefined);
    throw error;
  }

  return {
    address,
    close: closeServer,
    rpcUrl,
    token,
  };
}
