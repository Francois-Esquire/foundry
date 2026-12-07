import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PRELUDE = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const dir = __DIR__;
const config = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
fs.appendFileSync(path.join(dir, "pids"), process.pid + "\\n");
if (Array.isArray(config.recordEnv) && config.recordEnv.length > 0) {
  const recorded = {};
  for (const key of config.recordEnv) {
    if (key in process.env) recorded[key] = process.env[key];
  }
  fs.writeFileSync(path.join(dir, "env.json"), JSON.stringify(recorded));
}
fs.appendFileSync(path.join(dir, "argv"), JSON.stringify(process.argv.slice(2)) + "\\n");
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const lines = (handle) => {
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let end = buffer.indexOf("\\n");
    while (end >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (line.trim()) handle(JSON.parse(line));
      end = buffer.indexOf("\\n");
    }
  });
};
if (config.failAfter) {
  const wait = () => fs.existsSync(config.failAfter) ? fail() : setTimeout(wait, 20);
  const fail = () => { process.stderr.write(config.stderr + "\\n"); process.exit(1); };
  wait();
  return;
}
if (config.exitAtOnce) process.exit(1);
`;

const CODEX = `
lines((message) => {
  if (message.method === "initialize") {
    send({ id: message.id, result: { capabilities: {}, userAgent: "codex_cli_rs/0.999.0" } });
  } else if (message.method === "model/list") {
    if (config.listError) send({ error: { code: -32000, message: config.listError }, id: message.id });
    else if (!config.listHang) send({ id: message.id, result: { data: config.models ?? [] } });
  } else if (message.method === "thread/start" || message.method === "thread/resume") {
    send({ id: message.id, result: { thread: { id: "thread-1" } } });
  } else if (message.method === "turn/start") {
    send({ id: message.id, result: { turn: { id: "turn-1", items: [], status: "inProgress" } } });
    if (config.hang) return;
    const turn = { threadId: "thread-1", turnId: "turn-1" };
    send({ method: "item/agentMessage/delta", params: { ...turn, delta: config.reply, itemId: "message-1" } });
    const usage = { cachedInputTokens: 1, inputTokens: 5, outputTokens: 2, reasoningOutputTokens: 0, totalTokens: 7 };
    send({ method: "thread/tokenUsage/updated", params: { ...turn, tokenUsage: { last: usage, modelContextWindow: null, total: usage } } });
    send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", items: [], status: "completed" } } });
  } else if (message.id !== undefined && message.method) {
    send({ id: message.id, result: {} });
  }
});
setInterval(() => undefined, 1000);
`;

const CLAUDE = `
const session = "11111111-1111-4111-8111-111111111111";
lines((message) => {
  if (message.type === "control_request") {
    const response = message.request.subtype === "initialize"
      ? { account: {}, agents: [], available_output_styles: [], commands: [], models: config.models ?? [], output_style: "default" }
      : {};
    send({ response: { request_id: message.request_id, response, subtype: "success" }, type: "control_response" });
  } else if (message.type === "user") {
    send({ apiKeySource: "none", claude_code_version: "9.9.9", cwd: process.cwd(), mcp_servers: [], model: "sonnet", output_style: "default", permissionMode: "default", session_id: session, slash_commands: [], subtype: "init", tools: [], type: "system", uuid: "u1" });
    send({ message: { content: [{ text: config.reply, type: "text" }], id: "msg_1", model: "claude-sonnet", role: "assistant", stop_reason: "end_turn", stop_sequence: null, type: "message", usage: { input_tokens: 3, output_tokens: 2 } }, parent_tool_use_id: null, session_id: session, type: "assistant", uuid: "u2" });
    send({ duration_api_ms: 1, duration_ms: 1, is_error: false, modelUsage: {}, num_turns: 1, permission_denials: [], result: config.reply, session_id: session, subtype: "success", total_cost_usd: config.cost ?? 0.25, type: "result", usage: { cache_creation_input_tokens: 0, cache_read_input_tokens: 0, input_tokens: 3, output_tokens: 2 }, uuid: "u3" });
  }
});
process.stdin.on("end", () => process.exit(0));
`;

export interface FakeCli {
  readonly bin: string;
  configure(config: Record<string, unknown>): void;
  env(): Record<string, string> | undefined;
  pids(): number[];
  records(): string[];
  remove(): void;
  readonly root: string;
}

function fakeCli(
  body: string,
  config: Record<string, unknown>,
  name: string
): FakeCli {
  const root = mkdtempSync(join(tmpdir(), `models-${name}-`));
  const bin = join(root, name);
  writeFileSync(bin, PRELUDE.replace("__DIR__", JSON.stringify(root)) + body);
  chmodSync(bin, 0o755);
  const configure = (value: Record<string, unknown>) =>
    writeFileSync(join(root, "config.json"), JSON.stringify(value));
  configure(config);
  return {
    bin,
    configure,
    env: () => {
      const file = join(root, "env.json");
      return existsSync(file)
        ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, string>)
        : undefined;
    },
    pids: () => {
      const file = join(root, "pids");
      return existsSync(file)
        ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(Number)
        : [];
    },
    records: () => {
      const dir = join(root, "processes");
      return existsSync(dir)
        ? readdirSync(dir).filter((entry) => entry.endsWith(".json"))
        : [];
    },
    remove: () => rmSync(root, { force: true, recursive: true }),
    root,
  };
}

export function fakeCodexCli(config: Record<string, unknown> = {}): FakeCli {
  return fakeCli(CODEX, { reply: "hello from codex", ...config }, "codex");
}

export function fakeClaudeCli(config: Record<string, unknown> = {}): FakeCli {
  return fakeCli(CLAUDE, { reply: "hello from claude", ...config }, "claude");
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
