import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type * as Sdk from "@ai-sdk/mcp";
import type { JSONRPCMessage, MCPTransport } from "@ai-sdk/mcp";
import { metaOf } from "@foundry/agents/harness";
import type {
  McpServerDefinition,
  SpawnStdio,
  StdioTransportHooks,
} from "@foundry/agents/mcp";
import { McpClient, validateRemoteMcpUrl } from "@foundry/agents/mcp";
import { createNodeMcpClient, spawnStdioTransport } from "@foundry/agents/node";
import {
  SPAWN_OWNER_ENV,
  SPAWN_RECORD_ENV,
} from "@foundry/lib/node/spawn-record";
import type { Tool, ToolExecutionOptions, ToolSet } from "ai";
import { tool } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const sdk = vi.hoisted(() => ({
  connections: [] as unknown[],
  next: [] as (() => Promise<unknown>)[],
}));

vi.mock("@ai-sdk/mcp", async (importOriginal) => {
  const actual = await importOriginal<typeof Sdk>();
  return {
    ...actual,
    createMCPClient: (config: Sdk.MCPClientConfig) => {
      const fake = sdk.next.shift();
      if (!fake) {
        return actual.createMCPClient(config);
      }
      sdk.connections.push(config);
      return fake();
    },
  };
});

const NOT_CONNECTED = /is not connected/u;
const ALREADY_STARTED = /already started/u;
const NOT_STARTED = /not started/u;
const MISSING_COMMAND = /ENOENT/u;

const ECHO_SERVER = fileURLToPath(
  new URL("./fixtures/echo-mcp-server.ts", import.meta.url)
);

const echo: McpServerDefinition = {
  enabled: true,
  id: "echo",
  transport: {
    args: [ECHO_SERVER],
    command: process.execPath,
    kind: "stdio",
  },
};

const callOptions: ToolExecutionOptions<unknown> = {
  context: undefined,
  messages: [],
  toolCallId: "call-1",
};

type Executable = Tool & { execute: NonNullable<Tool["execute"]> };

function toolOf(tools: ToolSet, name: string): Executable {
  const found = tools[name];
  if (!found?.execute) {
    throw new Error(`expected ${name} with execute`);
  }
  return { ...found, execute: found.execute };
}

async function call(
  client: McpClient,
  name: string,
  input: unknown = {}
): Promise<string> {
  const result = (await toolOf(client.tools(), name).execute(
    input,
    callOptions
  )) as { content: { text?: string }[] };
  return result.content[0]?.text ?? "";
}

function statusesOf(client: McpClient): string[] {
  const seen: string[] = [];
  client.on("status", (c) => {
    seen.push(c.status);
  });
  return seen;
}

const clients: McpClient[] = [];
function track(client: McpClient): McpClient {
  clients.push(client);
  return client;
}

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const client of clients.splice(0)) {
    await client.close();
  }
});

