import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import {
  createServer,
  type Server as HttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { JsonRpcError } from "../harness/json-rpc";
import { createMcpToolServer } from "../harness/mcp-tool-server";
import { nonEmpty, record } from "../harness/payload";
import type {
  AcpMcpBridgeContext,
  AcpMcpBridgeFactory,
  AcpMcpBridgeSession,
  AcpMcpEnvVariable,
  AcpMcpServerDescriptor,
  AcpMcpTransportMode,
  AcpProtocolCapabilities,
} from "./types";

const MAX_CONNECTIONS = 16;
const MAX_IN_FLIGHT_REQUESTS = 32;
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
const INVALID_PARAMS_CODE = -32_602;
const SERVER_ERROR_CODE = -32_000;
const MCP_ENDPOINT_PATH = "/mcp";
const BEARER_PREFIX = "Bearer ";
const MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;

export interface NodeAcpMcpBridgeOptions {
  readonly stdioBridgeCommand?: string;
}

interface PendingMcpCall {
  readonly reject: (error: Error) => void;
  readonly resolve: (result: unknown) => void;
}

class InProcessMcpTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: <T extends JSONRPCMessage>(message: T) => void;
  sessionId?: string;
  private readonly pending = new Map<number, PendingMcpCall>();
  private nextId = 1;
  private closed: boolean;

  constructor() {
    this.closed = false;
  }

  async start(): Promise<void> {
    return undefined;
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const payload = record(message);
    if ("method" in payload || typeof payload.id !== "number") {
      return;
    }
    const entry = this.pending.get(payload.id);
    if (!entry) {
      return;
    }
    this.pending.delete(payload.id);
    if (payload.error !== undefined && payload.error !== null) {
      const err = record(payload.error);
      const code = typeof err.code === "number" ? err.code : SERVER_ERROR_CODE;
      const text =
        typeof err.message === "string"
          ? err.message
          : "MCP server returned an error.";
      entry.reject(new JsonRpcError(code, text));
      return;
    }
    entry.resolve(payload.result ?? null);
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const error = new JsonRpcError(
      SERVER_ERROR_CODE,
      "MCP-over-ACP connection closed."
    );
    for (const entry of this.pending.values()) {
      entry.reject(error);
    }
    this.pending.clear();
    this.onclose?.();
  }

  dispatchRequest(method: string, params: unknown): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(
        new JsonRpcError(SERVER_ERROR_CODE, "MCP-over-ACP connection closed.")
      );
    }
    const id = this.nextId;
    this.nextId += 1;
    const message: Record<string, unknown> = {
      id,
      jsonrpc: "2.0",
      method,
      ...(params === undefined || params === null ? {} : { params }),
    };
    const promise = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { reject, resolve });
    });
    this.onmessage?.(message as unknown as JSONRPCMessage);
    return promise;
  }

  dispatchNotification(method: string, params: unknown): void {
    if (this.closed) {
      return;
    }
    const message: Record<string, unknown> = {
      jsonrpc: "2.0",
      method,
      ...(params === undefined || params === null ? {} : { params }),
    };
    this.onmessage?.(message as unknown as JSONRPCMessage);
  }
}

function buildMcpServer(context: AcpMcpBridgeContext): Server {
  return createMcpToolServer({
    agentId: context.agentId,
    onDeferredInterrupt: context.onDeferredInterrupt,
    recordStep: (call) => context.recordStep(call, { deduplicate: false }),
    report: context.report,
    run: context.run,
    serverName: context.serverName,
    streamingUnsupportedMessage:
      "Streaming host tools are not supported by ACP.",
  });
}

function resolveTransportMode(
  requested: AcpMcpTransportMode,
  capabilities: AcpProtocolCapabilities
): Exclude<AcpMcpTransportMode, "auto"> {
  if (requested === "acp") {
    if (!capabilities.mcpAcp) {
      throw new Error(
        'ACP agent does not support MCP-over-ACP (mcpCapabilities.acp); host tools cannot be bridged with mcpTransport "acp".'
      );
    }
    return "acp";
  }
  if (requested !== "auto") {
    return requested;
  }
  if (capabilities.mcpAcp) {
    return "acp";
  }
  if (capabilities.mcpHttp) {
    return "http";
  }
  return "stdio";
}

