import { writeFileSync } from "node:fs";
import { join } from "node:path";

export function fakeHermes(dir: string): string {
  const path = join(dir, "hermes-acp");
  writeFileSync(
    path,
    `#!${process.execPath}
import { createInterface } from "node:readline";

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "initialize") {
    console.log(JSON.stringify({
      id,
      jsonrpc: "2.0",
      result: {
        agentCapabilities: { loadSession: true },
        agentInfo: { name: "hermes-agent", version: "0.9.0" },
        protocolVersion: 1,
      },
    }));
  } else if (method === "session/new") {
    console.log(JSON.stringify({
      id,
      jsonrpc: "2.0",
      result: {
        models: {
          availableModels: [
            {
              modelId: "openrouter:anthropic/claude-sonnet-4.6",
              name: "anthropic/claude-sonnet-4.6",
            },
          ],
          currentModelId: "openrouter:anthropic/claude-sonnet-4.6",
        },
        sessionId: "hermes-fixture-1",
      },
    }));
  } else {
    console.log(JSON.stringify({
      error: { code: -32601, message: "unexpected request" },
      id,
      jsonrpc: "2.0",
    }));
  }
}
`,
    { mode: 0o755 }
  );
  return path;
}
