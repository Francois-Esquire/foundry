import { CliLineChannel, type CliProcess } from "../harness/cli-process";
import { record } from "../harness/payload";

const MAX_FRAME_BYTES = 8 * 1024 * 1024;

export class AppServerConnection {
  private readonly pending = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (error: Error) => void }
  >();
  private nextId = 1;
  private readonly channel: CliLineChannel;
  private readonly receive: (
    method: string,
    params: Record<string, unknown>,
    id?: string | number
  ) => Promise<void>;
  private delivery: Promise<void> = Promise.resolve();
  private closeNotified: boolean;
  private readonly notifyClose: (error: Error) => void;

  constructor(
    child: CliProcess,
    signal: AbortSignal,
    receive: (
      method: string,
      params: Record<string, unknown>,
      id?: string | number
    ) => Promise<void>,
    onClose: (error: Error) => void = () => undefined
  ) {
    this.receive = receive;
    this.closeNotified = false;
    this.notifyClose = (error) => {
      if (this.closeNotified) {
        return;
      }
      this.closeNotified = true;
      onClose(error);
    };
    this.channel = new CliLineChannel(child, {
      label: "Codex app-server",
      maxLineBytes: MAX_FRAME_BYTES,
      onClose: (error, reason) => {
        for (const pending of this.pending.values()) {
          pending.reject(error);
        }
        this.pending.clear();
        if (reason === "exited") {
          const onAbort = () => this.notifyClose(error);
          signal.addEventListener("abort", onAbort, { once: true });
          this.delivery.finally(() => {
            signal.removeEventListener("abort", onAbort);
            this.notifyClose(error);
          });
          return;
        }
        this.notifyClose(error);
      },
      onLine: (line) => {
        try {
          this.deliver(record(JSON.parse(line)));
        } catch {
          this.close(new Error("Codex app-server emitted invalid JSON."));
        }
      },
      signal,
    });
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.channel.closed) {
      return Promise.reject(
        new Error("Codex app-server connection is closed.")
      );
    }
    const id = this.nextId;
    this.nextId += 1;
    const promise = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { reject, resolve });
    });
    this.write({ id, method, params });
    return promise;
  }

  notify(method: string, params?: unknown): void {
    this.write({ method, ...(params === undefined ? {} : { params }) });
  }

  respond(id: string | number, result: unknown): void {
    this.write({ id, result });
  }

  reject(id: string | number): void {
    this.write({
      error: { code: -32_601, message: "Unsupported host request" },
      id,
    });
  }

  respondError(id: string | number, message: string): void {
    this.write({ error: { code: -32_000, message }, id });
  }

  close(error = new Error("Codex connection closed.")): void {
    this.channel.close(error);
    this.notifyClose(error);
  }

  private write(message: unknown): void {
    if (!this.channel.closed) {
      this.channel.writeLine(JSON.stringify(message)).catch(() => undefined);
    }
  }

  private deliver(message: Record<string, unknown>): void {
    if (typeof message.method === "string") {
      const { method } = message;
      const id =
        typeof message.id === "string" || typeof message.id === "number"
          ? message.id
          : undefined;
      this.delivery = this.delivery
        .then(() => this.receive(method, record(message.params), id))
        .catch(() => this.close(new Error("Codex host request failed.")));
      return;
    }
    if (typeof message.id !== "number") {
      return;
    }
    const pending = this.pending.get(message.id);
    this.pending.delete(message.id);
    if (message.error) {
      pending?.reject(new Error("Codex app-server rejected a request."));
    } else {
      pending?.resolve(message.result);
    }
  }
}
