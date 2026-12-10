import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { Models } from "@foundry/models";
import { createContainers } from "@foundry/sandbox/node";
import { createMicrosandboxDriver } from "@foundry/sandbox/providers/microsandbox";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { serve } from "bun";
import { expect, it } from "vitest";
import { environmentSnapshot } from "~/host/environment";
import { ProviderConfiguration } from "~/lib/providers";
import { RunScope } from "~/lib/runs/scope";
import { DEFAULT_PROVIDERS } from "~/providers/defaults";
import { gateway } from "~/providers/gateway";
import { testEngine } from "../helpers/engine";

it("authenticates a built-in sandbox session against a gateway on host loopback", async () => {
  const key = crypto.randomUUID();
  using server = serve({
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/v1/models") {
        return Response.json({ data: [{ id: "test-model" }] });
      }
      if (path !== "/v1/chat/completions" || request.method !== "POST") {
        return new Response(null, { status: 404 });
      }
      if (request.headers.get("authorization") !== `Bearer ${key}`) {
        return new Response(null, { status: 401 });
      }
      const chunk = {
        choices: [
          { delta: { content: "ok" }, finish_reason: "stop", index: 0 },
        ],
        id: "test-completion",
      };
      return new Response(
        `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,
        {
          headers: { "content-type": "text/event-stream" },
        }
      );
    },
    hostname: "127.0.0.1",
    port: 0,
  });
  const root = await mkdtemp(join(tmpdir(), "marbles-host-gateway-"));
  const models = new Models();
  const configuration = new ProviderConfiguration({
    environment: { AI_GATEWAY_API_KEY: key },
    models,
    plugins: [gateway],
  });
  const containers = createContainers({
    driver: createMicrosandboxDriver({ allowedMountRoots: [root] }),
    instanceLabel: `gateway-${crypto.randomUUID()}`,
    store: new MemoryContainerStore(),
  });
  const host = testEngine({
    containers: () => Promise.resolve(containers),
    models,
    providers: configuration,
    root,
  });
  try {
    await configuration.initialize([
      gateway.configure({
        apiKey: "AI_GATEWAY_API_KEY",
        baseURL: new URL("/v1", server.url).href,
        id: "local",
      }).entry,
    ]);
    expect(await configuration.refresh()).toEqual([]);
    const sandbox = await host.sandboxes.start({
      image: "docker.io/oven/bun:1-slim",
      network: "none",
    });
    const session = await host.agents.session(
      {
        id: "host-gateway",
        kind: "agent",
        model: "test-model",
        prompt: "Answer briefly.",
        provider: "local",
      },
      { sandbox }
    );
    const reply = await session.generate("Say hello.", {
      signal: AbortSignal.timeout(30_000),
    });
    expect(reply.text).toBe("ok");
  } finally {
    await host.dispose();
    await rm(root, { force: true, recursive: true });
  }
});

for (const harness of ["builtin", "claude-code", "codex"] as const) {
  it(`${harness} fixes a failing fixture and runs its tests in MicroSandbox`, async () => {
    const root = await mkdtemp(join(tmpdir(), `marbles-${harness}-`));
    const runtime = createMicrosandboxDriver({ allowedMountRoots: [root] });
    const containers = createContainers({
      driver: runtime,
      instanceLabel: "marbles-harness-test",
      store: new MemoryContainerStore(),
    });
    const store = new MemorySessionStore();
    const provider = harness === "builtin" ? "gateway" : harness;
    const modelId = {
      builtin: "openai/gpt-5-mini",
      "claude-code": "sonnet",
      codex: "gpt-5.5",
    }[harness];
    const models = new Models();
    const configuration = new ProviderConfiguration({
      environment: environmentSnapshot(),
      models,
      plugins: [...DEFAULT_PROVIDERS, gateway],
    });
    const host = testEngine({
      containers: () => Promise.resolve(containers),
      models,
      providers: configuration,
      root,
      sessions: store,
    });
    const scope = new RunScope(`live-${crypto.randomUUID()}`, root);
    const frame = scope.frame(["coding"]);
    const written: unknown[] = [];
    const args = {
      frame,
      scope,
      write: (value: unknown) => written.push(value),
    };
    try {
      await writeFile(
        join(root, "sum.ts"),
        "export const sum = (a: number, b: number) => a - b;\n"
      );
      await writeFile(
        join(root, "sum.test.ts"),
        "import { test, expect } from 'bun:test'; import { sum } from './sum'; test('adds', () => expect(sum(2, 3)).toBe(5));\n"
      );
      await configuration.initialize([
        harness === "builtin"
          ? gateway.configure({
              apiKey: "AI_GATEWAY_API_KEY",
              baseURL: "https://ai-gateway.vercel.sh/v1",
              id: provider,
            }).entry
          : { enabled: true, id: harness, plugin: harness },
      ]);
      expect(await configuration.refresh()).toEqual([]);
      const sandbox = await host.sandboxes.scoped(args).start({
        executable: true,
        image: "docker.io/oven/bun:1-slim",
        network:
          harness === "builtin"
            ? "none"
            : {
                destinations: (harness === "claude-code"
                  ? ["api.anthropic.com"]
                  : ["api.openai.com", "chatgpt.com"]
                ).map((destination) => ({ host: destination, ports: [443] })),
                mode: "allowlist",
              },
      });
      expect((await sandbox.exec(["bun", "test"])).exitCode).not.toBe(0);
      const session = await host.agents.scoped(args).session(
        {
          id: `fixture-${harness}`,
          kind: "agent",
          model: modelId,
          prompt:
            "Fix coding bugs in /workspace. Use the available tools and run bun test after editing. Do not change test files.",
          provider,
        },
        {
          profile: {
            allowedTools:
              harness === "builtin"
                ? ["read", "write", "edit", "glob", "grep", "bash"]
                : ["Read", "Edit", "Write", "Glob", "Grep", "Bash(bun test:*)"],
            disallowedTools: [],
            maxSteps: 12,
            mode: "scheduled",
            unresolved: "deny",
          },
          sandbox,
        }
      );
      const reply = await session.generate(
        "Read sum.ts and sum.test.ts. Correct the sum implementation and run bun test. Report its result.",
        { signal: AbortSignal.timeout(180_000) }
      );
      const diagnostics = JSON.stringify(reply.parts)
        .replace(/sk-[A-Za-z0-9_-]+/g, "[redacted]")
        .replace(/Bearer\s+[^\s"\\]+/gi, "Bearer [redacted]");
      expect(reply.status, diagnostics).not.toBe("error");
      expect((await sandbox.exec(["bun", "test"])).exitCode).toBe(0);
      expect(await readFile(join(root, "sum.ts"), "utf8")).not.toContain(
        "a - b"
      );
      const messages = await store.listMessages(session.ref.id);
      expect(
        messages.some((message) =>
          message.parts.some(
            (part) =>
              part.type === "tool_result" || part.type === "harness_tool"
          )
        )
      ).toBe(true);
      for (const secret of [
        process.env.AI_GATEWAY_API_KEY,
        process.env.ANTHROPIC_API_KEY,
        process.env.CLAUDE_CODE_OAUTH_TOKEN,
        process.env.OPENAI_API_KEY,
        process.env.CODEX_API_KEY,
      ]) {
        if (secret) {
          expect(
            JSON.stringify(written).includes(secret),
            "credentials stayed out of run output"
          ).toBe(false);
        }
      }
    } finally {
      await scope.settle();
      await host.dispose();
      await rm(root, { force: true, recursive: true });
    }
  });
}
