import { spawn } from "node:child_process";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type { GroupStopResult } from "@foundry/lib/node/spawn-record";
import { recordManagedProcess } from "../harness/record-process";

type SpawnHook = NonNullable<Options["spawnClaudeCodeProcess"]>;
type StopRecordedGroup = () => Promise<GroupStopResult>;

const recordedStops = new WeakMap<object, StopRecordedGroup>();

export const spawnRecordedCli: SpawnHook = (options) => {
  const child = spawn(options.command, options.args, {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    detached: process.platform !== "win32",
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const stop = recordManagedProcess(child, { signal: options.signal });
  if (child.pid !== undefined) {
    recordedStops.set(child, stop);
  }
  return child;
};

export function trackRecordedCliSpawner(spawnHook: SpawnHook): {
  readonly spawn: SpawnHook;
  readonly stopAll: () => Promise<void>;
} {
  const active = new Set<StopRecordedGroup>();
  const runStop = (stop: StopRecordedGroup): Promise<void> =>
    stop()
      .catch(() => undefined)
      .then(() => undefined)
      .finally(() => {
        active.delete(stop);
      });
  return {
    spawn: (options) => {
      const child = spawnHook(options);
      if (typeof child === "object" && child !== null) {
        const stop = recordedStops.get(child);
        if (stop !== undefined) {
          active.add(stop);
          const maybeEmitter = child as {
            readonly once?: (event: string, listener: () => void) => unknown;
          };
          if (typeof maybeEmitter.once === "function") {
            maybeEmitter.once("exit", () => {
              runStop(stop).catch(() => undefined);
            });
          }
        }
      }
      return child;
    },
    async stopAll() {
      const pending = [...active];
      await Promise.all(pending.map(runStop));
    },
  };
}
