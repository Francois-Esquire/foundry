import type { MCPClient, MCPClientConfig, MCPTransport } from "@ai-sdk/mcp";
import { createMCPClient, ElicitationRequestSchema } from "@ai-sdk/mcp";
import type { ToolSet } from "ai";

import type { Capability } from "../authorization/capability";
import { tagTool } from "../harness/tool-registration";
import type {
  McpClientOptions,
  McpElicitationHandler,
  McpLogMessage,
  ResolveMcpHeaders,
  SpawnStdio,
} from "./client-options";
import { McpEmitter } from "./emitter";
import type {
  McpClientStatus,
  McpPrompt,
  McpPromptMessage,
  McpResource,
  McpResourceContent,
  McpServerDefinition,
  McpServerState,
  McpServerSummary,
} from "./server-definition";
import { validateRemoteMcpUrl } from "./url-guard";

export interface McpClientEvents {
  log: McpLogMessage;
  status: McpClient;
  tools: McpClient;
}

interface Notification {
  method: string;
  params?: Record<string, unknown>;
}

const DEFAULT_RETRY_COOLDOWN_MS = 30_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESOURCE_BYTES = 1_048_576;
const ENCODER = new TextEncoder();
const BASE64_PADDING = /[=]+$/;

function tapNotifications(
  transport: MCPTransport,
  handle: (notification: Notification) => void
): void {
  const forward = transport.onmessage;
  transport.onmessage = (message) => {
    if ("method" in message && !("id" in message)) {
      handle(message);
      return;
    }
    forward?.(message);
  };
}

function toPromptMessage(message: {
  role: "user" | "assistant";
  content: { type: string } & Record<string, unknown>;
}): McpPromptMessage {
  const { content } = message;
  if (content.type === "text" && typeof content.text === "string") {
    return {
      content: { text: content.text, type: "text" },
      role: message.role,
    };
  }
  if (
    content.type === "image" &&
    typeof content.data === "string" &&
    typeof content.mimeType === "string"
  ) {
    return {
      content: {
        data: content.data,
        mimeType: content.mimeType,
        type: "image",
      },
      role: message.role,
    };
  }
  if (content.type === "resource" && typeof content.resource === "object") {
    return {
      content: {
        resource: content.resource as McpResourceContent,
        type: "resource",
      },
      role: message.role,
    };
  }
  return {
    content: { text: JSON.stringify(content), type: "text" },
    role: message.role,
  };
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : String(value);
}

function connectionSignature(c: McpServerDefinition): string {
  const { transport } = c;
  return transport.kind === "remote"
    ? JSON.stringify({
        hasAuth: transport.authProvider !== undefined,
        headers: transport.headers ?? {},
        kind: transport.kind,
        protocol: transport.protocol,
        url: transport.url,
      })
    : JSON.stringify({
        args: transport.args ?? [],
        command: transport.command,
        cwd: transport.cwd,
        env: transport.env ?? {},
        kind: transport.kind,
      });
}

function summarizeServer(c: McpServerDefinition): McpServerSummary {
  const metadata = {
    description: c.description,
    id: c.id,
    name: c.name,
  };
  return c.transport.kind === "remote"
    ? {
        ...metadata,
        transport: {
          kind: "remote",
          protocol: c.transport.protocol,
          url: c.transport.url,
        },
      }
    : {
        ...metadata,
        transport: {
          args: c.transport.args ?? [],
          command: c.transport.command,
          cwd: c.transport.cwd,
          envNames: Object.keys(c.transport.env ?? {}),
          kind: "stdio",
        },
      };
}

const REGEX_SPECIAL_CHARS = /[.*+?^${}()|[\]\\]/g;

function escapeRegex(value: string): string {
  return value.replace(REGEX_SPECIAL_CHARS, "\\$&");
}

function redactError(
  server: McpServerDefinition,
  err: unknown,
  extraSecrets: readonly string[] = []
): string {
  const message = err instanceof Error ? err.message : String(err);
  const secrets = [
    ...new Set(
      [
        ...(server.transport.kind === "stdio"
          ? Object.values(server.transport.env ?? {})
          : Object.values(server.transport.headers ?? {})),
        ...extraSecrets,
      ].filter((value) => value.length > 0)
    ),
  ].sort((a, b) => b.length - a.length);
  if (secrets.length === 0) {
    return message;
  }
  const pattern = new RegExp(secrets.map(escapeRegex).join("|"), "g");
  return message.replace(pattern, "[redacted]");
}

