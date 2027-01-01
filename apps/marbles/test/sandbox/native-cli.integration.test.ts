import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type { Container, Containers } from "@foundry/sandbox";
import { createContainers, prepareSandboxProcess } from "@foundry/sandbox/node";
import { createMicrosandboxDriver } from "@foundry/sandbox/providers/microsandbox";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { beforeAll, describe, expect, it } from "vitest";
import { sandboxAuth } from "~/host/sandbox/credentials";
import { prepareSandbox } from "~/host/sandbox/prepare";
import { claudeCode } from "~/providers/claude-code";

function requireSpawn(target: Container) {
  const spawn = target.processes?.spawn;
  if (spawn === undefined) {
    throw new Error("Expected piped spawn facet");
  }
  return spawn;
}

describe("pinned native CLI control protocols in MicroSandbox", () => {
  let containers: Containers;
  let container: Container;

  beforeAll(async () => {
    const runtime = createMicrosandboxDriver();
    if (runtime.isInstalled !== undefined && !(await runtime.isInstalled())) {
      throw new Error(
        "MicroSandbox must be installed for native CLI integration tests."
      );
    }
    containers = createContainers({
      driver: runtime,
      instanceLabel: `native-cli-${crypto.randomUUID()}`,
      store: new MemoryContainerStore(),
    });
    container = await containers.start({
      image: "docker.io/oven/bun:1-slim",
      network: "none",
      workdir: "/",
    });
    const prepared = await container.commands.exec([
      "mkdir",
      "-p",
      "/workspace",
    ]);
    expect(prepared.exitCode).toBe(0);
    return () => containers.shutdown();
  });

  it("installs the standalone Pi binary and answers a state request without inference", async () => {
    const abort = new AbortController();
    const prepared = await prepareSandbox(container, {
      auth: { apiKey: "offline", kind: "apiKey" },
      harness: "pi",
      sessionId: "offline-pi",
      signal: abort.signal,
    });
    const directory = prepared.environment.PI_CODING_AGENT_DIR;
    await container.files.copyIn({
      [`${directory}/auth.json`]: new TextEncoder().encode(
        JSON.stringify({
          anthropic: { key: "offline-saved-pi", type: "api_key" },
        })
      ),
    });
    const saved = await container.commands.exec(
      [
        prepared.executable,
        "auth",
        "print-api-key",
        "--model",
        "anthropic/claude-sonnet-4-5",
      ],
      {
        environment: {
          ...prepared.environment,
          ANTHROPIC_API_KEY: "offline-other",
          PI_OFFLINE: "1",
        },
        signal: abort.signal,
      }
    );
    expect(saved.exitCode, saved.stderr).toBe(0);
    expect(saved.stdout.trim()).toBe("offline-saved-pi");
    const child = prepareSandboxProcess(() =>
      requireSpawn(container)(
        [
          prepared.executable,
          "--mode",
          "rpc",
          "--no-session",
          "--no-tools",
          "--no-extensions",
          "--no-mcp",
        ],
        {
          cwd: "/workspace",
          environment: { ...prepared.environment, PI_OFFLINE: "1" },
          signal: abort.signal,
        }
      )
    );
    child.stderr.on("data", () => undefined);
    try {
      const state = nextJson(
        child.stdout,
        (message) => message.id === "state-1"
      );
      child.stdin.write(
        `${JSON.stringify({ id: "state-1", type: "get_state" })}\n`
      );
      const result = await state;
      expect(result.success).toBe(true);
      expect(typeof record(result.data).sessionId).toBe("string");
    } finally {
      child.kill("SIGTERM");
      abort.abort();
    }
  });

  it("recognizes a subscription token in Claude and completes its control handshake without a model turn", async () => {
    const abort = new AbortController();
    const prepared = await prepareSandbox(container, {
      auth: await sandboxAuth("claude-code", {
        env: { CLAUDE_CODE_OAUTH_TOKEN: "offline-subscription-token" },
      }),
      harness: "claude-code",
      sessionId: "offline-claude",
      signal: abort.signal,
    });
    const version = await container.commands.exec([
      prepared.executable,
      "--version",
    ]);
    expect(version.stdout).toContain("2.1.330");
    const status = await container.commands.exec(
      [prepared.executable, "auth", "status"],
      { environment: prepared.environment, signal: abort.signal }
    );
    expect(status.exitCode).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({
      authMethod: "oauth_token",
      loggedIn: true,
    });
    const child = prepareSandboxProcess(() =>
      requireSpawn(container)(
        [
          prepared.executable,
          "--input-format",
          "stream-json",
          "--output-format",
          "stream-json",
          "--verbose",
          "--permission-mode",
          "dontAsk",
          "--setting-sources",
          "",
        ],
        {
          cwd: "/workspace",
          environment: prepared.environment,
          signal: abort.signal,
        }
      )
    );
    child.stderr.on("data", () => undefined);
    const response = nextJson(
      child.stdout,
      (message) =>
        message.type === "control_response" &&
        record(message.response).request_id === "init-1"
    );
    child.stdin.write(
      `${JSON.stringify({ request: { hooks: {}, mcpServers: {}, subtype: "initialize" }, request_id: "init-1", type: "control_request" })}\n`
    );
    try {
      const initialized = await response;
      expect(record(initialized.response).subtype).toBe("success");
    } finally {
      child.kill("SIGTERM");
      abort.abort();
    }
  });

  it.each(["configured", "override"] as const)(
    "sends the %s Claude API key to the selected Messages endpoint from inside the sandbox",
    async (source) => {
      const abort = new AbortController();
      const endpoint = prepareSandboxProcess(() =>
        requireSpawn(container)(
          [
            "bun",
            "-e",
            `const server = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch(request) {
            if (request.method === "POST" && new URL(request.url).pathname === "/v1/messages") {
              const key = request.headers.get("x-api-key") ?? "";
              console.log(JSON.stringify({ digest: new Bun.CryptoHasher("sha256").update(key).digest("hex") }));
            }
            return Response.json({ type: "error", error: { type: "authentication_error", message: "Test endpoint" } }, { status: 401 });
          },
        });
        console.log(JSON.stringify({ port: server.port }));`,
          ],
          { signal: abort.signal }
        )
      );
      endpoint.stderr.on("data", () => undefined);
      try {
        const { port } = await nextJson(
          endpoint.stdout,
          (m) => typeof m.port === "number"
        );
        const apiKey = crypto.randomUUID();
        const override =
          source === "override" ? crypto.randomUUID() : undefined;
        const keyVariable = `TEST_${crypto.randomUUID().replaceAll("-", "").toUpperCase()}`;
        const { execution } = claudeCode.create({
          env: {
            ANTHROPIC_API_KEY: "other-account",
            [keyVariable]: apiKey,
          },
          id: "team",
          models: [],
          scope: "workspace",
          settings: {
            apiKey: keyVariable,
            baseURL: `http://127.0.0.1:${port}`,
          },
        });
        expect.assert(execution);
        const prepared = await prepareSandbox(container, {
          auth: await sandboxAuth("claude-code", {
            apiKey: override,
            env: execution.env,
          }),
          harness: "claude-code",
          sessionId: `sandbox-api-key-${source}`,
          signal: abort.signal,
        });
        const observed = nextJson(
          endpoint.stdout,
          (m) => typeof m.digest === "string"
        );
        const child = prepareSandboxProcess(() =>
          requireSpawn(container)(
            [
              prepared.executable,
              "-p",
              "--model",
              "sonnet",
              "--setting-sources",
              "",
              "Say hello.",
            ],
            {
              cwd: "/workspace",
              environment: prepared.environment,
              signal: abort.signal,
            }
          )
        );
        child.stdin.end();
        try {
          expect((await observed).digest).toBe(
            createHash("sha256")
              .update(override ?? apiKey)
              .digest("hex")
          );
        } finally {
          child.kill("SIGTERM");
        }
      } finally {
        endpoint.kill("SIGTERM");
        abort.abort();
      }
    }
  );

  it("installs pinned Codex and initializes a native thread without sending inference input", async () => {
    const abort = new AbortController();
    const prepared = await prepareSandbox(container, {
      auth: {
        kind: "chatgpt",
        tokens: { accessToken: "offline", chatgptAccountId: "offline" },
      },
      harness: "codex",
      sessionId: "offline-codex",
      signal: abort.signal,
    });
    const version = await container.commands.exec([
      prepared.executable,
      "--version",
    ]);
    expect(version.stdout).toContain("0.166.0");
    const child = prepareSandboxProcess(() =>
      requireSpawn(container)([prepared.executable, "app-server"], {
        cwd: "/workspace",
        environment: prepared.environment,
        signal: abort.signal,
      })
    );
    child.stderr.on("data", () => undefined);
    try {
      const initialization = nextJson(
        child.stdout,
        (message) => message.id === 1
      );
      child.stdin.write(
        `${JSON.stringify({ id: 1, method: "initialize", params: { capabilities: { experimentalApi: true }, clientInfo: { name: "foundry-test", version: "0.1.0" } } })}\n`
      );
      expect((await initialization).error).toBeUndefined();
      child.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`);
      const thread = nextJson(child.stdout, (message) => message.id === 2);
      child.stdin.write(
        `${JSON.stringify({ id: 2, method: "thread/start", params: { approvalPolicy: "untrusted", approvalsReviewer: "user", cwd: "/workspace", developerInstructions: "Offline handshake test", dynamicTools: [{ description: "Host callback probe", inputSchema: { additionalProperties: false, properties: {}, type: "object" }, name: "host_probe", type: "function" }], sandbox: "read-only" } })}\n`
      );
      const started = await thread;
      expect(started.error).toBeUndefined();
      expect(typeof record(record(started.result).thread).id).toBe("string");
      const command = nextJson(child.stdout, (message) => message.id === 3);
      child.stdin.write(
        `${JSON.stringify({ id: 3, method: "command/exec", params: { command: ["sh", "-c", "printf native-command-ok"], cwd: "/workspace", sandboxPolicy: { type: "readOnly" }, timeoutMs: 5000 } })}\n`
      );
      const executed = await command;
      expect(executed.error).toBeUndefined();
      expect(record(executed.result)).toMatchObject({
        exitCode: 0,
        stdout: "native-command-ok",
      });
      const refused = nextJson(child.stdout, (message) => message.id === 4);
      child.stdin.write(
        `${JSON.stringify({ id: 4, method: "command/exec", params: { command: ["sh", "-c", "printf blocked > /workspace/read-only-refusal"], cwd: "/workspace", sandboxPolicy: { type: "readOnly" }, timeoutMs: 5000 } })}\n`
      );
      const denied = await refused;
      expect(denied.error).toBeUndefined();
      expect(record(denied.result).exitCode).not.toBe(0);
      const absent = await container.commands.exec([
        "test",
        "-e",
        "/workspace/read-only-refusal",
      ]);
      expect(absent.exitCode).not.toBe(0);
    } finally {
      child.kill("SIGTERM");
      abort.abort();
    }
  });
});

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

function nextJson(
  stream: NodeJS.ReadableStream,
  matches: (message: Record<string, unknown>) => boolean
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    const cleanup = () => {
      clearTimeout(timeout);
      stream.removeListener("data", receive);
    };
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Native CLI handshake timed out."));
    }, 30_000);
    const receive = (chunk: Buffer | string) => {
      buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
      for (;;) {
        const end = buffer.indexOf("\n");
        if (end < 0) {
          return;
        }
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          const message = record(JSON.parse(line));
          if (matches(message)) {
            cleanup();
            resolve(message);
            return;
          }
        } catch {
          cleanup();
          reject(new Error("Native CLI emitted invalid JSON."));
          return;
        }
      }
    };
    stream.on("data", receive);
  });
}
