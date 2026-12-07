import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const HOST_SCRIPT_FIXTURE = fileURLToPath(
  new URL("../fixtures/scripted-host.mjs", import.meta.url)
);

interface HostEvent {
  readonly code?: number;
  readonly event: "close" | "frame" | "listening" | "open";
  readonly frame?: Record<string, unknown>;
  readonly port?: number;
}

export interface ScriptedHost extends AsyncDisposable {
  close(code: number, reason: string): void;
  frame(): Promise<Record<string, unknown>>;
  next(): Promise<HostEvent>;
  send(frame: object): void;
  readonly url: string;
}

export async function startScriptedHost(): Promise<ScriptedHost> {
  const child = spawn("bun", [HOST_SCRIPT_FIXTURE], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  const queued: HostEvent[] = [];
  const waiting: ((event: HostEvent) => void)[] = [];
  lines.on("line", (line) => {
    const event = JSON.parse(line) as HostEvent;
    const waiter = waiting.shift();
    if (waiter) {
      waiter(event);
    } else {
      queued.push(event);
    }
  });
  const next = (): Promise<HostEvent> => {
    const event = queued.shift();
    if (event) {
      return Promise.resolve(event);
    }
    return new Promise((resolve, reject) => {
      const waiter = (value: HostEvent) => {
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        waiting.splice(waiting.indexOf(waiter), 1);
        reject(new Error("The scripted host saw nothing"));
      }, 5000);
      waiting.push(waiter);
    });
  };
  const command = (value: object) => {
    child.stdin.write(`${JSON.stringify(value)}\n`);
  };
  const listening = await next();
  if (listening.event !== "listening" || listening.port === undefined) {
    throw new Error("The scripted host did not start");
  }
  return {
    close: (code, reason) => command({ close: [code, reason] }),
    async frame() {
      const event = await next();
      if (event.event !== "frame" || event.frame === undefined) {
        throw new Error(`Expected a frame, got ${JSON.stringify(event)}`);
      }
      return event.frame;
    },
    next,
    send: (frame) => command({ send: frame }),
    async [Symbol.asyncDispose]() {
      lines.close();
      child.kill("SIGKILL");
      await exited;
    },
    url: `ws://127.0.0.1:${listening.port}/_foundry/module-gateway`,
  };
}
