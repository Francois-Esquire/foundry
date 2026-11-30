import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import type { OpenAIMachine } from "@foundry/usage/providers/openai";

export const REFUSED = Symbol("refused");

export interface FakeCodexOptions {
  readonly before?: readonly string[];
  readonly ignores?: readonly NodeJS.Signals[];
}

const replyTo = (id: number, result: unknown) => {
  if (result === REFUSED) {
    return { error: {}, id };
  }
  return result instanceof Error
    ? { error: { message: result.message }, id }
    : { id, result };
};

export class FakeCodex extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly methods: string[] = [];
  readonly replies: unknown[] = [];
  readonly signals: (NodeJS.Signals | undefined)[] = [];
  killed = false;
  private buffer = "";
  private readonly options: FakeCodexOptions;

  constructor(
    results: Readonly<Record<string, unknown>>,
    options: FakeCodexOptions = {}
  ) {
    super();
    this.options = options;
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk: string) => {
      this.buffer += chunk;
      const lines = this.buffer.split("\n");
      this.buffer = lines.pop() ?? "";
      for (const line of lines) {
        this.receive(JSON.parse(line), results);
      }
    });
  }

  private receive(
    message: { id?: number; method?: string },
    results: Readonly<Record<string, unknown>>
  ): void {
    const { id, method } = message;
    if (method === undefined) {
      this.replies.push(message);
      return;
    }
    this.methods.push(method);
    if (method === "initialize") {
      for (const raw of this.options.before ?? []) {
        this.stdout.write(`${raw}\n`);
      }
    }
    if (id === undefined || !(method === "initialize" || method in results)) {
      return;
    }
    const result = method === "initialize" ? {} : results[method];
    this.stdout.write(`${JSON.stringify(replyTo(id, result))}\n`);
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.signals.push(signal);
    if (signal && this.options.ignores?.includes(signal)) {
      return true;
    }
    this.killed = true;
    this.emit("exit");
    return true;
  }
}

export const codexSpawn = (
  byHome: (codexHome: string | undefined) => Readonly<Record<string, unknown>>,
  options: FakeCodexOptions = {}
) => {
  const children: {
    child: FakeCodex;
    command: string;
    env: Record<string, string>;
  }[] = [];
  const spawn: NonNullable<OpenAIMachine["spawn"]> = (
    command,
    _args,
    spawnOptions
  ) => {
    const child = new FakeCodex(byHome(spawnOptions.env.CODEX_HOME), options);
    children.push({ child, command, env: spawnOptions.env });
    return child;
  };
  return { children, spawn };
};
