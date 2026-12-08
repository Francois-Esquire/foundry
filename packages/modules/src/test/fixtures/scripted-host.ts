import { createInterface } from "node:readline";

interface BunWebSocket {
  close(code?: number, reason?: string): void;
  send(data: string): void;
}

interface BunRuntime {
  serve(options: {
    fetch(
      request: Request,
      host: { upgrade(request: Request): boolean }
    ): Response | undefined;
    hostname: string;
    port: number;
    websocket: {
      close(ws: BunWebSocket, code: number, reason: string): void;
      message(ws: BunWebSocket, message: string | Buffer): void;
      open(ws: BunWebSocket): void;
    };
  }): { readonly port: number };
}

const { Bun } = globalThis as unknown as { readonly Bun: BunRuntime };
let socket: BunWebSocket | undefined;
const print = (value: unknown) =>
  process.stdout.write(`${JSON.stringify(value)}\n`);
const server = Bun.serve({
  fetch(request, host) {
    if (host.upgrade(request)) {
      return;
    }
    return new Response(null, { status: 400 });
  },
  hostname: "127.0.0.1",
  port: 0,
  websocket: {
    close(_ws, code, reason) {
      print({ code, event: "close", reason });
    },
    message(_ws, message) {
      print({ event: "frame", frame: JSON.parse(String(message)) });
    },
    open(ws) {
      socket = ws;
      print({ event: "open" });
    },
  },
});
print({ event: "listening", port: server.port });
const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  const command = JSON.parse(line) as {
    readonly close?: readonly [number, string];
    readonly send?: unknown;
  };
  if (command.send !== undefined) {
    socket?.send(JSON.stringify(command.send));
  }
  if (command.close !== undefined) {
    socket?.close(command.close[0], command.close[1]);
  }
}