function createMcpOverAcpSession(
  initialContext: AcpMcpBridgeContext
): AcpMcpBridgeSession {
  const connections = new Map<
    string,
    { server: Server; transport: InProcessMcpTransport }
  >();
  let currentContext: AcpMcpBridgeContext | undefined = initialContext;
  const serverId = initialContext.serverName;
  let pendingConnects = 0;
  let inFlightMessages = 0;
  let closed = false;

  return {
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      currentContext = undefined;
      const entries = [...connections.values()];
      connections.clear();
      await Promise.all(
        entries.map(async ({ server, transport }) => {
          await transport.close().catch(() => undefined);
          await server.close().catch(() => undefined);
        })
      );
    },
    async handleConnect(params) {
      const liveContext = currentContext;
      if (closed || liveContext === undefined) {
        throw new JsonRpcError(SERVER_ERROR_CODE, "MCP bridge is closed.");
      }
      const requestedServerId = nonEmpty(params.serverId);
      if (requestedServerId !== serverId) {
        throw new JsonRpcError(
          INVALID_PARAMS_CODE,
          `Unknown ACP MCP server "${String(params.serverId ?? "")}".`
        );
      }
      if (connections.size + pendingConnects >= MAX_CONNECTIONS) {
        throw new JsonRpcError(
          SERVER_ERROR_CODE,
          "Too many MCP-over-ACP connections."
        );
      }
      pendingConnects += 1;
      const transport = new InProcessMcpTransport();
      const server = buildMcpServer(liveContext);
      try {
        await server.connect(transport);
        if (closed || currentContext === undefined) {
          await transport.close().catch(() => undefined);
          await server.close().catch(() => undefined);
          throw new JsonRpcError(SERVER_ERROR_CODE, "MCP bridge is closed.");
        }
        const connectionId = randomUUID();
        connections.set(connectionId, { server, transport });
        return { connectionId };
      } catch (error) {
        await transport.close().catch(() => undefined);
        await server.close().catch(() => undefined);
        throw error;
      } finally {
        pendingConnects -= 1;
      }
    },
    async handleDisconnect(params) {
      const connectionId = nonEmpty(params.connectionId);
      if (connectionId === undefined) {
        throw new JsonRpcError(INVALID_PARAMS_CODE, "Missing connectionId.");
      }
      const entry = connections.get(connectionId);
      if (!entry) {
        throw new JsonRpcError(
          INVALID_PARAMS_CODE,
          `Unknown MCP-over-ACP connection "${connectionId}".`
        );
      }
      connections.delete(connectionId);
      await entry.transport.close().catch(() => undefined);
      await entry.server.close().catch(() => undefined);
      return {};
    },
    async handleMessage(params, isNotification) {
      if (closed || currentContext === undefined) {
        throw new JsonRpcError(SERVER_ERROR_CODE, "MCP bridge is not active.");
      }
      const connectionId = nonEmpty(params.connectionId);
      if (connectionId === undefined) {
        throw new JsonRpcError(INVALID_PARAMS_CODE, "Missing connectionId.");
      }
      const method = nonEmpty(params.method);
      if (method === undefined) {
        throw new JsonRpcError(INVALID_PARAMS_CODE, "Missing MCP method.");
      }
      const entry = connections.get(connectionId);
      if (!entry) {
        throw new JsonRpcError(
          INVALID_PARAMS_CODE,
          `Unknown MCP-over-ACP connection "${connectionId}".`
        );
      }
      const serialized = JSON.stringify(params.params ?? null);
      if (
        serialized !== undefined &&
        Buffer.byteLength(serialized, "utf8") > MAX_MESSAGE_BYTES
      ) {
        throw new JsonRpcError(
          INVALID_PARAMS_CODE,
          "MCP-over-ACP payload exceeded size limit."
        );
      }
      if (inFlightMessages >= MAX_IN_FLIGHT_REQUESTS) {
        throw new JsonRpcError(
          SERVER_ERROR_CODE,
          "Too many in-flight MCP requests."
        );
      }
      inFlightMessages += 1;
      try {
        if (isNotification) {
          entry.transport.dispatchNotification(method, params.params);
          return;
        }
        return await entry.transport.dispatchRequest(method, params.params);
      } finally {
        inFlightMessages -= 1;
      }
    },
    mcpServers: [
      {
        name: initialContext.serverName,
        serverId,
        type: "acp",
      },
    ],
    async rebind(nextContext) {
      if (closed) {
        throw new JsonRpcError(SERVER_ERROR_CODE, "MCP bridge is closed.");
      }
      currentContext = nextContext;
      for (const [connectionId, entry] of [...connections.entries()]) {
        const previousServer = entry.server;
        const previousTransport = entry.transport;
        const nextTransport = new InProcessMcpTransport();
        const nextServer = buildMcpServer(nextContext);
        try {
          await nextServer.connect(nextTransport);
        } catch (error) {
          await nextTransport.close().catch(() => undefined);
          await nextServer.close().catch(() => undefined);
          throw error;
        }
        if (closed || connections.get(connectionId) !== entry) {
          await nextTransport.close().catch(() => undefined);
          await nextServer.close().catch(() => undefined);
          if (closed) {
            throw new JsonRpcError(SERVER_ERROR_CODE, "MCP bridge is closed.");
          }
          continue;
        }
        entry.server = nextServer;
        entry.transport = nextTransport;
        await previousTransport.close().catch(() => undefined);
        await previousServer.close().catch(() => undefined);
      }
    },
    serverName: initialContext.serverName,
    suspend() {
      currentContext = undefined;
    },
  };
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function verifyBearerToken(
  authorization: string | undefined,
  expectedDigest: Buffer
): boolean {
  if (
    typeof authorization !== "string" ||
    !authorization.startsWith(BEARER_PREFIX)
  ) {
    return false;
  }
  const presented = authorization.slice(BEARER_PREFIX.length);
  if (presented.length === 0) {
    return false;
  }
  return timingSafeEqual(sha256Digest(presented), expectedDigest);
}

