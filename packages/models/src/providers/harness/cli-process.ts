const DEFAULT_EXIT_DRAIN_TIMEOUT_MS = 1000;
const DEFAULT_KILL_SETTLE_TIMEOUT_MS = 8000;
const DEFAULT_STREAM_CLOSE_TIMEOUT_MS = 250;
const DEFAULT_STDERR_TAIL_BYTES = 8 * 1024;
const NEWLINE_BYTE = 0x0a;
const ignore = (): void => undefined;

export interface CliProcess {
  readonly exited: Promise<{
    readonly exitCode: number | null;
    readonly signal?: string | null;
  }>;
  kill(signal?: string): void | Promise<void>;
  readonly stderr?: ReadableStream<Uint8Array>;
  readonly stdin: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
}

export type CliSpawn = (
  argv: readonly string[],
  options: {
    cwd: string;
    env: Readonly<Record<string, string>>;
    signal: AbortSignal;
  }
) => Promise<CliProcess>;

export type CliLineChannelCloseReason =
  | "aborted"
  | "exited"
  | "oversized"
  | "stdin"
  | "stdout"
  | "transport";

export interface CliLineChannelOptions {
  readonly exitDrainTimeoutMs?: number;
  readonly killSettleTimeoutMs?: number;
  readonly label: string;
  readonly maxLineBytes: number;
  readonly maxStderrBytes?: number;
  readonly onClose: (error: Error, reason?: CliLineChannelCloseReason) => void;
  readonly onLine: (line: string) => void;
  readonly signal: AbortSignal;
}

export function drainDeliveryOnExit(
  delivery: Promise<void>,
  signal: AbortSignal,
  finish: () => void,
  timeoutMs = DEFAULT_EXIT_DRAIN_TIMEOUT_MS
): void {
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const complete = () => {
    if (settled) {
      return;
    }
    settled = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    signal.removeEventListener("abort", complete);
    finish();
  };
  if (signal.aborted) {
    complete();
    return;
  }
  signal.addEventListener("abort", complete, { once: true });
  timer = setTimeout(complete, timeoutMs);
  delivery.then(complete, complete);
}

function closeMessage(
  label: string,
  reason: CliLineChannelCloseReason | "closed"
): string {
  switch (reason) {
    case "aborted":
      return `${label} process canceled.`;
    case "closed":
      return `${label} connection is closed.`;
    case "exited":
      return `${label} process exited.`;
    case "oversized":
      return `${label} protocol line exceeded size limit.`;
    case "stdin":
      return `${label} stdin transport failed.`;
    case "stdout":
      return `${label} stdout transport failed.`;
    case "transport":
      return `${label} transport failed.`;
    default:
      return `${label} connection closed.`;
  }
}

export class CliLineChannel {
  private readonly child: CliProcess;
  private readonly signal: AbortSignal;
  private readonly options: CliLineChannelOptions;
  private readonly exitDrainTimeoutMs: number;
  private readonly killSettleTimeoutMs: number;
  private readonly maxStderrBytes: number;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  private readonly stderrReader:
    | ReadableStreamDefaultReader<Uint8Array>
    | undefined;
  private readonly decoder = new TextDecoder("utf-8");
  private readonly encoder = new TextEncoder();
  private readonly abort: () => void;
  private readonly stderrTask: Promise<void>;
  private readonly done: Promise<void>;
  private readonly pendingChunks: Uint8Array[] = [];
  private readonly stderrChunks: Uint8Array[] = [];
  private pendingBytes = 0;
  private stderrBytes = 0;
  private stopped: boolean;
  private processExited: boolean;
  private exitTimer: ReturnType<typeof setTimeout> | undefined;
  private closeError: Error | undefined;
  private streamsCanceled: Promise<void> | undefined;
  private killTask: Promise<void> | undefined;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(child: CliProcess, options: CliLineChannelOptions) {
    const maxStderrBytes = options.maxStderrBytes ?? DEFAULT_STDERR_TAIL_BYTES;
    if (!Number.isSafeInteger(maxStderrBytes) || maxStderrBytes < 0) {
      throw new RangeError(
        `${options.label} maxStderrBytes must be a non-negative safe integer.`
      );
    }
    this.child = child;
    this.stopped = false;
    this.processExited = false;
    this.signal = options.signal;
    this.options = options;
    this.exitDrainTimeoutMs =
      options.exitDrainTimeoutMs ?? DEFAULT_EXIT_DRAIN_TIMEOUT_MS;
    this.killSettleTimeoutMs =
      options.killSettleTimeoutMs ?? DEFAULT_KILL_SETTLE_TIMEOUT_MS;
    this.maxStderrBytes = maxStderrBytes;
    this.reader = child.stdout.getReader();
    this.writer = child.stdin.getWriter();
    this.stderrReader = child.stderr?.getReader();
    this.abort = () => this.closeWithReason("aborted");

    child.exited.then(
      () => {
        this.processExited = true;
        if (this.stopped) {
          return;
        }
        this.exitTimer = setTimeout(() => {
          this.exitTimer = undefined;
          this.closeWithReason("exited");
        }, this.exitDrainTimeoutMs);
      },
      () => {
        this.processExited = true;
        this.closeWithReason("transport");
      }
    );

    options.signal.addEventListener("abort", this.abort, { once: true });
    if (options.signal.aborted) {
      this.abort();
    }

    this.writer.closed.catch(() => {
      if (!(this.stopped || this.processExited)) {
        this.closeWithReason("stdin");
      }
    });

    this.stderrTask = this.stderrReader
      ? this.drainStderr(this.stderrReader)
      : Promise.resolve();
    this.done = this.pump();
  }

