import { spawn } from "node:child_process";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import {
  type GroupStopResult,
  recordChild,
  recordGroup,
} from "@foundry/lib/node/spawn-record";

type SpawnHook = NonNullable<Options["spawnClaudeCodeProcess"]>;
type StopRecordedGroup = () => Promise<GroupStopResult>;

const ignore = (): void => undefined;
const recordedStops = new WeakMap<object, StopRecordedGroup>();

export const spawnRecordedCli: SpawnHook = (options) => {
  const detached = process.platform !== "win32";
  const child = spawn(options.command, options.args, {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    detached,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let stop: StopRecordedGroup;
  if (detached) {
    stop = recordGroup(child, { signal: options.signal });
  } else {
    recordChild(child);
    stop = () => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGTERM");
        } catch {
          ignore();
        }
      }
      return Promise.resolve({ emptied: true, saved: true });
    };
  }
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
              stop()
                .catch(() => undefined)
                .finally(() => {
                  active.delete(stop);
                });
            });
          }
        }
      }
      return child;
    },
    async stopAll() {
      const pending = [...active];
      active.clear();
      await Promise.all(pending.map((stop) => stop().catch(() => undefined)));
    },
  };
}