function mergeHeaders(
  staticHeaders: Readonly<Record<string, string>> | undefined,
  dynamicHeaders: Readonly<Record<string, string>> | undefined
): Record<string, string> | undefined {
  if (staticHeaders === undefined && dynamicHeaders === undefined) {
    return undefined;
  }
  const merged = new Map<string, readonly [string, string]>();
  for (const source of [staticHeaders, dynamicHeaders]) {
    if (source === undefined) {
      continue;
    }
    for (const [key, value] of Object.entries(source)) {
      const normalized = key.toLowerCase();
      merged.delete(normalized);
      merged.set(normalized, [key, value]);
    }
  }
  return Object.fromEntries(merged.values());
}

async function withTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number | undefined,
  label: string,
  onTimeout?: () => void
): Promise<T> {
  const controller = new AbortController();
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
    return work(controller.signal);
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      onTimeout?.();
      reject(
        controller.signal.reason instanceof Error
          ? controller.signal.reason
          : new Error(`${label} timed out after ${timeoutMs}ms`)
      );
    };
    controller.signal.addEventListener("abort", onAbort, { once: true });
  });
  const timer = setTimeout(() => {
    controller.abort(new Error(`${label} timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  try {
    return await Promise.race([work(controller.signal), aborted]);
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) {
      controller.signal.removeEventListener("abort", onAbort);
    }
  }
}

function requestTimeoutOptions(
  signal: AbortSignal,
  timeoutMs: number
): { readonly signal: AbortSignal; readonly timeout?: number } {
  return Number.isFinite(timeoutMs)
    ? { signal, timeout: timeoutMs }
    : { signal };
}

async function closeIfTimedOut(
  pending: Promise<MCPClient>,
  state: { readonly timedOut: boolean }
): Promise<void> {
  let lateClient: MCPClient;
  try {
    lateClient = await pending;
  } catch {
    return;
  }
  if (state.timedOut) {
    await lateClient.close().catch(() => undefined);
  }
}

function resourceContentBytes(content: McpResourceContent): number {
  if ("text" in content) {
    return ENCODER.encode(content.text).byteLength;
  }
  const trimmed = content.blob.replace(BASE64_PADDING, "");
  return Math.floor((trimmed.length * 3) / 4);
}

function toTaggedTools(server: McpServerDefinition, raw: ToolSet): ToolSet {
  const out: ToolSet = {};
  for (const [name, serverTool] of Object.entries(raw)) {
    out[`${server.id}__${name}`] = tagTool(serverTool, {
      capability: (): Capability => ({
        kind: "mcp.tool",
        serverId: server.id,
        tool: name,
      }),
      source: "mcp",
    });
  }
  return out;
}

export class McpClient extends McpEmitter<McpClientEvents> {
  readonly #allowPrivateHosts: boolean;
  readonly #connectTimeoutMs: number;
  readonly #fetch: typeof fetch | undefined;
  readonly #maxResourceBytes: number;
  readonly #requestTimeoutMs: number;
  readonly #resolveHeaders: ResolveMcpHeaders | undefined;
  readonly #spawnStdio: SpawnStdio | undefined;
  readonly #retryCooldownMs: number;
  #definition: McpServerDefinition;
  #status: McpClientStatus = "off";
  #error: string | undefined;
  #instructions: string | undefined;
  #tools: ToolSet = {};
  #client: MCPClient | undefined;
  #failedAt: number | undefined;
  #resolvedSecrets: string[] = [];
  #epoch = 0;
  #queue: Promise<unknown> = Promise.resolve();

  elicit: McpElicitationHandler | undefined;

  constructor(definition: McpServerDefinition, options: McpClientOptions = {}) {
    super();
    this.#definition = definition;
    this.#allowPrivateHosts = options.allowPrivateHosts === true;
    this.#connectTimeoutMs =
      options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.#fetch = options.fetch;
    this.#maxResourceBytes =
      options.maxResourceBytes ?? DEFAULT_MAX_RESOURCE_BYTES;
    this.#requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#resolveHeaders = options.resolveHeaders;
    this.#spawnStdio = options.spawnStdio;
    this.#retryCooldownMs =
      options.retryCooldownMs ?? DEFAULT_RETRY_COOLDOWN_MS;
  }

  get id(): string {
    return this.#definition.id;
  }
  get definition(): McpServerDefinition {
    return this.#definition;
  }
  get enabled(): boolean {
    return this.#definition.enabled === true;
  }
  get status(): McpClientStatus {
    return this.#status;
  }
  get error(): string | undefined {
    return this.#error;
  }
  get instructions(): string | undefined {
    return this.#instructions;
  }

  tools(): ToolSet {
    return this.#tools;
  }

  state(): McpServerState {
    return {
      enabled: this.enabled,
      error: this.#error,
      id: this.id,
      instructions: this.#instructions,
      server: summarizeServer(this.#definition),
      status: this.#status,
      toolCount: Object.keys(this.#tools).length,
    };
  }

  update(definition: McpServerDefinition): Promise<void> {
    return this.#serialize(async () => {
      const changed =
        connectionSignature(this.#definition) !==
        connectionSignature(definition);
      const wasEnabled = this.enabled;
      this.#definition = definition;
      if (!this.enabled) {
        await this.#close();
      } else if (changed || !wasEnabled) {
        await this.#close();
        await this.#open();
      } else {
        await this.#connectIfDue();
      }
    });
  }

  enable(): Promise<void> {
    return this.update({ ...this.#definition, enabled: true });
  }

  disable(): Promise<void> {
    return this.update({ ...this.#definition, enabled: false });
  }

  connect(): Promise<void> {
    return this.#serialize(() => this.#connectIfDue());
  }

  close(): Promise<void> {
    this.#epoch += 1;
    return this.#serialize(() => this.#close());
  }

  refresh(): Promise<void> {
    return this.#serialize(async () => {
      const client = this.#connected();
      const epoch = this.#epoch;
      if (await this.#relist(client, epoch)) {
        this.emit("tools", this);
      }
    });
  }

  async listResources(): Promise<McpResource[]> {
    const client = this.#connected();
    const result = await withTimeout(
      (signal) =>
        client.listResources({
          options: requestTimeoutOptions(signal, this.#requestTimeoutMs),
        }),
      this.#requestTimeoutMs,
      `MCP listResources on "${this.id}"`
    );
    return result.resources.map((r) => ({
      description: r.description,
      mimeType: r.mimeType,
      name: r.name,
      uri: r.uri,
    }));
  }

  async readResource(uri: string): Promise<McpResourceContent[]> {
    const client = this.#connected();
    const result = await withTimeout(
      (signal) =>
        client.readResource({
          options: requestTimeoutOptions(signal, this.#requestTimeoutMs),
          uri,
        }),
      this.#requestTimeoutMs,
      `MCP readResource("${uri}") on "${this.id}"`
    );
    let totalBytes = 0;
    return result.contents.map((c) => {
      const base = { mimeType: c.mimeType, uri: c.uri };
      const content: McpResourceContent =
        "blob" in c
          ? { ...base, blob: asString(c.blob) }
          : { ...base, text: asString(c.text) };
      totalBytes += resourceContentBytes(content);
      if (totalBytes > this.#maxResourceBytes) {
        throw new RangeError(
          `MCP resource "${uri}" from "${this.id}" exceeds maxResourceBytes (${this.#maxResourceBytes})`
        );
      }
      return content;
    });
  }

  async listPrompts(): Promise<McpPrompt[]> {
    const client = this.#connected();
    const result = await withTimeout(
      (signal) =>
        client.experimental_listPrompts({
          options: requestTimeoutOptions(signal, this.#requestTimeoutMs),
        }),
      this.#requestTimeoutMs,
      `MCP listPrompts on "${this.id}"`
    );
    return result.prompts.map((p) => ({
      arguments: p.arguments?.map((a) => ({
        description: a.description,
        name: a.name,
        required: a.required,
      })),
      description: p.description,
      name: p.name,
    }));
  }

  async getPrompt(
    name: string,
    args?: Record<string, string>
  ): Promise<McpPromptMessage[]> {
    const client = this.#connected();
    const result = await withTimeout(
      (signal) =>
        client.experimental_getPrompt({
          arguments: args,
          name,
          options: requestTimeoutOptions(signal, this.#requestTimeoutMs),
        }),
      this.#requestTimeoutMs,
      `MCP getPrompt("${name}") on "${this.id}"`
    );
    return result.messages.map(toPromptMessage);
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  #serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  #connected(): MCPClient {
    if (this.#status !== "connected" || !this.#client) {
      throw new Error(
        `MCP server "${this.id}" is not connected${this.#error ? `: ${this.#error}` : ""}`
      );
    }
    return this.#client;
  }

  #setStatus(status: McpClientStatus, error?: string): void {
    this.#status = status;
    this.#error = error;
    this.emit("status", this);
  }

  async #connectIfDue(): Promise<void> {
    if (this.#status === "connected") {
      return;
    }
    if (
      this.#status === "failed" &&
      this.#failedAt !== undefined &&
      Date.now() - this.#failedAt < this.#retryCooldownMs
    ) {
      return;
    }
    await this.#open();
  }

  async #closeClient(client: MCPClient): Promise<void> {
    await withTimeout(
      () => client.close(),
      this.#requestTimeoutMs,
      `MCP close on "${this.id}"`
    );
  }

  async #close(): Promise<void> {
    this.#epoch += 1;
    const client = this.#client;
    this.#client = undefined;
    this.#tools = {};
    this.#instructions = undefined;
    this.#failedAt = undefined;
    try {
      if (client) {
        await this.#closeClient(client);
      }
    } catch (err) {
      this.emit("log", {
        data: redactError(this.#definition, err, this.#resolvedSecrets),
        level: "error",
        serverId: this.id,
      });
    } finally {
      this.#resolvedSecrets = [];
    }
    if (this.#status !== "off") {
      this.#setStatus("off");
    }
  }

  async #relist(client: MCPClient, epoch: number): Promise<boolean> {
    const raw = await withTimeout(
      async (signal) => {
        if (
          typeof client.listTools === "function" &&
          typeof client.toolsFromDefinitions === "function"
        ) {
          const tools: Awaited<ReturnType<MCPClient["listTools"]>>["tools"] =
            [];
          let cursor: string | undefined;
          do {
            const page = await client.listTools({
              options: requestTimeoutOptions(signal, this.#requestTimeoutMs),
              ...(cursor === undefined ? {} : { params: { cursor } }),
            });
            tools.push(...page.tools);
            cursor = page.nextCursor;
          } while (cursor !== undefined);
          return client.toolsFromDefinitions({ tools });
        }
        return client.tools();
      },
      this.#requestTimeoutMs,
      `MCP tools listing on "${this.id}"`
    );
    if (this.#epoch !== epoch) {
      return false;
    }
    this.#tools = toTaggedTools(this.#definition, raw);
    return true;
  }

  #onStdioExit(
    epoch: number,
    code: number | null,
    signal: string | null
  ): void {
    if (this.#epoch !== epoch || !this.#client) {
      return;
    }
    this.#epoch += 1;
    const why = signal ? `signal ${signal}` : `code ${String(code)}`;
    this.#client = undefined;
    this.#tools = {};
    this.#failedAt = Date.now();
    this.#setStatus("failed", `MCP server "${this.id}" exited (${why})`);
  }

  #scheduleRelist(epoch: number, client: MCPClient): void {
    this.#serialize(async () => {
      if (this.#epoch !== epoch || this.#client !== client) {
        return;
      }
      if (
        (await this.#relist(client, epoch)) &&
        this.#epoch === epoch &&
        this.#client === client
      ) {
        this.emit("tools", this);
      }
    }).catch((err: unknown) => {
      if (this.#epoch === epoch && this.#client === client) {
        this.#setStatus(
          "failed",
          redactError(this.#definition, err, this.#resolvedSecrets)
        );
      }
    });
  }

  #onNotification(
    epoch: number,
    notification: Notification,
    onPendingStartupRelist?: () => void
  ): void {
    if (this.#epoch !== epoch) {
      return;
    }
    switch (notification.method) {
      case "notifications/tools/list_changed": {
        const client = this.#client;
        if (!client) {
          onPendingStartupRelist?.();
          return;
        }
        this.#scheduleRelist(epoch, client);
        return;
      }
      case "notifications/message": {
        const params = notification.params ?? {};
        this.emit("log", {
          data: params.data,
          level: typeof params.level === "string" ? params.level : "info",
          logger: typeof params.logger === "string" ? params.logger : undefined,
          serverId: this.id,
        });
        return;
      }
      default:
        return;
    }
  }

  async #prepareTransport(epoch: number): Promise<{
    readonly stdio?: MCPTransport;
    readonly transportConfig: MCPClientConfig["transport"];
  }> {
    const { transport } = this.#definition;
    if (transport.kind === "stdio") {
      if (!this.#spawnStdio) {
        throw new Error(
          `MCP server "${this.id}" uses stdio transport, which requires a spawnStdio adapter; in Node pass spawnStdioTransport or use createNodeMcpClient from "@foundry/agents/node".`
        );
      }
      const stdio = this.#spawnStdio(transport, {
        onExit: (code, signal) => {
          this.#onStdioExit(epoch, code, signal);
        },
        onStderr: (line) => {
          if (this.#epoch !== epoch) {
            return;
          }
          this.emit("log", {
            data: line,
            level: "error",
            logger: "stderr",
            serverId: this.id,
          });
        },
      });
      return { stdio, transportConfig: stdio };
    }
    validateRemoteMcpUrl(transport.url, {
      allowPrivateHosts: this.#allowPrivateHosts,
    });
    const dynamicHeaders =
      this.#resolveHeaders === undefined
        ? undefined
        : await withTimeout(
            () => Promise.resolve(this.#resolveHeaders?.(this.#definition)),
            this.#connectTimeoutMs,
            `MCP resolveHeaders on "${this.id}"`
          );
    this.#resolvedSecrets = Object.values(dynamicHeaders ?? {});
    const mergedHeaders = mergeHeaders(transport.headers, dynamicHeaders);
    return {
      transportConfig: {
        ...(transport.authProvider === undefined
          ? {}
          : { authProvider: transport.authProvider }),
        ...(this.#fetch === undefined ? {} : { fetch: this.#fetch }),
        ...(mergedHeaders === undefined ? {} : { headers: mergedHeaders }),
        redirect: "error",
        type: transport.protocol,
        url: transport.url,
      },
    };
  }

  async #open(): Promise<void> {
    this.#epoch += 1;
    const epoch = this.#epoch;
    this.#setStatus("connecting");
    let stdio: MCPTransport | undefined;
    let openedClient: MCPClient | undefined;
    let stdioClosed = false;
    let pendingStartupRelist = false;
    const closeStdio = async () => {
      if (stdio === undefined || stdioClosed) {
        return;
      }
      stdioClosed = true;
      await stdio.close?.().catch(() => undefined);
    };
    try {
      const { stdio: preparedStdio, transportConfig } =
        await this.#prepareTransport(epoch);
      stdio = preparedStdio;
      const connectState = { timedOut: false };
      const client = await withTimeout(
        (signal) => {
          const pendingClient = createMCPClient({
            capabilities: { elicitation: {} },
            initializationOptions: requestTimeoutOptions(
              signal,
              this.#connectTimeoutMs
            ),
            transport: transportConfig,
          });
          closeIfTimedOut(pendingClient, connectState);
          return pendingClient;
        },
        this.#connectTimeoutMs,
        `MCP connect to "${this.id}"`,
        () => {
          connectState.timedOut = true;
          closeStdio().catch(() => undefined);
        }
      );
      openedClient = client;
      if (this.#epoch !== epoch) {
        await this.#closeClient(client).catch(() => undefined);
        return;
      }
      if (stdio) {
        tapNotifications(stdio, (n) => {
          this.#onNotification(epoch, n, () => {
            pendingStartupRelist = true;
          });
        });
      }
      client.onElicitationRequest(ElicitationRequestSchema, (request) =>
        this.elicit
          ? this.elicit({
              message: request.params.message,
              requestedSchema: request.params.requestedSchema,
              serverId: this.id,
            })
          : Promise.resolve({ action: "decline" as const })
      );
      const relisted = await this.#relist(client, epoch);
      if (!relisted || this.#epoch !== epoch) {
        await this.#closeClient(client).catch(() => undefined);
        return;
      }
      this.#client = client;
      this.#instructions = client.instructions;
      this.#failedAt = undefined;
      this.#setStatus("connected");
      if (pendingStartupRelist) {
        this.#scheduleRelist(epoch, client);
      }
    } catch (err) {
      if (openedClient === undefined) {
        await closeStdio();
      } else {
        await this.#closeClient(openedClient).catch(() => undefined);
      }
      if (this.#epoch !== epoch) {
        return;
      }
      this.#failedAt = Date.now();
      this.#setStatus(
        "failed",
        redactError(this.#definition, err, this.#resolvedSecrets)
      );
    }
  }
}
