import { spawn } from "node:child_process";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { recordGroup } from "@foundry/lib/node/spawn-record";

type SpawnHook = NonNullable<Options["spawnClaudeCodeProcess"]>;

export const spawnRecordedCli: SpawnHook = (options) => {
  const child = spawn(options.command, options.args, {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    detached: true,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  recordGroup(child, { signal: options.signal });
  return child;
};
