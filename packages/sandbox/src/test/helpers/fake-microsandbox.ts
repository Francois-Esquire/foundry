import { type ChildProcess, spawn } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

type Recorded = Partial<Record<string, unknown[]>>;

export interface FakeVm {
  readonly config: Recorded;
  readonly execs: FakeExec[];
  gracefulStopFails?: boolean;
  readonly labels: Record<string, string>;
  readonly mounts: { readonly flags: string[]; readonly target: string }[];
  readonly name: string;
  readonly network: Recorded;
  status: "running" | "stopped";
}

export interface FakeExec {
  readonly args: string[];
  readonly cmd: string;
  readonly cwd: string | undefined;
  disposed: number;
  readonly env: Record<string, string>;
  readonly signals: (number | string)[];
  readonly stdin: "null" | "pipe" | undefined;
  readonly tty: boolean;
  readonly user: string | undefined;
}

class SandboxNotFoundError extends Error {}

export interface FakeRuntime {
  failNextDirectoryRead: boolean;
  failNextRename: boolean;
  readonly failRemove: Set<string>;
  installed: boolean;
  installFails: boolean;
  readonly installs: unknown[];
  launching: Promise<void> | undefined;
  noStdin: boolean;
  reset(): void;
  umountFails: boolean;
  version: string | null;
  readonly vms: Map<string, FakeVm>;
}

function createRuntime(): FakeRuntime {
  return {
    failNextDirectoryRead: false,
    failNextRename: false,
    failRemove: new Set<string>(),
    installed: true,
    installFails: false,
    installs: [],
    launching: undefined,
    noStdin: false,
    reset() {
      this.failNextDirectoryRead = false;
      this.failNextRename = false;
      this.failRemove.clear();
      this.installFails = false;
      this.installed = true;
      this.installs.length = 0;
      this.launching = undefined;
      this.noStdin = false;
      this.umountFails = false;
      this.version = "0.8.4";
      this.vms.clear();
    },
    umountFails: false,
    version: "0.8.4",
    vms: new Map(),
  };
}

function recorder<T extends object>(
  target: Recorded,
  nested: Record<string, () => object> = {}
): T {
  const proxy: object = new Proxy(
    {},
    {
      get(_object, key: string) {
        return (...args: unknown[]) => {
          const make = nested[key];
          const [first, configure] = args;
          if (make !== undefined && typeof first === "function") {
            (first as (builder: object) => object)(make());
            target[key] = [];
            return proxy;
          }
          if (make !== undefined && typeof configure === "function") {
            (configure as (builder: object) => object)(make());
            target[key] = [first];
            return proxy;
          }
          target[key] = args;
          target[`all:${key}`] = [...(target[`all:${key}`] ?? []), args];
          return proxy;
        };
      },
    }
  );
  return proxy as T;
}

function flagger(flags: string[]): object {
  const proxy: object = new Proxy(
    {},
    {
      get(_object, key: string) {
        return (...args: unknown[]) => {
          flags.push(args.length === 0 ? key : `${key}:${String(args[0])}`);
          return proxy;
        };
      },
    }
  );
  return proxy;
}

function entryKind(entry: {
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}): string {
  if (entry.isSymbolicLink()) {
    return "symlink";
  }
  if (entry.isDirectory()) {
    return "directory";
  }
  return entry.isFile() ? "file" : "other";
}

function guestFilesOf(runtime: FakeRuntime) {
  return {
    async list(path: string) {
      if (runtime.failNextDirectoryRead) {
        runtime.failNextDirectoryRead = false;
        throw new Error("directory observation failed");
      }
      return Promise.all(
        (await readdir(path, { withFileTypes: true })).map(async (entry) => ({
          kind: entryKind(entry),
          mode: (await lstat(join(path, entry.name))).mode,
          path: join(path, entry.name),
        }))
      );
    },
    async mkdir(path: string) {
      await mkdir(path, { recursive: true });
    },
    read: (path: string) => readFile(path),
    remove: (path: string) => unlink(path),
    async rename(from: string, to: string) {
      if (runtime.failNextRename) {
        runtime.failNextRename = false;
        throw new Error("replacement failed");
      }
      await rename(from, to);
    },
    async stat(path: string) {
      const info = await stat(path);
      return {
        kind: info.isDirectory() ? "directory" : "file",
        mode: info.mode,
      };
    },
    write: (path: string, bytes: Uint8Array) => writeFile(path, bytes),
  };
}

