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

export class FakeCliProcess implements CliProcess {
  readonly stdin: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<{
    readonly exitCode: number | null;
    readonly signal?: string | null;
  }>;
  readonly messages: Record<string, unknown>[] = [];
  killed = false;
  stderrCanceled = false;
  private buffer = "";
  private nextWriteError: Error | undefined;
  private readonly decoder = new TextDecoder("utf-8");
  private readonly encoder = new TextEncoder();
  private stderrController!: ReadableStreamDefaultController<Uint8Array>;
  private stdoutController!: ReadableStreamDefaultController<Uint8Array>;
  protected readonly exitDeferred = Promise.withResolvers<{
    readonly exitCode: number | null;
    readonly signal?: string | null;
  }>();

  constructor() {
    this.exited = this.exitDeferred.promise;
    this.stdout = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.stdoutController = controller;
      },
    });
    this.stderr = new ReadableStream<Uint8Array>({
      cancel: () => {
        this.stderrCanceled = true;
      },
      start: (controller) => {
        this.stderrController = controller;
      },
    });
    this.stdin = new WritableStream<Uint8Array>({
      write: (chunk) => {
        if (this.nextWriteError) {
          const error = this.nextWriteError;
          this.nextWriteError = undefined;
          throw error;
        }
        this.buffer += this.decoder.decode(chunk, { stream: true });
        const lines = this.buffer.split("\n");
        this.buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (line.trim()) {
            this.onLine(JSON.parse(line) as Record<string, unknown>);
          }
        }
      },
    });
  }

  protected onLine(message: Record<string, unknown>): void {
    this.messages.push(message);
  }

  emitExit(exitCode: number | null = 0, signal: string | null = null): void {
    this.exitDeferred.resolve({ exitCode, signal });
  }

  emitStderr(text: string): void {
    this.stderrController.enqueue(this.encoder.encode(text));
  }

  emitError(error: Error): void {
    this.exitDeferred.reject(error);
  }

  closeStdout(): void {
    this.stdoutController.close();
  }

  errorStdout(error: Error): void {
    this.stdoutController.error(error);
  }

  failNextWrite(error: Error): void {
    this.nextWriteError = error;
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

  kill(): void {
    this.killed = true;
  }
}

export class FakeAppServer extends FakeCliProcess {
  readonly resumeResponses = new Map<string, Record<string, unknown>>();
  onModelList?: (message: Record<string, unknown>) => void;
  private holdInterrupt: ((reply: () => void) => void) | undefined;

  protected override onLine(message: Record<string, unknown>): void {
    super.onLine(message);
    switch (message.method) {
      case "initialize":
      case "account/login/start":
      case "turn/steer":
        this.send({ id: message.id, result: {} });
        break;
      case "turn/interrupt": {
        const reply = () => this.send({ id: message.id, result: {} });
        if (this.holdInterrupt) {
          const release = this.holdInterrupt;
          this.holdInterrupt = undefined;
          release(reply);
        } else {
          reply();
        }
        break;
      }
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
      case "model/list":
        this.onModelList?.(message);
        break;
      default:
        break;
    }
  }

  holdNextInterrupt(): Promise<() => void> {
    return new Promise<() => void>((resolve) => {
      this.holdInterrupt = resolve;
    });
  }

  private threadResult(message: Record<string, unknown>) {
    const params = message.params as Record<string, unknown>;
    return (
      this.resumeResponses.get(String(params.threadId)) ?? {
        thread: { id: "thread-1" },
      }
    );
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
