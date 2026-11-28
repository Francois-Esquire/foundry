import type { HarnessTurnDriver } from "@foundry/core/agents";
import type { CliProcess } from "../../providers/harness/cli-process";

type Run = Parameters<HarnessTurnDriver["run"]>[0];

export function runOptions(patch: Partial<Run> = {}): Run {
  return {
    input: "new input only",
    onActivity: async () => undefined,
    onSessionId: async () => undefined,
    onToolEvent: async () => undefined,
    permission: async () => ({ behavior: "deny", message: "Needs approval" }),
    profile: {
      allowedTools: ["Read"],
      disallowedTools: ["Bash(git push*)"],
      maxSteps: 4,
      mode: "scheduled",
      unresolved: "deny",
    },
    question: async () => ({
      outcome: "declined",
      reason: "No attended question handler",
    }),
    sessionId: "session-1",
    signal: new AbortController().signal,
    ...patch,
  };
}

export class FakeAppServer implements CliProcess {
  readonly stdin: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly resumeResponses = new Map<string, Record<string, unknown>>();
  readonly messages: Record<string, unknown>[] = [];
  killed = false;
  private buffer = "";
  private readonly decoder = new TextDecoder("utf-8");
  private readonly encoder = new TextEncoder();
  private stdoutController!: ReadableStreamDefaultController<Uint8Array>;
  private readonly exitListeners: ((
    code: number | null,
    signal: string | null
  ) => void)[] = [];
  private readonly errorListeners: ((error: Error) => void)[] = [];

  constructor() {
    this.stdout = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.stdoutController = controller;
      },
    });
    this.stderr = new ReadableStream<Uint8Array>({
      start: () => undefined,
    });
    this.stdin = new WritableStream<Uint8Array>({
      write: (chunk) => {
        this.buffer += this.decoder.decode(chunk, { stream: true });
        const lines = this.buffer.split("\n");
        this.buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (line.trim()) {
            this.handleMessage(JSON.parse(line) as Record<string, unknown>);
          }
        }
      },
    });
  }

  private handleMessage(message: Record<string, unknown>): void {
    this.messages.push(message);
    switch (message.method) {
      case "initialize":
      case "account/login/start":
      case "turn/interrupt":
      case "turn/steer":
        this.send({ id: message.id, result: {} });
        break;
      case "thread/start":
      case "thread/resume":
        this.send({ id: message.id, result: this.threadResult(message) });
        break;
      case "turn/start":
        this.send({
          id: message.id,
          result: { turn: { id: "turn-1", status: "inProgress" } },
        });
        break;
      default:
        break;
    }
  }

  on(
    event: "exit",
    listener: (code: number | null, signal: string | null) => void
  ): void;
  on(event: "error", listener: (error: Error) => void): void;
  on(
    event: "exit" | "error",
    listener:
      | ((code: number | null, signal: string | null) => void)
      | ((error: Error) => void)
  ): void {
    if (event === "exit") {
      this.exitListeners.push(
        listener as (code: number | null, signal: string | null) => void
      );
    } else {
      this.errorListeners.push(listener as (error: Error) => void);
    }
  }

  emitExit(code: number | null = 0, signal: string | null = null): void {
    for (const listener of this.exitListeners) {
      listener(code, signal);
    }
  }

  emitError(error: Error): void {
    for (const listener of this.errorListeners) {
      listener(error);
    }
  }

  private threadResult(message: Record<string, unknown>) {
    const params = message.params as Record<string, unknown>;
    return (
      this.resumeResponses.get(String(params.threadId)) ?? {
        thread: { id: "thread-1" },
      }
    );
  }

  send(message: unknown): void {
    this.sendRaw(`${JSON.stringify(message)}\n`);
  }

  sendRaw(text: string): void {
    this.stdoutController.enqueue(this.encoder.encode(text));
  }

  sendBytes(bytes: Uint8Array): void {
    this.stdoutController.enqueue(bytes);
  }

  kill(): boolean {
    this.killed = true;
    return true;
  }
}

export async function collect(
  source: AsyncIterable<unknown>
): Promise<unknown[]> {
  const result: unknown[] = [];
  for await (const value of source) {
    result.push(value);
  }
  return result;
}
