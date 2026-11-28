import { CliLineChannel, type CliProcess } from "../harness/cli-process";
import { record } from "../harness/payload";

const MAX_RECORD_CHARS = 16 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;

export class PiRpc {
  private readonly pending = new Map<
    string,
    {
      resolve(value: unknown): void;
      reject(error: Error): void;
      timer: ReturnType<typeof setTimeout>;
      command: string;
    }
  >();
  private delivery: Promise<void> = Promise.resolve();
  private readonly channel: CliLineChannel;

  constructor(
    child: CliProcess,
    signal: AbortSignal,
    receive: (event: Record<string, unknown>) => Promise<void>,
    onClose: (error: Error) => void
  ) {
    this.channel = new CliLineChannel(child, {
      maxBufferChars: MAX_RECORD_CHARS,
      messages: {
        aborted: "Pi connection closed.",
        closed: "Pi connection is closed.",
        exited: "Pi process exited.",
        oversized: "Pi protocol record exceeded the size limit.",
        stdin: "Pi input failed.",
        stdout: "Pi output failed.",
        transport: "Pi process failed to start.",
      },
      onClose: (error) => {
        for (const { reject, timer } of this.pending.values()) {
          clearTimeout(timer);
          reject(error);
        }
        this.pending.clear();
        onClose(error);
      },
      onLine: (line) => {
        try {
          const event = record(JSON.parse(line));
          if (typeof event.type !== "string") {
            throw new Error("Invalid Pi record.");
          }
          if (event.type === "response") {
            this.respond(event);
          } else {
            this.delivery = this.delivery.then(() => receive(event));
            this.delivery.catch(() =>
              this.fail(new Error("Pi event handling failed."))
            );
          }
        } catch {
          this.fail(new Error("Pi returned an invalid protocol record."));
        }
      },
      signal,
    });
  }

  private respond(event: Record<string, unknown>): void {
    const id = String(event.id);
    const waiting = this.pending.get(id);
    if (!waiting) {
      return;
    }
    this.pending.delete(id);
    clearTimeout(waiting.timer);
    if (event.success === true) {
      waiting.resolve(event.data);
    } else {
      waiting.reject(
        new Error(
          `Pi command ${waiting.command} failed; diagnostics are withheld.`
        )
      );
    }
  }

  request(type: string, data: Record<string, unknown> = {}): Promise<unknown> {
    if (this.channel.closed) {
      return Promise.reject(new Error("Pi connection is closed."));
    }
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => this.fail(new Error(`Pi command ${type} timed out.`)),
        REQUEST_TIMEOUT_MS
      );
      this.pending.set(id, { command: type, reject, resolve, timer });
      this.send({ ...data, id, type }).catch(() =>
        this.fail(new Error("Pi input failed."))
      );
    });
  }

  send(value: Record<string, unknown>): Promise<void> {
    return this.channel.writeLine(JSON.stringify(value));
  }

  private fail(error: Error): void {
    this.channel.close(error);
  }

  close(): void {
    this.fail(new Error("Pi connection closed."));
  }
}
