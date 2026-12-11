import type { CliProcess } from "../../providers/harness/cli-process";

export class FakePi implements CliProcess {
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
  private readonly exitDeferred = Promise.withResolvers<{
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
          if (!line.trim()) {
            continue;
          }
          const message = JSON.parse(line) as Record<string, unknown>;
          this.messages.push(message);
          if (message.type !== "extension_ui_response") {
            this.send({
              command: message.type,
              data:
                message.type === "get_state"
                  ? { sessionId: "native-1" }
                  : { disposition: "started" },
              id: message.id,
              success: true,
              type: "response",
            });
          }
        }
      },
    });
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

  send(event: unknown): void {
    this.sendRaw(`${JSON.stringify(event)}\n`);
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
