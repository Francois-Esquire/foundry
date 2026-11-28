export type CliProcessSignal = "SIGTERM" | "SIGKILL" | "SIGINT" | (string & {});

export interface CliProcessExit {
  readonly code?: number | null;
  readonly signal?: string | null;
}

export interface CliProcess {
  readonly exited?: Promise<CliProcessExit>;
  kill(signal?: CliProcessSignal): boolean;
  on?(
    event: "exit",
    listener: (code: number | null, signal: string | null) => void
  ): void;
  on?(event: "error", listener: (error: Error) => void): void;
  readonly stderr?: ReadableStream<Uint8Array>;
  readonly stdin: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
}

interface CliLineChannelMessages {
  readonly aborted: string;
  readonly closed: string;
  readonly exited: string;
  readonly oversized: string;
  readonly stdin: string;
  readonly stdout: string;
  readonly transport: string;
}

export interface CliLineChannelOptions {
  readonly maxBufferChars: number;
  readonly messages: CliLineChannelMessages;
  readonly onClose: (error: Error) => void;
  readonly onLine: (line: string) => void;
  readonly signal: AbortSignal;
}

export class CliLineChannel {
  private readonly child: CliProcess;
  private readonly signal: AbortSignal;
  private readonly options: CliLineChannelOptions;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  private readonly decoder = new TextDecoder("utf-8");
  private readonly encoder = new TextEncoder();
  private readonly abort: () => void;
  private buffer = "";
  private stopped: boolean;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(child: CliProcess, options: CliLineChannelOptions) {
    this.child = child;
    this.stopped = false;
    this.signal = options.signal;
    this.options = options;
    this.reader = child.stdout.getReader();
    this.writer = child.stdin.getWriter();
    this.abort = () => this.close(new Error(options.messages.aborted));

    if (child.stderr) {
      child.stderr
        .pipeTo(new WritableStream<Uint8Array>())
        .catch(() => undefined);
    }

    child.on?.("exit", () => this.close(new Error(options.messages.exited)));
    child.on?.("error", () =>
      this.close(new Error(options.messages.transport))
    );
    child.exited?.then(
      () => this.close(new Error(options.messages.exited)),
      () => this.close(new Error(options.messages.transport))
    );

    options.signal.addEventListener("abort", this.abort, { once: true });
    if (options.signal.aborted) {
      this.abort();
      return;
    }

    this.pump().catch(() => undefined);
  }

  get closed(): boolean {
    return this.stopped;
  }

  writeLine(line: string): Promise<void> {
    if (this.stopped) {
      return Promise.reject(new Error(this.options.messages.closed));
    }
    const bytes = this.encoder.encode(`${line}\n`);
    const result = this.writeChain.then(() => {
      if (this.stopped) {
        throw new Error(this.options.messages.closed);
      }
      return this.writer.write(bytes);
    });
    this.writeChain = result.catch(() => undefined);
    return result.catch((error: unknown) => {
      this.close(new Error(this.options.messages.stdin));
      throw error;
    });
  }

  close(error: Error): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.signal.removeEventListener("abort", this.abort);
    this.child.kill("SIGTERM");
    this.reader.cancel().catch(() => undefined);
    this.writer.abort(error).catch(() => undefined);
    this.options.onClose(error);
  }

  private async pump(): Promise<void> {
    try {
      while (!this.stopped) {
        const { done, value } = await this.reader.read();
        if (this.stopped) {
          return;
        }
        if (done) {
          const tail = this.decoder.decode();
          if (tail) {
            this.consume(tail);
          }
          const remaining = this.buffer.trim();
          this.buffer = "";
          if (remaining && !this.stopped) {
            this.options.onLine(remaining);
          }
          this.close(new Error(this.options.messages.exited));
          return;
        }
        if (value) {
          this.consume(this.decoder.decode(value, { stream: true }));
        }
      }
    } catch {
      this.close(new Error(this.options.messages.stdout));
    }
  }

  private consume(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > this.options.maxBufferChars) {
      this.close(new Error(this.options.messages.oversized));
      return;
    }
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (this.stopped) {
        return;
      }
      if (line.trim()) {
        this.options.onLine(line);
      }
      if (this.stopped) {
        return;
      }
      newline = this.buffer.indexOf("\n");
    }
  }
}
