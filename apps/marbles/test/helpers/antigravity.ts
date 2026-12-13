import { writeFileSync } from "node:fs";
import { join } from "node:path";

export function fakeAntigravity(dir: string): string {
  const path = join(dir, "agy");
  writeFileSync(
    path,
    `#!${process.execPath}
import { createInterface } from "node:readline";

if (process.argv[2] === "usage" && process.argv[3] === "--json") {
  process.stdout.write(JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini",
            buckets: [{ id: "g5", window: "5h", remaining_fraction: 0.9 }],
          },
        ],
      },
    },
  }));
  process.exit(0);
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "initialize") {
    console.log(JSON.stringify({
      id,
      jsonrpc: "2.0",
      result: {
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
        protocolVersion: 1,
      },
    }));
  } else if (method === "authenticate" || method === "session/set_config_option" || method === "session/set_mode") {
    console.log(JSON.stringify({ id, jsonrpc: "2.0", result: {} }));
  } else if (method === "session/new") {
    console.log(JSON.stringify({
      id,
      jsonrpc: "2.0",
      result: {
        configOptions: [
          {
            category: "model",
            currentValue: "gemini-4-pro",
            id: "model",
            options: [{ name: "Gemini 4 Pro", value: "gemini-4-pro" }],
            type: "select",
          },
        ],
        modes: { availableModes: [{ id: "default" }], currentModeId: "default" },
        sessionId: "fake-agy-session",
      },
    }));
  } else {
    console.log(JSON.stringify({ id, jsonrpc: "2.0", error: { code: -32601, message: "unexpected request" } }));
  }
}
`,
    { mode: 0o755 }
  );
  return path;
}