function writeStatus(
  res: ServerResponse,
  statusCode: number,
  message: string
): void {
  if (res.headersSent) {
    return;
  }
  res.statusCode = statusCode;
  res.setHeader("content-type", "text/plain; charset=utf-8");
  res.end(message);
}

interface LoopbackHttpHandle {
  close(): Promise<void>;
  readonly port: number;
  readonly token: string;
  readonly url: string;
}

async function startLoopbackHttpServer(
  context: AcpMcpBridgeContext
): Promise<LoopbackHttpHandle> {
  const token = randomBytes(32).toString("hex");
  const expectedDigest = sha256Digest(token);
  const sockets = new Set<Socket>();
  const sessions = new Map<
    string,
    {
      readonly server: Server;
      readonly transport: StreamableHTTPServerTransport;
    }
  >();
  let boundPort = 0;
  let pendingInits = 0;
  let inFlightRequests = 0;
  let closed = false;

  const handleSessionInit = async (
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> => {
    if (req.method !== "POST") {
      writeStatus(res, 400, "Missing MCP session header");
      return;
    }
    if (sessions.size + pendingInits >= MAX_CONNECTIONS) {
      writeStatus(res, 429, "Too many MCP sessions");
      return;
    }
    pendingInits += 1;
    let initializedId: string | undefined;
    const server = buildMcpServer(context);
    const transport = new StreamableHTTPServerTransport({
      enableJsonResponse: true,
      maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
      onsessionclosed: (closedId) => {
        sessions.delete(closedId);
        server.close().catch(() => undefined);
      },
      onsessioninitialized: (nextId) => {
        initializedId = nextId;
        if (!closed) {
          sessions.set(nextId, { server, transport });
        }
      },
      sessionIdGenerator: () => randomUUID(),
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } finally {
      pendingInits -= 1;
      if (closed || initializedId === undefined) {
        if (initializedId !== undefined) {
          sessions.delete(initializedId);
        }
        await transport.close().catch(() => undefined);
        await server.close().catch(() => undefined);
      }
    }
  };

  const handleRequest = async (
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> => {
    if (closed) {
      writeStatus(res, 503, "Service Unavailable");
      return;
    }
    const expectedHost = `127.0.0.1:${boundPort}`;
    if (req.headers.host !== expectedHost || req.headers.origin !== undefined) {
      writeStatus(res, 403, "Forbidden");
      return;
    }
    const { pathname } = new URL(req.url ?? "/", `http://${expectedHost}`);
    if (pathname !== MCP_ENDPOINT_PATH) {
      writeStatus(res, 404, "Not Found");
      return;
    }
    if (!verifyBearerToken(req.headers.authorization, expectedDigest)) {
      writeStatus(res, 401, "Unauthorized");
      return;
    }
    const dispatch = async (): Promise<void> => {
      const sessionHeader = req.headers["mcp-session-id"];
      const sessionId =
        typeof sessionHeader === "string" ? sessionHeader.trim() : undefined;
      if (sessionId !== undefined && sessionId.length > 0) {
        const existing = sessions.get(sessionId);
        if (!existing) {
          writeStatus(res, 404, "Unknown MCP session");
          return;
        }
        await existing.transport.handleRequest(req, res);
        return;
      }
      await handleSessionInit(req, res);
    };
    if (req.method === "DELETE") {
      await dispatch();
      return;
    }
    if (inFlightRequests >= MAX_IN_FLIGHT_REQUESTS) {
      writeStatus(res, 429, "Too many in-flight MCP requests");
      return;
    }
    inFlightRequests += 1;
    try {
      await dispatch();
    } finally {
      inFlightRequests -= 1;
    }
  };

  const httpServer: HttpServer = createServer((req, res) => {
    handleRequest(req, res).catch(() => {
      writeStatus(res, 500, "MCP server error");
    });
  });

  httpServer.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      httpServer.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      httpServer.off("error", onError);
      resolve();
    };
    httpServer.once("error", onError);
    httpServer.once("listening", onListening);
    httpServer.listen(0, "127.0.0.1");
  });

  const address = httpServer.address() as AddressInfo | null;
  if (!address || typeof address.port !== "number") {
    httpServer.close();
    throw new Error("Failed to bind loopback MCP HTTP server.");
  }
  boundPort = address.port;

  return {
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      const active = [...sessions.values()];
      sessions.clear();
      await Promise.all(
        active.map(async ({ server, transport }) => {
          await transport.close().catch(() => undefined);
          await server.close().catch(() => undefined);
        })
      );
      for (const socket of sockets) {
        socket.destroy();
      }
      sockets.clear();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
    },
    port: boundPort,
    token,
    url: `http://127.0.0.1:${boundPort}${MCP_ENDPOINT_PATH}`,
  };
}