type Event =
  | { readonly data: Uint8Array; readonly kind: "stderr" | "stdout" }
  | { readonly code: number; readonly kind: "exited" };

async function emulated(
  runtime: FakeRuntime,
  cmd: string,
  args: string[]
): Promise<Event[] | undefined> {
  if (cmd === "readlink") {
    const path = args.at(-1) ?? "";
    const target = await (args[0] === "-ez"
      ? realpath(path)
      : readlink(path)
    ).catch(() => undefined);
    if (target === undefined) {
      return [{ code: 1, kind: "exited" }];
    }
    return [
      { data: new TextEncoder().encode(`${target}\0`), kind: "stdout" },
      { code: 0, kind: "exited" },
    ];
  }
  if (cmd === "chmod") {
    const [mode = "", , path = ""] = args;
    await chmod(path, Number.parseInt(mode, 8));
    return [{ code: 0, kind: "exited" }];
  }
  if (cmd === "umount") {
    return runtime.umountFails
      ? [
          { data: new TextEncoder().encode("busy"), kind: "stderr" },
          { code: 32, kind: "exited" },
        ]
      : [{ code: 0, kind: "exited" }];
  }
  return undefined;
}

function execHandle(runtime: FakeRuntime, record: FakeExec) {
  const queue: Event[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  let child: ChildProcess | undefined;
  const push = (event: Event) => {
    queue.push(event);
    wake?.();
  };
  const finish = () => {
    ended = true;
    wake?.();
  };
  const exit = Promise.withResolvers<{ code: number }>();
  const started = emulated(runtime, record.cmd, record.args).then((events) => {
    if (events !== undefined) {
      for (const event of events) {
        push(event);
      }
      exit.resolve({ code: 0 });
      finish();
      return;
    }
    child = spawn(record.cmd, record.args, {
      cwd: record.cwd,
      env: { PATH: process.env.PATH ?? "", ...record.env },
      stdio: [record.stdin === "pipe" ? "pipe" : "ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (data: Buffer) => push({ data, kind: "stdout" }));
    child.stderr?.on("data", (data: Buffer) => push({ data, kind: "stderr" }));
    child.on("close", (code, signal) => {
      if (code !== null) {
        push({ code, kind: "exited" });
      }
      exit.resolve({ code: code ?? (signal === "SIGKILL" ? 137 : 143) });
      finish();
    });
  });
  return {
    async kill() {
      await started;
      child?.kill("SIGKILL");
    },
    async signal(number: number) {
      await started;
      record.signals.push(number);
      child?.kill(number);
    },
    async takeStdin() {
      await started;
      if (runtime.noStdin || !child?.stdin) {
        return null;
      }
      const { stdin } = child;
      return {
        close: () =>
          new Promise<void>((resolve) => {
            stdin.end(resolve);
          }),
        write: (bytes: Uint8Array) =>
          new Promise<void>((resolve, reject) => {
            stdin.write(bytes, (error) => (error ? reject(error) : resolve()));
          }),
      };
    },
    wait: () => exit.promise,
    [Symbol.asyncDispose]() {
      record.disposed += 1;
      child?.kill("SIGKILL");
      return Promise.resolve();
    },
    async *[Symbol.asyncIterator]() {
      await started;
      for (;;) {
        const next = queue.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        if (ended) {
          return;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
    },
  };
}

function stdinMode(options: Recorded): FakeExec["stdin"] {
  if (options.stdinPipe !== undefined) {
    return "pipe";
  }
  return options.stdinNull === undefined ? undefined : "null";
}

function native(runtime: FakeRuntime, vm: FakeVm) {
  return {
    async destroy(options: { force: boolean }) {
      if (!options.force || runtime.failRemove.has(vm.name)) {
        throw new Error("still running");
      }
      if (!runtime.vms.delete(vm.name)) {
        throw new SandboxNotFoundError(vm.name);
      }
    },
    async execStreamWith(
      cmd: string,
      configure: (builder: object) => object
    ): Promise<ReturnType<typeof execHandle>> {
      const options: Recorded = {};
      configure(recorder(options));
      const record: FakeExec = {
        args: (options.args?.[0] as string[] | undefined) ?? [],
        cmd,
        cwd: options.cwd?.[0] as string | undefined,
        disposed: 0,
        env: (options.envs?.[0] as Record<string, string> | undefined) ?? {},
        signals: [],
        stdin: stdinMode(options),
        tty: options.tty?.[0] === true,
        user: options.user?.[0] as string | undefined,
      };
      vm.execs.push(record);
      const { launching } = runtime;
      if (launching !== undefined) {
        await launching;
      }
      return execHandle(runtime, record);
    },
    fs: () => guestFilesOf(runtime),
    killWithTimeout() {
      vm.status = "stopped";
      return Promise.resolve();
    },
    stop() {
      vm.status = "stopped";
      return Promise.resolve();
    },
    stopWithTimeout() {
      if (vm.gracefulStopFails) {
        return Promise.reject(new Error("graceful stop timed out"));
      }
      vm.status = "stopped";
      return Promise.resolve();
    },
  };
}

function builder(runtime: FakeRuntime, name: string) {
  const config: Recorded = {};
  const network: Recorded = {};
  const mounts: FakeVm["mounts"] = [];
  const target = recorder<Record<string, (...args: unknown[]) => unknown>>(
    config,
    {
      network: () =>
        recorder(network, {
          http: () => recorder({}),
          tls: () => recorder(network),
        }),
    }
  );
  return new Proxy(target, {
    get(object, key: string) {
      if (key === "volume") {
        return (path: string, configure: (volume: object) => object) => {
          const flags: string[] = [];
          configure(flagger(flags));
          mounts.push({ flags, target: path });
          return object;
        };
      }
      if (key === "create") {
        return () => {
          const vm: FakeVm = {
            config,
            execs: [],
            labels:
              (config.labels?.[0] as Record<string, string> | undefined) ?? {},
            mounts,
            name,
            network,
            status: "running",
          };
          runtime.vms.set(name, vm);
          return Promise.resolve(native(runtime, vm));
        };
      }
      return object[key];
    },
  });
}

function matches(vm: FakeVm, labels: Record<string, string>): boolean {
  return Object.entries(labels).every(
    ([key, value]) => vm.labels[key] === value
  );
}

export function createFakeMicrosandbox() {
  const runtime = createRuntime();
  const sdk = {
    installRuntime(options: unknown, pinned: unknown) {
      runtime.installs.push([options, pinned]);
      return runtime.installFails
        ? Promise.reject(new Error("download failed"))
        : Promise.resolve({});
    },
    isRuntimeInstalled: () => runtime.installed,
    resolveRuntime: () => ({ msbPath: "/runtime/msb" }),
    resolveRuntimeVersion: () => Promise.resolve(runtime.version),
    Sandbox: {
      builder: (name: string) => builder(runtime, name),
      get(name: string) {
        const vm = runtime.vms.get(name);
        if (vm === undefined) {
          return Promise.reject(new SandboxNotFoundError(name));
        }
        return Promise.resolve(native(runtime, vm));
      },
      listWith(configure: (list: object) => object) {
        const query: Recorded = {};
        configure(recorder(query));
        const labels =
          (query.labels?.[0] as Record<string, string> | undefined) ?? {};
        const limit =
          (query.limit?.[0] as number | undefined) ?? Number.POSITIVE_INFINITY;
        const offset = Number(query.cursor?.[0] ?? 0);
        const all = [...runtime.vms.values()].filter((vm) =>
          matches(vm, labels)
        );
        const page = all.slice(offset, offset + Math.min(limit, 1));
        const end = offset + page.length;
        return Promise.resolve({
          ...(end < all.length ? { nextCursor: String(end) } : {}),
          sandboxes: page.map((vm) => {
            const current = () => {
              const live = runtime.vms.get(vm.name);
              if (live === undefined) {
                throw new SandboxNotFoundError(vm.name);
              }
              return live;
            };
            return {
              config: () =>
                Promise.resolve().then(() => ({
                  kind: "local" as const,
                  name: vm.name,
                  redacted: [],
                  spec: { labels: { ...current().labels, odd: 1 } },
                  unavailable: [],
                })),
              info: () =>
                Promise.resolve().then(() => ({
                  createdAt: null,
                  id: vm.name,
                  lastFailureMessage: null,
                  name: vm.name,
                  status: current().status,
                  updatedAt: null,
                })),
              name: vm.name,
              status: () => Promise.resolve().then(() => current().status),
            };
          }),
        });
      },
      remove(name: string) {
        if (
          runtime.failRemove.has(name) ||
          runtime.vms.get(name)?.status === "running"
        ) {
          return Promise.reject(new Error("still running"));
        }
        if (!runtime.vms.delete(name)) {
          return Promise.reject(new SandboxNotFoundError(name));
        }
        return Promise.resolve();
      },
    },
    SandboxNotFoundError,
  };
  return { runtime, sdk };
}
