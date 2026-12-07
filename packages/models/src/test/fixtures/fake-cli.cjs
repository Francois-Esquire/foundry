"use strict";
const {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} = require("node:fs");
const { join } = require("node:path");

function readLines(handle) {
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let end = buffer.indexOf("\n");
    while (end >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (line.trim()) {
        handle(JSON.parse(line));
      }
      end = buffer.indexOf("\n");
    }
  });
}

function handleCodexMessage(config, send, message) {
  if (message.method === "initialize") {
    send({
      id: message.id,
      result: { capabilities: {}, userAgent: "codex_cli_rs/0.999.0" },
    });
    return;
  }
  if (message.method === "model/list") {
    if (config.listError) {
      send({
        error: { code: -32_000, message: config.listError },
        id: message.id,
      });
    } else if (!config.listHang) {
      send({ id: message.id, result: { data: config.models ?? [] } });
    }
    return;
  }
  if (message.method === "thread/start" || message.method === "thread/resume") {
    send({ id: message.id, result: { thread: { id: "thread-1" } } });
    return;
  }
  if (message.method === "turn/start") {
    send({
      id: message.id,
      result: { turn: { id: "turn-1", items: [], status: "inProgress" } },
    });
    if (config.hang) {
      return;
    }
    const turn = { threadId: "thread-1", turnId: "turn-1" };
    send({
      method: "item/agentMessage/delta",
      params: { ...turn, delta: config.reply, itemId: "message-1" },
    });
    const usage = {
      cachedInputTokens: 1,
      inputTokens: 5,
      outputTokens: 2,
      reasoningOutputTokens: 0,
      totalTokens: 7,
    };
    send({
      method: "thread/tokenUsage/updated",
      params: {
        ...turn,
        tokenUsage: { last: usage, modelContextWindow: null, total: usage },
      },
    });
    send({
      method: "turn/completed",
      params: {
        threadId: "thread-1",
        turn: { id: "turn-1", items: [], status: "completed" },
      },
    });
    return;
  }
  if (message.id !== undefined && message.method) {
    send({ id: message.id, result: {} });
  }
}

function handleClaudeMessage(config, send, session, message) {
  if (message.type === "control_request") {
    const response =
      message.request.subtype === "initialize"
        ? {
            account: {},
            agents: [],
            available_output_styles: [],
            commands: [],
            models: config.models ?? [],
            output_style: "default",
          }
        : {};
    send({
      response: {
        request_id: message.request_id,
        response,
        subtype: "success",
      },
      type: "control_response",
    });
    return;
  }
  if (message.type !== "user") {
    return;
  }
  send({
    apiKeySource: "none",
    claude_code_version: "9.9.9",
    cwd: process.cwd(),
    mcp_servers: [],
    model: "sonnet",
    output_style: "default",
    permissionMode: "default",
    session_id: session,
    slash_commands: [],
    subtype: "init",
    tools: [],
    type: "system",
    uuid: "u1",
  });
  send({
    message: {
      content: [{ text: config.reply, type: "text" }],
      id: "msg_1",
      model: "claude-sonnet",
      role: "assistant",
      stop_reason: "end_turn",
      stop_sequence: null,
      type: "message",
      usage: { input_tokens: 3, output_tokens: 2 },
    },
    parent_tool_use_id: null,
    session_id: session,
    type: "assistant",
    uuid: "u2",
  });
  send({
    duration_api_ms: 1,
    duration_ms: 1,
    is_error: false,
    modelUsage: {},
    num_turns: 1,
    permission_denials: [],
    result: config.reply,
    session_id: session,
    subtype: "success",
    total_cost_usd: config.cost ?? 0.25,
    type: "result",
    usage: {
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      input_tokens: 3,
      output_tokens: 2,
    },
    uuid: "u3",
  });
}

function runFakeCli(dir, mode) {
  const config = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
  appendFileSync(join(dir, "pids"), `${process.pid}\n`);
  if (Array.isArray(config.recordEnv) && config.recordEnv.length > 0) {
    const recorded = {};
    for (const key of config.recordEnv) {
      if (key in process.env) {
        recorded[key] = process.env[key];
      }
    }
    writeFileSync(join(dir, "env.json"), JSON.stringify(recorded));
  }
  appendFileSync(
    join(dir, "argv"),
    `${JSON.stringify(process.argv.slice(2))}\n`
  );
  const send = (message) =>
    process.stdout.write(`${JSON.stringify(message)}\n`);

  if (config.failAfter) {
    const fail = () => {
      process.stderr.write(`${config.stderr}\n`);
      process.exit(1);
    };
    const wait = () =>
      existsSync(config.failAfter) ? fail() : setTimeout(wait, 20);
    wait();
    return;
  }
  if (config.exitAtOnce) {
    process.exit(1);
  }

  if (mode === "codex") {
    readLines((message) => handleCodexMessage(config, send, message));
    setInterval(() => undefined, 1000);
    return;
  }

  const session = "11111111-1111-4111-8111-111111111111";
  readLines((message) => handleClaudeMessage(config, send, session, message));
  process.stdin.on("end", () => process.exit(0));
}

module.exports = { runFakeCli };