async function createHttpMcpSession(
  context: AcpMcpBridgeContext
): Promise<AcpMcpBridgeSession> {
  const server = await startLoopbackHttpServer(context);
  return {
    close: () => server.close(),
    mcpServers: [
      {
        headers: [{ name: "Authorization", value: `Bearer ${server.token}` }],
        name: context.serverName,
        type: "http",
        url: server.url,
      },
    ],
    serverName: context.serverName,
  };
}

const STDIO_BRIDGE_SCRIPT = `
const url = process.env.FOUNDRY_MCP_URL;
const token = process.env.FOUNDRY_MCP_TOKEN;
if (!url || !token) {
  process.exit(1);
}
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const SHUTDOWN_DELETE_TIMEOUT_MS = 1000;
let sessionId = undefined;
let protocolVersion = undefined;
let buffer = "";
let initGate = Promise.resolve();
let closing = false;
const inFlightControllers = new Set();
const inFlightTasks = new Set();

function writeJson(value) {
  process.stdout.write(JSON.stringify(value) + "\\n");
}

function parseSsePayloads(text) {
  const payloads = [];
  const blocks = text.split(/\\r?\\n\\r?\\n/);
  for (const block of blocks) {
    const dataLines = [];
    for (const line of block.split(/\\r?\\n/)) {
      if (!line.startsWith("data:")) continue;
      dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) continue;
    const joined = dataLines.join("\\n").trim();
    if (joined) {
      payloads.push(JSON.parse(joined));
    }
  }
  return payloads;
}

async function forwardMessage(message, hasId) {
  const controller = new AbortController();
  inFlightControllers.add(controller);
  const headers = {
    accept: "application/json, text/event-stream",
    authorization: "Bearer " + token,
    "content-type": "application/json",
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  if (protocolVersion) headers["mcp-protocol-version"] = protocolVersion;
  try {
    const response = await fetch(url, {
      body: JSON.stringify(message),
      headers,
      method: "POST",
      signal: controller.signal,
    });
    const returnedSession = response.headers.get("mcp-session-id");
    if (returnedSession) sessionId = returnedSession;
    if (response.status === 202) {
      await response.arrayBuffer().catch(() => undefined);
      return;
    }
    if (!response.ok) {
      await response.arrayBuffer().catch(() => undefined);
      if (hasId) {
        writeJson({
          error: { code: -32000, message: "MCP endpoint returned HTTP " + response.status + "." },
          id: message.id,
          jsonrpc: "2.0",
        });
      }
      return;
    }
    const contentType = response.headers.get("content-type") || "";
    const body = await response.text();
    if (!body.trim()) return;
    const payloads = contentType.includes("text/event-stream")
      ? parseSsePayloads(body)
      : [JSON.parse(body)];
    for (const payload of payloads) {
      if (
        payload &&
        typeof payload === "object" &&
        payload.result &&
        typeof payload.result === "object" &&
        typeof payload.result.protocolVersion === "string"
      ) {
        protocolVersion = payload.result.protocolVersion;
      }
      writeJson(payload);
    }
  } catch {
    if (hasId && !closing) {
      writeJson({
        error: { code: -32000, message: "MCP bridge transport failed." },
        id: message.id,
        jsonrpc: "2.0",
      });
    }
  } finally {
    inFlightControllers.delete(controller);
  }
}

function enqueueLine(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const hasId =
    message !== null &&
    typeof message === "object" &&
    (typeof message.id === "string" || typeof message.id === "number");
  const isInitialize =
    message !== null &&
    typeof message === "object" &&
    message.method === "initialize";
  const task = (isInitialize
    ? initGate.then(() => forwardMessage(message, hasId))
    : initGate.then(() => forwardMessage(message, hasId))
  ).catch(() => undefined);
  if (isInitialize) {
    initGate = task;
  }
  inFlightTasks.add(task);
  task.finally(() => {
    inFlightTasks.delete(task);
  });
}

async function shutdown(abortPending) {
  if (closing) return;
  closing = true;
  if (abortPending) {
    for (const controller of inFlightControllers) {
      controller.abort();
    }
  } else {
    await Promise.allSettled([...inFlightTasks]);
  }
  if (sessionId) {
    const headers = {
      authorization: "Bearer " + token,
      "mcp-session-id": sessionId,
    };
    if (protocolVersion) headers["mcp-protocol-version"] = protocolVersion;
    const deleteController = new AbortController();
    const timer = setTimeout(() => deleteController.abort(), SHUTDOWN_DELETE_TIMEOUT_MS);
    await fetch(url, {
      headers,
      method: "DELETE",
      signal: deleteController.signal,
    }).catch(() => undefined);
    clearTimeout(timer);
  }
  process.exit(0);
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  if (Buffer.byteLength(buffer, "utf8") > MAX_LINE_BYTES) {
    process.exit(1);
  }
  const lines = buffer.split("\\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed) {
      enqueueLine(trimmed);
    }
  }
});
process.stdin.on("end", () => {
  const trimmed = buffer.trim();
  buffer = "";
  if (trimmed) {
    enqueueLine(trimmed);
  }
  shutdown(false).catch(() => process.exit(0));
});
process.on("SIGTERM", () => {
  shutdown(true).catch(() => process.exit(0));
});
process.on("SIGINT", () => {
  shutdown(true).catch(() => process.exit(0));
});
`.trimStart();