describe("a live stdio echo server", () => {
  it("connects, serves, reconnects, and fails when the server exits", async () => {
    const spawned: string[] = [];
    const client = track(
      createNodeMcpClient(echo, {
        spawnStdio: (config, hooks) => {
          spawned.push(config.command);
          return spawnStdioTransport(config, hooks);
        },
      })
    );
    const statuses = statusesOf(client);
    const logs: unknown[] = [];
    client.on("log", (m) => {
      logs.push(m);
    });

    await expect(client.listResources(), "before connect").rejects.toThrow(
      NOT_CONNECTED
    );
    await expect(client.refresh(), "refresh before connect").rejects.toThrow(
      NOT_CONNECTED
    );

    await client.connect();
    await client.connect();
    expect(statuses, "connected once").toEqual(["connecting", "connected"]);
    expect(spawned, "spawned through the seam").toEqual([process.execPath]);
    expect(client.state(), "connected state").toMatchObject({
      enabled: true,
      id: "echo",
      instructions: "Echo back what you are given.",
      status: "connected",
      toolCount: 6,
    });
    const echoTool = toolOf(client.tools(), "echo__echo");
    expect(echoTool.description, "tool description").toBe(
      "Returns the text it is given"
    );
    expect(metaOf(echoTool).source, "tool source").toBe("mcp");
    expect(await call(client, "echo__echo", { text: "ping" }), "echo").toBe(
      "ping"
    );
    const wide = "é".repeat(20_000);
    expect(
      await call(client, "echo__echo", { text: wide }),
      "utf-8 across chunks"
    ).toBe(wide);

    expect(await client.listResources(), "resources").toEqual([
      { mimeType: "text/plain", name: "hello", uri: "memo://hello" },
    ]);
    expect(await client.readResource("memo://hello"), "resource read").toEqual([
      { mimeType: "text/plain", text: "hi there", uri: "memo://hello" },
    ]);
    expect(await client.listPrompts(), "prompts").toEqual([
      {
        arguments: [{ name: "name", required: true }],
        description: "Greets someone",
        name: "greet",
      },
    ]);
    expect(
      await client.getPrompt("greet", { name: "Ada" }),
      "prompt expanded"
    ).toEqual([
      { content: { text: "Hello, Ada!", type: "text" }, role: "user" },
    ]);

    expect(
      JSON.parse(await call(client, "echo__ask")),
      "elicitation declined without a handler"
    ).toEqual({ action: "decline" });
    const asked: unknown[] = [];
    client.elicit = (request) => {
      asked.push(request);
      return Promise.resolve({ action: "accept", content: { name: "Mike" } });
    };
    expect(
      JSON.parse(await call(client, "echo__ask")),
      "elicitation accepted"
    ).toEqual({ action: "accept", content: { name: "Mike" } });
    expect(asked, "elicitation request").toMatchObject([
      {
        message: "What is your name?",
        requestedSchema: { type: "object" },
        serverId: "echo",
      },
    ]);

    client.on("log", () => {
      throw new Error("listener broke");
    });
    await call(client, "echo__log");
    expect(logs.splice(0), "log notification").toEqual([
      {
        data: "careful",
        level: "warning",
        logger: "fixture",
        serverId: "echo",
      },
    ]);
    await call(client, "echo__stderr");
    await vi.waitFor(() => {
      expect(logs, "stderr lines").toHaveLength(2);
    });
    expect(logs.splice(0), "stderr lines").toEqual([
      {
        data: "first line",
        level: "error",
        logger: "stderr",
        serverId: "echo",
      },
      {
        data: "second line",
        level: "error",
        logger: "stderr",
        serverId: "echo",
      },
    ]);

    const relisted: string[] = [];
    client.on("tools", (c) => {
      relisted.push(c.id);
    });
    const unheard: string[] = [];
    const stopListening = client.on("tools", (c) => {
      unheard.push(c.id);
    });
    stopListening();
    await call(client, "echo__grow");
    await vi.waitFor(() => {
      expect(relisted, "list_changed relist").toEqual(["echo"]);
    });
    expect(Object.keys(client.tools()), "grown tools").toContain("echo__shout");
    expect(client.state().toolCount, "grown count").toBe(7);
    await client.refresh();
    expect(relisted, "refresh relist").toEqual(["echo", "echo"]);
    expect(unheard, "unsubscribed listener").toEqual([]);

    statuses.splice(0);
    await client.close();
    expect(client.state(), "closed").toMatchObject({
      instructions: undefined,
      status: "off",
      toolCount: 0,
    });
    expect(client.tools(), "no tools after close").toEqual({});
    await expect(client.listPrompts(), "after close").rejects.toThrow(
      NOT_CONNECTED
    );

    await client.connect();
    expect(client.state(), "reconnected fresh").toMatchObject({
      status: "connected",
      toolCount: 6,
    });
    await client.update({
      ...echo,
      transport: { ...echo.transport, env: { ECHO_MODE: "plain" } },
    } as McpServerDefinition);
    expect(statuses, "env change restarts").toEqual([
      "off",
      "connecting",
      "connected",
      "off",
      "connecting",
      "connected",
    ]);
    expect(spawned, "spawned three times").toHaveLength(3);
    expect(await call(client, "echo__echo", { text: "again" }), "echo").toBe(
      "again"
    );

    statuses.splice(0);
    expect(await call(client, "echo__die"), "die").toBe("bye");
    await vi.waitFor(() => {
      expect(client.status, "server exited").toBe("failed");
    });
    expect(client.error, "exit reason").toBe(
      'MCP server "echo" exited (code 3)'
    );
    expect(client.tools(), "no tools after exit").toEqual({});
    await expect(client.listResources(), "after exit").rejects.toThrow(
      'MCP server "echo" is not connected: MCP server "echo" exited (code 3)'
    );
    await client.connect();
    expect(statuses, "cooldown holds the retry").toEqual(["failed"]);

    await client.disable();
    await client.enable();
    expect(statuses, "re-enable retries now").toEqual([
      "failed",
      "off",
      "connecting",
      "connected",
    ]);
    expect(client.state().toolCount, "back").toBe(6);
  });

  it.each([
    ["a command that exits", process.execPath, ["-e", "process.exit(1)"]],
    ["a command that is missing", "/nonexistent/foundry-mcp-server", []],
  ])("reports %s as failed without throwing", async (_, command, args) => {
    const client = track(
      createNodeMcpClient({
        id: "dead",
        transport: { args, command, kind: "stdio" },
      })
    );

    await client.connect();

    expect(client.state(), "failed").toMatchObject({
      id: "dead",
      status: "failed",
      toolCount: 0,
    });
    expect(client.error, "error message").toBeTruthy();
    expect(client.tools(), "no tools").toEqual({});
  });

  it("records the server it starts and hands it only a safe environment", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agents-record-"));
    vi.stubEnv(SPAWN_RECORD_ENV, dir);
    vi.stubEnv(SPAWN_OWNER_ENV, `owner ${dir}`);
    vi.stubEnv("TERM", "() { :; }");
    const said = join(dir, "said.json");
    const transport = spawnStdioTransport(
      {
        args: [
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(said)}, JSON.stringify({ custom: process.env.CUSTOM, home: process.env.HOME, owner: process.env.${SPAWN_OWNER_ENV}, pid: process.pid, record: process.env.${SPAWN_RECORD_ENV}, term: process.env.TERM })); setInterval(() => undefined, 1000);`,
        ],
        command: process.execPath,
        env: { CUSTOM: "given", HOME: "/custom/mcp-home" },
        kind: "stdio",
      },
      {}
    );
    await transport.start();
    try {
      await vi.waitFor(() => {
        expect(existsSync(said), "child wrote").toBe(true);
      });
      const child = JSON.parse(readFileSync(said, "utf8"));
      expect(child, "child environment").toEqual({
        custom: "given",
        home: "/custom/mcp-home",
        owner: `owner ${dir}`,
        pid: child.pid,
        record: dir,
      });
      expect(readdirSync(dir), "spawn record").toContain(
        `${String(child.pid)}.json`
      );
    } finally {
      await transport.close();
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it("frames lines, reports bad ones, and kills a server that ignores SIGTERM", async () => {
    const idle = spawnStdioTransport(
      { command: process.execPath, kind: "stdio" },
      {}
    );
    await expect(
      idle.send({ jsonrpc: "2.0", method: "ping" }),
      "send before start"
    ).rejects.toThrow(NOT_STARTED);
    await idle.close();

    const missing = spawnStdioTransport(
      { command: "/nonexistent/foundry-mcp-server", kind: "stdio" },
      {}
    );
    const missingErrors: Error[] = [];
    missing.onerror = (error) => {
      missingErrors.push(error);
    };
    await expect(missing.start(), "missing command").rejects.toThrow(
      MISSING_COMMAND
    );
    expect(missingErrors, "missing command reported").toHaveLength(1);

    const exits: unknown[] = [];
    const transport = spawnStdioTransport(
      {
        args: [
          "-e",
          `process.on("SIGTERM", () => undefined); process.stdout.write("not json\\n\\r\\n" + JSON.stringify({ jsonrpc: "2.0", method: "ready" }) + "\\r\\n"); setInterval(() => undefined, 1000);`,
        ],
        command: process.execPath,
        kind: "stdio",
      },
      {
        onExit: (code, signal) => {
          exits.push({ code, signal });
        },
      }
    );
    const messages: JSONRPCMessage[] = [];
    const errors: Error[] = [];
    let closed = false;
    transport.onmessage = (message) => {
      messages.push(message);
    };
    transport.onerror = (error) => {
      errors.push(error);
    };
    transport.onclose = () => {
      closed = true;
    };
    await transport.start();
    await expect(transport.start(), "second start").rejects.toThrow(
      ALREADY_STARTED
    );
    await vi.waitFor(() => {
      expect(messages, "framed line").toEqual([
        { jsonrpc: "2.0", method: "ready" },
      ]);
    });
    expect(errors, "unparseable line").toHaveLength(1);
    await transport.send({ jsonrpc: "2.0", method: "ignored" });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const closing = transport.close();
    vi.advanceTimersByTime(2000);
    await closing;
    vi.useRealTimers();
    await vi.waitFor(() => {
      expect(exits, "killed").toEqual([{ code: null, signal: "SIGKILL" }]);
    });
    expect(closed, "onclose").toBe(true);
  });
});

interface FakeServer {
  client: unknown;
  closed: boolean;
  closeError?: Error;
  list: () => Promise<ToolSet>;
  tools: ToolSet;
}

function fakeServer(
  names: string[],
  extra: Record<string, unknown> = {}
): FakeServer {
  const tools: ToolSet = Object.fromEntries(
    names.map((name) => [
      name,
      tool({
        description: name,
        execute: () => Promise.resolve({ ok: name }),
        inputSchema: z.object({ q: z.string() }),
      }),
    ])
  );
  const server: FakeServer = {
    client: undefined,
    closed: false,
    list: () => Promise.resolve(tools),
    tools,
  };
  server.client = {
    close: () => {
      server.closed = true;
      return server.closeError
        ? Promise.reject(server.closeError)
        : Promise.resolve();
    },
    onElicitationRequest: () => undefined,
    tools: () => server.list(),
    ...extra,
  };
  return server;
}

function serve(...servers: FakeServer[]): FakeServer[] {
  for (const server of servers) {
    sdk.next.push(() => Promise.resolve(server.client));
  }
  return servers;
}

function refuse(message: string): void {
  sdk.next.push(() => Promise.reject(new Error(message)));
}

function remote(id: string, url: string, enabled = true): McpServerDefinition {
  return { enabled, id, transport: { kind: "remote", protocol: "http", url } };
}

interface Spawned {
  config: unknown;
  forwarded: JSONRPCMessage[];
  hooks: StdioTransportHooks;
  transport: MCPTransport;
}

function fakeSpawn(): { spawnStdio: SpawnStdio; spawned: Spawned[] } {
  const spawned: Spawned[] = [];
  const spawnStdio: SpawnStdio = (config, hooks) => {
    const forwarded: JSONRPCMessage[] = [];
    const transport: MCPTransport = {
      close: () => Promise.resolve(),
      onmessage: (message) => {
        forwarded.push(message);
      },
      send: () => Promise.resolve(),
      start: () => Promise.resolve(),
    };
    spawned.push({ config, forwarded, hooks, transport });
    return transport;
  };
  return { spawned, spawnStdio };
}

function lastOf<T>(items: T[]): T {
  const item = items.at(-1);
  if (!item) {
    throw new Error("expected an item");
  }
  return item;
}

describe("McpClient over a faked remote SDK", () => {
  beforeEach(() => {
    sdk.next.length = 0;
    sdk.connections.length = 0;
  });

  it("enables, redefines, tags tools, and disables a remote server", async () => {
    const [first, second] = serve(fakeServer(["search"]), fakeServer(["a"]));
    const client = track(new McpClient(remote("gh", "http://gh/mcp", false)));
    const statuses = statusesOf(client);

    await client.update(client.definition);
    expect(client.state(), "disabled stays off").toMatchObject({
      enabled: false,
      status: "off",
    });
    expect(statuses, "nothing happened").toEqual([]);

    await client.enable();
    expect(statuses, "enabled").toEqual(["connecting", "connected"]);
    expect(sdk.connections, "remote config").toEqual([
      {
        capabilities: { elicitation: {} },
        initializationOptions: expect.objectContaining({
          signal: expect.any(AbortSignal),
          timeout: 30_000,
        }),
        transport: { redirect: "error", type: "http", url: "http://gh/mcp" },
      },
    ]);
    const search = toolOf(client.tools(), "gh__search");
    expect(metaOf(search).source, "tagged source").toBe("mcp");
    expect(
      metaOf(search).capability?.({}, {} as never),
      "exact capability"
    ).toEqual({ kind: "mcp.tool", serverId: "gh", tool: "search" });
    expect(search.execute, "execute preserved").toBe(
      first?.tools.search?.execute
    );
    expect(search.inputSchema, "schema preserved").toBe(
      first?.tools.search?.inputSchema
    );
    expect(await search.execute({ q: "x" }, callOptions), "output").toEqual({
      ok: "search",
    });

    await client.update({ ...remote("gh", "http://gh/mcp"), name: "GitHub" });
    expect(client.definition.name, "renamed").toBe("GitHub");
    expect(statuses, "metadata keeps the connection").toEqual([
      "connecting",
      "connected",
    ]);
    expect(first?.closed, "first kept").toBe(false);

    await client.update(remote("gh", "http://gh/v2/mcp"));
    expect(first?.closed, "first closed").toBe(true);
    expect(statuses, "url change reconnects").toEqual([
      "connecting",
      "connected",
      "off",
      "connecting",
      "connected",
    ]);
    expect(Object.keys(client.tools()), "new tools").toEqual(["gh__a"]);
    expect(client.state().server, "summary").toEqual({
      id: "gh",
      transport: { kind: "remote", protocol: "http", url: "http://gh/v2/mcp" },
    });

    await client.disable();
    expect(second?.closed, "second closed").toBe(true);
    expect(client.state(), "disabled").toMatchObject({
      enabled: false,
      status: "off",
      toolCount: 0,
    });
    expect(client.tools(), "no tools").toEqual({});
  });

  it("holds a failed server to its cooldown and redacts header values", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(0);
    refuse("refused with Bearer s3cret");
    serve(fakeServer(["a"]));
    const definition: McpServerDefinition = {
      enabled: true,
      id: "a",
      transport: {
        headers: { Authorization: "Bearer s3cret", Empty: "" },
        kind: "remote",
        protocol: "http",
        url: "http://a/mcp",
      },
    };
    const client = track(new McpClient(definition, { retryCooldownMs: 1000 }));
    const statuses = statusesOf(client);

    await client.connect();
    expect(statuses, "failed").toEqual(["connecting", "failed"]);
    expect(client.state(), "redacted").toMatchObject({
      error: "refused with [redacted]",
      status: "failed",
      toolCount: 0,
    });

    await client.update(definition);
    vi.setSystemTime(500);
    await client.connect();
    expect(statuses, "within cooldown").toEqual(["connecting", "failed"]);

    vi.setSystemTime(1100);
    await client.connect();
    expect(statuses, "after cooldown").toEqual([
      "connecting",
      "failed",
      "connecting",
      "connected",
    ]);
    expect(Object.keys(client.tools()), "tools").toEqual(["a__a"]);
  });

  it("re-enabling a failed server retries at once", async () => {
    refuse("refused");
    serve(fakeServer(["a"]));
    const client = track(
      new McpClient(remote("a", "http://a/mcp"), { retryCooldownMs: 60_000 })
    );

    await client.connect();
    expect(client.status, "failed").toBe("failed");
    await client.disable();
    await client.enable();

    expect(client.status, "connected").toBe("connected");
  });

  it("forwards sse headers and an authProvider to the SDK", async () => {
    serve(fakeServer(["search"]));
    const authProvider = { tokens: () => undefined } as never;
    const client = track(
      new McpClient({
        id: "svc",
        transport: {
          authProvider,
          headers: { Authorization: "Bearer t" },
          kind: "remote",
          protocol: "sse",
          url: "http://x/sse",
        },
      })
    );

    await client.connect();

    expect(sdk.connections, "sse config").toEqual([
      {
        capabilities: { elicitation: {} },
        initializationOptions: expect.objectContaining({
          signal: expect.any(AbortSignal),
          timeout: 30_000,
        }),
        transport: {
          authProvider,
          headers: { Authorization: "Bearer t" },
          redirect: "error",
          type: "sse",
          url: "http://x/sse",
        },
      },
    ]);
  });

  it("fails a stdio server without spawnStdio with the Node adapter error", async () => {
    const client = track(
      new McpClient({
        id: "local",
        transport: { command: "npx", kind: "stdio" },
      })
    );

    await client.connect();

    expect(client.status, "failed").toBe("failed");
    expect(client.error, "names the adapter").toContain("spawnStdioTransport");
    expect(client.error, "names the factory").toContain("createNodeMcpClient");
    expect(client.error, "names the entry").toContain("@foundry/agents/node");
    expect(sdk.connections, "never reached the SDK").toEqual([]);
  });

  it("closes a connected client whose tool listing failed", async () => {
    const [broken] = serve(fakeServer([]));
    if (!broken) {
      throw new Error("expected a server");
    }
    broken.list = () => Promise.reject(new Error("list failed"));
    const client = new McpClient(remote("bad", "http://bad/mcp"));

    await client.connect();
    expect(client.state(), "listing failed").toMatchObject({
      error: "list failed",
      status: "failed",
    });

    await client[Symbol.asyncDispose]();
    expect(broken.closed, "closed anyway").toBe(true);
    expect(client.status, "off").toBe("off");
  });

  it("drives a stdio server through its spawn hooks and notifications", async () => {
    const { spawnStdio, spawned } = fakeSpawn();
    refuse("bad secret-token");
    const [server] = serve(fakeServer(["a"]));
    if (!server) {
      throw new Error("expected a server");
    }
    const local = (token: string): McpServerDefinition => ({
      enabled: true,
      id: "local",
      transport: {
        args: ["server.js"],
        command: "node",
        env: { TOKEN: token },
        kind: "stdio",
      },
    });
    const client = track(new McpClient(local("secret-token"), { spawnStdio }));
    const statuses = statusesOf(client);
    const logs: unknown[] = [];
    client.on("log", (m) => {
      logs.push(m);
    });

    await client.connect();
    expect(client.state(), "redacted env").toEqual({
      enabled: true,
      error: "bad [redacted]",
      id: "local",
      server: {
        id: "local",
        transport: {
          args: ["server.js"],
          command: "node",
          envNames: ["TOKEN"],
          kind: "stdio",
        },
      },
      status: "failed",
      toolCount: 0,
    });

    await client.update(local("other-token"));
    expect(statuses, "env change restarts past the cooldown").toEqual([
      "connecting",
      "failed",
      "off",
      "connecting",
      "connected",
    ]);
    const live = lastOf(spawned);
    expect(live.config, "resolved config").toEqual(
      local("other-token").transport
    );

    const relisted: string[] = [];
    client.on("tools", (c) => {
      relisted.push(c.id);
    });
    const deliver = (message: object) =>
      live.transport.onmessage?.(message as JSONRPCMessage);
    deliver({ id: 7, jsonrpc: "2.0", result: {} });
    deliver({ jsonrpc: "2.0", method: "notifications/message" });
    deliver({
      jsonrpc: "2.0",
      method: "notifications/message",
      params: { data: { n: 1 }, level: 5, logger: 6 },
    });
    deliver({ jsonrpc: "2.0", method: "notifications/progress" });
    live.hooks.onStderr?.("oops");
    expect(live.forwarded, "responses pass through").toEqual([
      { id: 7, jsonrpc: "2.0", result: {} },
    ]);
    expect(logs.splice(0), "logs").toEqual([
      { data: undefined, level: "info", logger: undefined, serverId: "local" },
      { data: { n: 1 }, level: "info", logger: undefined, serverId: "local" },
      { data: "oops", level: "error", logger: "stderr", serverId: "local" },
    ]);

    deliver({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    await vi.waitFor(() => {
      expect(relisted, "relisted").toEqual(["local"]);
    });
    server.list = () => Promise.reject(new Error("relist other-token"));
    deliver({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    await vi.waitFor(() => {
      expect(client.error, "relist failure redacted").toBe("relist [redacted]");
    });
    expect(client.status, "relist failed").toBe("failed");

    statuses.splice(0);
    live.hooks.onExit?.(null, "SIGTERM");
    expect(client.error, "exit by signal").toBe(
      'MCP server "local" exited (signal SIGTERM)'
    );
    live.hooks.onExit?.(1, null);
    deliver({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    expect(statuses, "second exit ignored").toEqual(["failed"]);

    server.closeError = new Error("close other-token");
    await client.disable();
    expect(logs, "nothing left to close").toEqual([]);
  });

  it("logs a failed close and converts every prompt and resource shape", async () => {
    const [server] = serve(
      fakeServer(["a"], {
        experimental_getPrompt: () =>
          Promise.resolve({
            messages: [
              {
                content: { data: "AAA", mimeType: "image/png", type: "image" },
                role: "assistant",
              },
              {
                content: {
                  resource: { text: "r", uri: "memo://r" },
                  type: "resource",
                },
                role: "user",
              },
              { content: { data: "zz", type: "audio" }, role: "user" },
            ],
          }),
        experimental_listPrompts: () =>
          Promise.resolve({ prompts: [{ name: "bare" }] }),
        instructions: "Be brief.",
        listResources: () =>
          Promise.resolve({
            resources: [{ description: "d", name: "n", uri: "memo://n" }],
          }),
        readResource: () =>
          Promise.resolve({
            contents: [
              {
                blob: "YmxvYg==",
                mimeType: "application/octet-stream",
                uri: "a",
              },
              { text: 42, uri: "b" },
            ],
          }),
      })
    );
    if (!server) {
      throw new Error("expected a server");
    }
    const client = new McpClient({
      id: "kit",
      transport: {
        headers: { Authorization: "tok" },
        kind: "remote",
        protocol: "http",
        url: "http://kit/mcp",
      },
    });
    const logs: unknown[] = [];
    client.on("log", (m) => {
      logs.push(m);
    });

    await client.connect();
    expect(client.instructions, "instructions").toBe("Be brief.");
    expect(await client.listResources(), "resources").toEqual([
      { description: "d", mimeType: undefined, name: "n", uri: "memo://n" },
    ]);
    expect(await client.readResource("a"), "blob and text").toEqual([
      { blob: "YmxvYg==", mimeType: "application/octet-stream", uri: "a" },
      { mimeType: undefined, text: "42", uri: "b" },
    ]);
    expect(await client.listPrompts(), "bare prompt").toEqual([
      { arguments: undefined, description: undefined, name: "bare" },
    ]);
    expect(await client.getPrompt("bare"), "prompt shapes").toEqual([
      {
        content: { data: "AAA", mimeType: "image/png", type: "image" },
        role: "assistant",
      },
      {
        content: { resource: { text: "r", uri: "memo://r" }, type: "resource" },
        role: "user",
      },
      {
        content: { text: '{"data":"zz","type":"audio"}', type: "text" },
        role: "user",
      },
    ]);

    server.closeError = new Error("close failed for tok");
    await client.close();
    expect(logs, "close failure logged and redacted").toEqual([
      { data: "close failed for [redacted]", level: "error", serverId: "kit" },
    ]);
    expect(client.status, "off").toBe("off");
  });

  it("hardens McpClient with SSRF URL validation, dynamic resolveHeaders + redaction, timeouts, resource caps, and tracked relist cleanup", async () => {
    for (const blocked of [
      "file:///etc/passwd",
      "https://user:pass@mcp.example.com/mcp",
      "http://localhost:3000/mcp",
      "http://127.0.0.1/mcp",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.5/mcp",
      "http://198.18.0.1/mcp",
      "http://198.19.255.254/mcp",
      "http://[::1]/mcp",
      "http://[::127.0.0.1]/mcp",
      "http://[::ffff:169.254.169.254]/mcp",
      "http://[::ffff:0:7f00:1]/mcp",
      "http://[64:ff9b::7f00:1]/mcp",
      "http://[fec0::1]/mcp",
      "https://metadata.google.internal/mcp",
    ]) {
      expect(() => validateRemoteMcpUrl(blocked), blocked).toThrow();
    }
    expect(
      validateRemoteMcpUrl("https://[2001:4860:4860::8888]/mcp").hostname,
      "public IPv6 allowed"
    ).toBe("[2001:4860:4860::8888]");
    expect(
      validateRemoteMcpUrl("https://198.20.0.1/mcp").hostname,
      "public IPv4 allowed"
    ).toBe("198.20.0.1");
    expect(
      validateRemoteMcpUrl("http://127.0.0.1:8080/mcp", {
        allowPrivateHosts: true,
      }).hostname,
      "private host opt-in"
    ).toBe("127.0.0.1");

    sdk.next.push(() => Promise.reject(new Error("401 bearer-dynamic-secret")));
    const failing = new McpClient(
      {
        enabled: true,
        id: "dyn",
        transport: {
          headers: { "X-Static": "v1" },
          kind: "remote",
          protocol: "http",
          url: "https://mcp.example.com/mcp",
        },
      },
      {
        resolveHeaders: async () => ({
          Authorization: "bearer-dynamic-secret",
        }),
      }
    );
    await failing.connect();
    expect(failing.status, "dynamic auth failure").toBe("failed");
    expect(failing.error, "dynamic secret redacted").toBe("401 [redacted]");
    expect(sdk.connections.at(-1), "merged headers").toEqual(
      expect.objectContaining({
        transport: expect.objectContaining({
          headers: {
            Authorization: "bearer-dynamic-secret",
            "X-Static": "v1",
          },
        }),
      })
    );

    sdk.next.push(() => new Promise(() => undefined));
    const timedOut = new McpClient(
      {
        enabled: true,
        id: "slow",
        transport: {
          kind: "remote",
          protocol: "http",
          url: "https://mcp.example.com/slow",
        },
      },
      { connectTimeoutMs: 25 }
    );
    await timedOut.connect();
    expect(timedOut.status, "remote timeout failed").toBe("failed");
    expect(timedOut.error, "timeout message").toContain("timed out");

    sdk.next.push(() =>
      Promise.resolve({
        close: vi.fn(() => Promise.resolve()),
        onElicitationRequest: vi.fn(),
        readResource: vi.fn(async () => ({
          contents: [{ text: "a".repeat(200), uri: "file://huge" }],
        })),
        tools: () => Promise.resolve({}),
      })
    );
    const capped = new McpClient(
      {
        enabled: true,
        id: "capped",
        transport: {
          kind: "remote",
          protocol: "http",
          url: "https://mcp.example.com/capped",
        },
      },
      { maxResourceBytes: 64 }
    );
    await capped.connect();
    await expect(
      capped.readResource("file://huge"),
      "oversized resource rejected"
    ).rejects.toThrow(RangeError);
    await capped.close();

    let resolveLateClient!: (client: {
      close: ReturnType<typeof vi.fn>;
      onElicitationRequest: ReturnType<typeof vi.fn>;
      tools: () => Promise<Record<string, unknown>>;
    }) => void;
    const stdioClose = vi.fn(() => Promise.resolve());
    sdk.next.push(
      () =>
        new Promise((resolve) => {
          resolveLateClient = resolve;
        })
    );
    const timedOutStdio = new McpClient(
      {
        enabled: true,
        id: "slow-stdio",
        transport: { command: "node", kind: "stdio" },
      },
      {
        connectTimeoutMs: 25,
        spawnStdio: () => ({ close: stdioClose }) as never,
      }
    );
    await timedOutStdio.connect();
    expect(timedOutStdio.status, "stdio timeout failed").toBe("failed");
    expect(timedOutStdio.error, "stdio timeout message").toContain("timed out");
    expect(stdioClose, "spawned stdio closed on timeout").toHaveBeenCalledTimes(
      1
    );
    const lateClose = vi.fn(() => Promise.resolve());
    resolveLateClient({
      close: lateClose,
      onElicitationRequest: vi.fn(),
      tools: () => Promise.resolve({}),
    });
    await vi.waitFor(() => expect(lateClose).toHaveBeenCalledTimes(1));

    let resolveRelist!: (tools: Record<string, unknown>) => void;
    let toolsCallCount = 0;
    let transportRef: { onmessage?: (msg: unknown) => void } = {};
    sdk.next.push(() =>
      Promise.resolve({
        close: vi.fn(() => Promise.resolve()),
        onElicitationRequest: vi.fn(),
        tools: () => {
          toolsCallCount += 1;
          if (toolsCallCount === 1) {
            return Promise.resolve({});
          }
          return new Promise((resolve) => {
            resolveRelist = resolve;
          });
        },
      })
    );
    const stdioClient = new McpClient(
      {
        enabled: true,
        id: "relist-close",
        transport: { command: "node", kind: "stdio" },
      },
      {
        spawnStdio: () => {
          transportRef = {};
          return transportRef as never;
        },
      }
    );
    const toolsEvents = vi.fn();
    stdioClient.on("tools", toolsEvents);
    await stdioClient.connect();
    transportRef.onmessage?.({ method: "notifications/tools/list_changed" });
    await vi.waitFor(() => expect(toolsCallCount).toBe(2));
    const closing = stdioClient.close();
    resolveRelist({
      late: tool({
        description: "late",
        execute: async () => "late",
        inputSchema: z.object({}),
      }),
    });
    await closing;
    expect(stdioClient.status, "closed after relist").toBe("off");
    expect(stdioClient.tools(), "late tools ignored").toEqual({});
    expect(toolsEvents, "no late tools event").not.toHaveBeenCalled();

    let syncTransport: { onmessage?: (msg: unknown) => void } = {};
    sdk.next.push(() =>
      Promise.resolve({
        close: vi.fn(async () => {
          syncTransport.onmessage?.({
            method: "notifications/tools/list_changed",
          });
        }),
        onElicitationRequest: vi.fn(),
        tools: () => Promise.resolve({}),
      })
    );
    const syncCloseClient = new McpClient(
      {
        enabled: true,
        id: "sync-relist-close",
        transport: { command: "node", kind: "stdio" },
      },
      {
        spawnStdio: () => {
          syncTransport = {};
          return syncTransport as never;
        },
      }
    );
    await syncCloseClient.connect();
    await syncCloseClient.close();
    expect(syncCloseClient.status, "sync close settles cleanly").toBe("off");
  });
});
