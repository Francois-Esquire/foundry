import { createConnection, createServer, type Server } from "node:net";
import { SandboxError } from "../errors";

export interface LoopbackPortMapping {
  readonly guestPort: number;
  readonly host: "127.0.0.1";
  readonly hostPort: number;
}

export async function reserveLoopbackPorts(
  guestPorts: readonly number[]
): Promise<readonly LoopbackPortMapping[]> {
  const held: {
    readonly guestPort: number;
    readonly port: number;
    readonly server: Server;
  }[] = [];
  try {
    for (const guestPort of guestPorts) {
      const { port, server } = await bindLoopbackProbe();
      held.push({ guestPort, port, server });
    }
  } finally {
    await Promise.all(held.map(({ server }) => closeServer(server)));
  }
  return Object.freeze(
    held.map(({ guestPort, port }) =>
      Object.freeze({
        guestPort,
        host: "127.0.0.1",
        hostPort: port,
      })
    )
  );
}

export function probeTcp(host: string, port: number): Promise<boolean> {
  return new Promise((resolveProbe) => {
    const socket = createConnection({ host, port });
    const settle = (ready: boolean): void => {
      socket.destroy();
      resolveProbe(ready);
    };
    socket.once("connect", () => {
      settle(true);
    });
    socket.once("error", () => {
      settle(false);
    });
    socket.setTimeout(250, () => {
      settle(false);
    });
  });
}

function bindLoopbackProbe(): Promise<{
  readonly port: number;
  readonly server: Server;
}> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.destroy());
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      if (port > 0) {
        resolve({ port, server });
      } else {
        server.close(() => {
          reject(
            new SandboxError("provider_failed", "could not reserve a host port")
          );
        });
      }
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}