async function createStdioMcpSession(
  context: AcpMcpBridgeContext,
  options: NodeAcpMcpBridgeOptions
): Promise<AcpMcpBridgeSession> {
  const http = await startLoopbackHttpServer(context);
  let tempDir: string | undefined;
  let closed = false;
  try {
    tempDir = await mkdtemp(join(tmpdir(), "foundry-acp-mcp-"));
    await chmod(tempDir, 0o700);
    const scriptPath = join(tempDir, "bridge.mjs");
    await writeFile(scriptPath, STDIO_BRIDGE_SCRIPT, {
      encoding: "utf8",
      mode: 0o600,
    });
    const command = options.stdioBridgeCommand ?? process.execPath;
    const env: AcpMcpEnvVariable[] = [
      { name: "FOUNDRY_MCP_URL", value: http.url },
      { name: "FOUNDRY_MCP_TOKEN", value: http.token },
      ...(options.stdioBridgeCommand === undefined &&
      "electron" in process.versions
        ? [{ name: "ELECTRON_RUN_AS_NODE", value: "1" }]
        : []),
    ];
    const descriptor: AcpMcpServerDescriptor = {
      args: [scriptPath],
      command,
      env,
      name: context.serverName,
      ...(context.capabilities.protocolVersion >= 2 ? { type: "stdio" } : {}),
    };
    return {
      async close() {
        if (closed) {
          return;
        }
        closed = true;
        await http.close().catch(() => undefined);
        if (tempDir !== undefined) {
          const dir = tempDir;
          tempDir = undefined;
          await rm(dir, { force: true, recursive: true }).catch(
            () => undefined
          );
        }
      },
      mcpServers: [descriptor],
      serverName: context.serverName,
    };
  } catch (error) {
    await http.close().catch(() => undefined);
    if (tempDir !== undefined) {
      await rm(tempDir, { force: true, recursive: true }).catch(
        () => undefined
      );
    }
    throw error;
  }
}

export function createNodeAcpMcpBridge(
  options: NodeAcpMcpBridgeOptions = {}
): AcpMcpBridgeFactory {
  return async (context) => {
    const mode = resolveTransportMode(
      context.mcpTransport,
      context.capabilities
    );
    switch (mode) {
      case "acp":
        return createMcpOverAcpSession(context);
      case "http":
        return await createHttpMcpSession(context);
      default:
        return await createStdioMcpSession(context, options);
    }
  };
}