  get closed(): boolean {
    return this.stopped;
  }

  get settled(): Promise<void> {
    return this.done;
  }

  get stderrTail(): string {
    if (this.stderrBytes === 0) {
      return "";
    }
    const combined = new Uint8Array(this.stderrBytes);
    let offset = 0;
    for (const chunk of this.stderrChunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder("utf-8").decode(combined).trim();
  }

  writeLine(line: string): Promise<void> {
    if (this.stopped) {
      return Promise.reject(this.errorFor("closed"));
    }
    const bytes = this.encoder.encode(`${line}\n`);
    const result = this.writeChain.then(() => {
      if (this.stopped) {
        throw this.errorFor("closed");
      }
      return this.writer.write(bytes);
    });
    this.writeChain = result.catch(() => undefined);
    return result.catch((error: unknown) => {
      if (!this.processExited) {
        this.closeWithReason("stdin");
      }
      throw error;
    });
  }

  close(error: Error): void {
    this.shutdown(error);
  }

  private errorFor(reason: CliLineChannelCloseReason | "closed"): Error {
    return new Error(closeMessage(this.options.label, reason));
  }

  private closeWithReason(reason: CliLineChannelCloseReason): void {
    this.shutdown(this.errorFor(reason), reason);
  }

  private clearExitTimer(): void {
    if (this.exitTimer !== undefined) {
      clearTimeout(this.exitTimer);
      this.exitTimer = undefined;
    }
  }

  private cancelStreams(error: Error): Promise<void> {
    this.streamsCanceled ??= Promise.all([
      this.reader.cancel().catch(() => undefined),
      this.stderrReader?.cancel().catch(() => undefined),
      this.writer.abort(error).catch(() => undefined),
    ]).then(() => undefined);
    return this.streamsCanceled;
  }

  private releaseLocks(): void {
    for (const handle of [this.reader, this.writer, this.stderrReader]) {
      if (!handle) {
        continue;
      }
      try {
        handle.releaseLock();
      } catch {
        ignore();
      }
    }
  }

  private triggerKill(): Promise<void> {
    if (this.killTask !== undefined) {
      return this.killTask;
    }
    try {
      this.killTask = Promise.resolve(this.child.kill("SIGTERM")).catch(() => {
        this.processExited = true;
      });
    } catch {
      this.processExited = true;
      this.killTask = Promise.resolve();
    }
    return this.killTask;
  }

  private awaitBounded(
    task: Promise<unknown>,
    timeoutMs: number
  ): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    return Promise.race([task.then(ignore, ignore), deadline]).finally(() => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    });
  }

  private shutdown(error: Error, reason?: CliLineChannelCloseReason): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.closeError = error;
    this.clearExitTimer();
    this.signal.removeEventListener("abort", this.abort);
    this.pendingChunks.length = 0;
    this.pendingBytes = 0;
    this.triggerKill();
    this.cancelStreams(error);
    this.options.onClose(error, reason);
  }

  private appendStderr(chunk: Uint8Array): void {
    if (chunk.byteLength === 0 || this.maxStderrBytes <= 0) {
      return;
    }
    if (chunk.byteLength >= this.maxStderrBytes) {
      this.stderrChunks.length = 0;
      this.stderrChunks.push(
        chunk.slice(chunk.byteLength - this.maxStderrBytes)
      );
      this.stderrBytes = this.maxStderrBytes;
      return;
    }
    this.stderrChunks.push(chunk.slice());
    this.stderrBytes += chunk.byteLength;
    let excess = this.stderrBytes - this.maxStderrBytes;
    while (excess > 0 && this.stderrChunks.length > 0) {
      const [first] = this.stderrChunks;
      if (!first) {
        break;
      }
      if (first.byteLength <= excess) {
        this.stderrChunks.shift();
        this.stderrBytes -= first.byteLength;
        excess -= first.byteLength;
      } else {
        this.stderrChunks[0] = first.subarray(excess);
        this.stderrBytes -= excess;
        excess = 0;
      }
    }
  }

  private async drainStderr(
    reader: ReadableStreamDefaultReader<Uint8Array>
  ): Promise<void> {
    try {
      while (!this.stopped) {
        const { done, value } = await reader.read();
        if (done) {
          return;
        }
        if (value && value.byteLength > 0) {
          this.appendStderr(value);
        }
      }
    } catch {
      ignore();
    }
  }

  private async cleanupPump(): Promise<void> {
    this.clearExitTimer();
    this.signal.removeEventListener("abort", this.abort);
    const streamTimeoutMs = Math.min(
      this.killSettleTimeoutMs,
      DEFAULT_STREAM_CLOSE_TIMEOUT_MS
    );
    try {
      await Promise.all([
        this.awaitBounded(
          this.killTask ?? Promise.resolve(),
          this.killSettleTimeoutMs
        ),
        this.awaitBounded(
          Promise.all([
            this.cancelStreams(this.closeError ?? this.errorFor("exited")),
            this.stderrTask,
            this.writeChain,
          ]),
          streamTimeoutMs
        ),
      ]);
    } finally {
      this.releaseLocks();
    }
  }

  private async pump(): Promise<void> {
    try {
      while (!this.stopped) {
        const { done, value } = await this.reader.read();
        if (this.stopped) {
          return;
        }
        if (done) {
          if (this.pendingBytes > 0) {
            const line = this.decoder.decode(this.takePendingBytes());
            if (line.trim() && !this.stopped) {
              this.options.onLine(line);
            }
          }
          this.closeWithReason("exited");
          return;
        }
        if (value && value.byteLength > 0) {
          this.consumeBytes(value);
        }
      }
    } catch {
      this.closeWithReason("stdout");
    } finally {
      await this.cleanupPump();
    }
  }

  private takePendingBytes(tail?: Uint8Array): Uint8Array {
    const total = this.pendingBytes + (tail?.byteLength ?? 0);
    const combined = new Uint8Array(total);
    let offset = 0;
    for (const part of this.pendingChunks) {
      combined.set(part, offset);
      offset += part.byteLength;
    }
    if (tail && tail.byteLength > 0) {
      combined.set(tail, offset);
    }
    this.pendingChunks.length = 0;
    this.pendingBytes = 0;
    return combined;
  }

  private consumeBytes(chunk: Uint8Array): void {
    let offset = 0;
    while (offset < chunk.byteLength && !this.stopped) {
      const newline = chunk.indexOf(NEWLINE_BYTE, offset);
      if (newline === -1) {
        const tail = chunk.subarray(offset);
        if (this.pendingBytes + tail.byteLength > this.options.maxLineBytes) {
          this.closeWithReason("oversized");
          return;
        }
        this.pendingChunks.push(tail.slice());
        this.pendingBytes += tail.byteLength;
        return;
      }
      const segment = chunk.subarray(offset, newline);
      if (this.pendingBytes + segment.byteLength > this.options.maxLineBytes) {
        this.closeWithReason("oversized");
        return;
      }
      const bytes =
        this.pendingChunks.length === 0
          ? segment
          : this.takePendingBytes(segment);
      offset = newline + 1;
      const line = this.decoder.decode(bytes);
      if (line.trim()) {
        this.options.onLine(line);
      }
    }
  }
}
