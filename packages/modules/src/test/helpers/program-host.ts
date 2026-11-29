import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModuleTransport } from "@foundry/modules/gateway";
import type { Container, Containers, SandboxService } from "@foundry/sandbox";
import { createContainers } from "@foundry/sandbox";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { createFakeDriver } from "@foundry/sandbox/testing";

interface Frame {
  readonly id?: string;
  readonly kind?: string;
  readonly mode?: string;
}

export interface ProgramConnection {
  readonly closed: Promise<void>;
  invoke(frame: Record<string, unknown>): Promise<Frame>;
  readonly sent: Frame[];
  shutdown(): void;
  readonly url: URL;
}

function programConnection(url: URL): {
  readonly connection: ProgramConnection;
  readonly transport: ModuleTransport;
} {
  const queue: unknown[] = [];
  const readers: ((result: IteratorResult<unknown>) => void)[] = [];
  const replies = new Map<string, (frame: Frame) => void>();
  const sent: Frame[] = [];
  const closing = Promise.withResolvers<void>();
  let open = true;
  const deliver = (frame: unknown) => {
    const reader = readers.shift();
    if (reader === undefined) {
      queue.push(frame);
    } else {
      reader({ done: false, value: frame });
    }
  };
  const end = () => {
    open = false;
    closing.resolve();
    for (const reader of readers.splice(0)) {
      reader({ done: true, value: undefined });
    }
  };
  const transport: ModuleTransport = {
    close: () => {
      end();
      return Promise.resolve();
    },
    closed: closing.promise,
    incoming: {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          if (queue.length > 0) {
            return Promise.resolve({ done: false, value: queue.shift() });
          }
          if (!open) {
            return Promise.resolve({ done: true, value: undefined });
          }
          return new Promise<IteratorResult<unknown>>((resolve) => {
            readers.push(resolve);
          });
        },
        return: () => Promise.resolve({ done: true, value: undefined }),
      }),
    },
    send: (value) => {
      const frame = value as Frame;
      sent.push(frame);
      if (frame.kind === "hello") {
        deliver({ kind: "ready", mode: frame.mode, protocol: 1 });
      }
      if (frame.id !== undefined) {
        replies.get(frame.id)?.(frame);
      }
      return Promise.resolve();
    },
  };
  return {
    connection: {
      closed: closing.promise,
      invoke: (frame) => {
        const reply = new Promise<Frame>((resolve) => {
          replies.set(String(frame.id), resolve);
        });
        deliver(frame);
        return reply;
      },
      sent,
      shutdown: () => deliver({ kind: "shutdown", reason: "Program exiting" }),
      url,
    },
    transport,
  };
}

export async function programHost() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "module-host-")));
  const driver = createFakeDriver();
  const registry = createContainers({
    driver,
    instanceLabel: "module-host-test",
    mountTargetRoot: "/foundry",
    store: new MemoryContainerStore(),
  });
  const services: { argv: readonly string[]; stopped: boolean }[] = [];
  const service: SandboxService = {
    id: "module-program",
    startedAt: 0,
    status: "ready",
    terminate: () => new Promise(() => undefined),
    wait: () => new Promise(() => undefined),
  };
  const wrap = (handle: Container): Container =>
    Object.create(handle, {
      services: {
        value: {
          ...handle.services,
          start: (spec: { readonly argv: readonly string[] }) => {
            services.push({ argv: spec.argv, stopped: false });
            return Promise.resolve(service);
          },
          stop: () => {
            const last = services.at(-1);
            if (last !== undefined) {
              last.stopped = true;
            }
            return Promise.resolve();
          },
        },
      },
    }) as Container;
  const containers: Containers = {
    ...registry,
    open: async (id, signal) => wrap(await registry.open(id, signal)),
    start: async (spec, signal) => wrap(await registry.start(spec, signal)),
  };
  const connections: ProgramConnection[] = [];
  const health: string[] = [];
  return {
    connections,
    containers,
    async dispose() {
      await registry.shutdown();
      await rm(root, { force: true, recursive: true });
    },
    driver,
    fetch: (input: Request | string | URL) => {
      health.push(String(input));
      return Promise.resolve(new Response("ready"));
    },
    health,
    registry,
    root,
    services,
    transport: {
      connect: ({ url }: { readonly url: URL }) => {
        const { connection, transport } = programConnection(url);
        connections.push(connection);
        return Promise.resolve(transport);
      },
    },
  };
}
