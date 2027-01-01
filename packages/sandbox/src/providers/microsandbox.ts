import { posix } from "node:path";
import type { Storage } from "@foundry/core/storage";
import type {
  ExecHandle,
  Sandbox as MicroSandbox,
  SandboxBuilder,
  SandboxConfigInspection,
} from "microsandbox";
import { BoundedBytes } from "../containers/bounded-bytes";
import type {
  ContainerSpec,
  Driver,
  DriverCapabilities,
  DriverExecOptions,
  DriverHandle,
  DriverProcess,
  NetworkAllowlist,
} from "../containers/driver";
import { isTcpPort } from "../containers/spec";
import { SandboxError } from "../errors";
import { type ResolvedHostMount, resolveHostMountSpecs } from "../node/mounts";
import {
  type LoopbackPortMapping,
  probeTcp,
  reserveLoopbackPorts,
} from "../node/network";
import type {
  SandboxCommand,
  SandboxDirectoryEntry,
  SandboxEndpoint,
  SandboxExecResult,
  SandboxShell,
} from "../sandbox";
import { pipedProcess } from "./microsandbox/piped-process";
import { guestStorage } from "./microsandbox/storage";

export interface MicrosandboxDriverOptions {
  readonly allowedMountRoots?: readonly string[] | (() => readonly string[]);
  readonly allowedMountRootsById?: Readonly<
    Record<string, readonly string[] | (() => readonly string[])>
  >;
}

export function microsandboxRemovalHint(name: string): string {
  return `\`msb rm -f ${name}\` (msb is node_modules/.bin/msb, in the Foundry install)`;
}

async function sdk() {
  return import("microsandbox");
}

type ExecBuilder = Parameters<Parameters<MicroSandbox["execWith"]>[1]>[0];

type MicrosandboxMountBuilder = Parameters<
  Parameters<SandboxBuilder["volume"]>[1]
>[0];
type MicrosandboxNetworkBuilder = Parameters<
  Parameters<SandboxBuilder["network"]>[0]
>[0];
type MicrosandboxNetworkPolicy = import("microsandbox").NetworkPolicy;

const PULL_POLICY = {
  always: "always",
  missing: "if-missing",
  never: "never",
} as const;

const DEFAULT_ALLOWLIST_PORT = 443;
const TRUSTED_GUEST_PATH =
  "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

const MICROSANDBOX_CAPABILITIES: DriverCapabilities = Object.freeze({
  endpoints: Object.freeze(["loopback"] as const),
  lifetime: Object.freeze({ idle: false, ttl: false }),
  listing: true,
  mounts: Object.freeze(["host-directory"] as const),
  network: Object.freeze(["none", "allowlist", "open"] as const),
  pause: false,
  reconnect: false,
  secrets: false,
});

let installing: Promise<void> | undefined;
const MICROSANDBOX_MIN_RUNTIME_PATCH = 4;
const MICROSANDBOX_SUPPORTED_RUNTIME_PATTERN = /^0\.8\.(\d+)$/;
const MAX_SERVICE_OUTPUT_BYTES = 1024 * 1024;
const MAX_EXEC_OUTPUT_BYTES = 16 * 1024 * 1024;
const REMOVE_STOP_TIMEOUT_MS = 2000;
const SIGTERM = 15;

export function createMicrosandboxDriver(
  options: MicrosandboxDriverOptions = {}
): Driver<MicroSandbox> {
  const allowedMountRoots = options.allowedMountRoots ?? [];
  const resolveAllowedMountRoots = (): readonly string[] =>
    typeof allowedMountRoots === "function"
      ? allowedMountRoots()
      : allowedMountRoots;
  const resolveAllowedMountRootsById = ():
    | Readonly<Record<string, readonly string[]>>
    | undefined => {
    const byId = options.allowedMountRootsById;
    if (byId === undefined) {
      return undefined;
    }
    return Object.fromEntries(
      Object.entries(byId).map(([id, value]) => [
        id,
        typeof value === "function" ? value() : value,
      ])
    );
  };
  return {
    capabilities: MICROSANDBOX_CAPABILITIES,
    async create({ spec }) {
      const mounts = await resolveHostMountSpecs(
        spec.mounts,
        resolveAllowedMountRoots(),
        resolveAllowedMountRootsById()
      );
      const ports = await reserveLoopbackPorts(
        spec.expose.map((entry) => entry.port)
      );
      const { Sandbox } = await sdk();
      const sandbox = await applySpec(
        Sandbox.builder(spec.name),
        spec,
        mounts,
        ports
      ).create();
      return new MicrosandboxHandle(sandbox, spec, ports);
    },
    async install() {
      installing ??= (async () => {
        const { installRuntime } = await sdk();
        await installRuntime({}, { force: true });
      })().catch((error: unknown) => {
        installing = undefined;
        throw error;
      });
      await installing;
    },
    async isInstalled() {
      const { isRuntimeInstalled, resolveRuntime, resolveRuntimeVersion } =
        await sdk();
      if (!isRuntimeInstalled()) {
        return false;
      }
      return isSupportedRuntimeVersion(
        await resolveRuntimeVersion(resolveRuntime().msbPath)
      );
    },
    async listResources(query) {
      const { Sandbox, SandboxNotFoundError } = await sdk();
      const page = await Sandbox.listWith((list) => {
        let configured = list.labels({ ...query.labels });
        if (query.limit !== undefined) {
          configured = configured.limit(query.limit);
        }
        if (query.cursor !== undefined) {
          configured = configured.cursor(query.cursor);
        }
        return configured;
      });
      const inspected = await Promise.all(
        page.sandboxes.map(async (handle) => {
          try {
            const [info, config] = await Promise.all([
              handle.info(),
              handle.config(),
            ]);
            return {
              labels: labelsOf(config),
              name: handle.name,
              status: info.status,
            };
          } catch (error: unknown) {
            if (error instanceof SandboxNotFoundError) {
              return;
            }
            throw error;
          }
        })
      );
      return {
        resources: inspected.filter((resource) => resource !== undefined),
        ...(page.nextCursor === undefined
          ? {}
          : { nextCursor: page.nextCursor }),
      };
    },
    manualRemovalHint: microsandboxRemovalHint,
    name: "microsandbox",
    removeResource: removeIfPresent,
    async stopResource(name) {
      const { Sandbox } = await sdk();
      try {
        const handle = await Sandbox.get(name);
        await handle
          .stopWithTimeout(REMOVE_STOP_TIMEOUT_MS)
          .catch(() => handle.killWithTimeout(REMOVE_STOP_TIMEOUT_MS));
      } catch (error: unknown) {
        await ignoreMissingSandbox(error);
      }
    },
    async validateMounts(mounts) {
      await resolveHostMountSpecs(
        mounts,
        resolveAllowedMountRoots(),
        resolveAllowedMountRootsById()
      );
    },
  };
}

async function removeIfPresent(name: string): Promise<void> {
  const { Sandbox } = await sdk();
  await Sandbox.remove(name).catch(ignoreMissingSandbox);
}

async function ignoreMissingSandbox(error: unknown): Promise<void> {
  const { SandboxNotFoundError } = await sdk();
  if (!(error instanceof SandboxNotFoundError)) {
    throw error;
  }
}

function isSupportedRuntimeVersion(version: string | null): boolean {
  if (version === null) {
    return false;
  }
  const match = MICROSANDBOX_SUPPORTED_RUNTIME_PATTERN.exec(version);
  if (match === null) {
    return false;
  }
  return Number(match[1]) >= MICROSANDBOX_MIN_RUNTIME_PATCH;
}

function labelsOf(config: SandboxConfigInspection): Record<string, string> {
  const labels: unknown = config.spec?.labels;
  if (labels === null || typeof labels !== "object") {
    return {};
  }
  return Object.fromEntries(
    Object.entries(labels).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string"
    )
  );
}

function applySpec(
  builder: SandboxBuilder,
  spec: ContainerSpec,
  mounts: readonly ResolvedHostMount[],
  ports: readonly LoopbackPortMapping[]
): SandboxBuilder {
  builder
    .image(spec.image)
    .cpus(spec.cpus)
    .memory(spec.memoryMib)
    .pullPolicy(PULL_POLICY[spec.pull])
    .ephemeral(true)
    .detached(spec.lifetime?.whenReleased === "keep")
    .quietLogs();

  if (Object.keys(spec.env).length > 0) {
    builder.envs({ ...spec.env });
  }
  if (Object.keys(spec.labels).length > 0) {
    builder.labels({ ...spec.labels });
  }
  if (spec.pidsLimit !== undefined) {
    builder.rlimit("nproc", spec.pidsLimit);
  }
  for (const mount of mounts) {
    builder.volume(mount.target, (volume: MicrosandboxMountBuilder) => {
      let configured = volume
        .bind(mount.source)
        .nosuid()
        .nodev()
        .statVirtualization("relaxed")
        .hostPermissions("private");
      if (!mount.executable) {
        configured = configured.noexec();
      }
      if (mount.access === "read-only") {
        configured = configured.readonly();
      }
      return configured;
    });
  }
  configureNetwork(builder, spec, ports);
  return builder;
}

function configureNetwork(
  builder: SandboxBuilder,
  spec: ContainerSpec,
  ports: readonly LoopbackPortMapping[]
): void {
  const defaultIngress: MicrosandboxNetworkPolicy["defaultIngress"] =
    ports.length > 0 ? "allow" : "deny";
  builder.network((network: MicrosandboxNetworkBuilder) => {
    let configured = network.http((http) => http.denyResponse(false));
    if (typeof spec.network === "object") {
      configured = allowlistNetwork(configured, spec.network, defaultIngress);
    } else if (spec.network === "none") {
      configured = configured.policy({
        defaultEgress: "deny",
        defaultIngress,
        rules: [],
      });
    }
    for (const mapping of ports) {
      assertPrivatePortMapping(mapping);
      configured = configured.portBind(
        mapping.host,
        mapping.hostPort,
        mapping.guestPort
      );
    }
    return configured;
  });
}

function allowlistNetwork(
  network: MicrosandboxNetworkBuilder,
  { destinations }: NetworkAllowlist,
  defaultIngress: MicrosandboxNetworkPolicy["defaultIngress"]
): MicrosandboxNetworkBuilder {
  const portsOf = (destination: NetworkAllowlist["destinations"][number]) =>
    destination.ports ?? [DEFAULT_ALLOWLIST_PORT];
  const interceptedPorts = [...new Set(destinations.flatMap(portsOf))];
  return network
    .policy({
      defaultEgress: "deny",
      defaultIngress,
      rules: destinations.map((destination) => ({
        action: "allow",
        destination: { domain: destination.host, kind: "domain" },
        direction: "egress",
        ports: portsOf(destination).map((port) => ({ end: port, start: port })),
        protocols: ["tcp"],
      })),
    })
    .strict(true)
    .tls((tls) => tls.interceptedPorts(interceptedPorts).verifyUpstream(true));
}

function assertPrivatePortMapping(mapping: LoopbackPortMapping): void {
  if (mapping.host !== "127.0.0.1") {
    throw new SandboxError(
      "invalid_contract",
      "VM ports may bind only to the loopback interface"
    );
  }
  if (!(isTcpPort(mapping.guestPort) && isTcpPort(mapping.hostPort))) {
    throw new SandboxError(
      "invalid_contract",
      "VM port mappings must contain valid TCP ports"
    );
  }
}

function toPosixArgv(command: SandboxCommand): string[] {
  return typeof command === "string" ? ["sh", "-c", command] : [...command];
}

class MicrosandboxHandle implements DriverHandle<MicroSandbox> {
  readonly native: MicroSandbox;
  private readonly spec: ContainerSpec;
  private readonly ports: readonly LoopbackPortMapping[];
  readonly storage: Storage;

  constructor(
    native: MicroSandbox,
    spec: ContainerSpec,
    ports: readonly LoopbackPortMapping[]
  ) {
    this.native = native;
    this.spec = spec;
    this.ports = ports;
    this.storage = guestStorage(native.fs(), (argv) =>
      this.exec(argv, {
        cwd: spec.workdir,
        env: { PATH: TRUSTED_GUEST_PATH },
      })
    );
  }

  get id(): string {
    return this.spec.name;
  }

  endpoint(guestPort: number): Promise<SandboxEndpoint | undefined> {
    const mapping = this.ports.find((port) => port.guestPort === guestPort);
    if (mapping === undefined) {
      return Promise.resolve(undefined);
    }
    const protocol =
      this.spec.expose.find((entry) => entry.port === guestPort)?.protocol ??
      "http";
    return Promise.resolve(
      Object.freeze({
        access: "loopback",
        host: mapping.host,
        port: mapping.hostPort,
        protocol,
        url: `${protocol}://${mapping.host}:${String(mapping.hostPort)}`,
      })
    );
  }

  async probePort(guestPort: number): Promise<boolean> {
    const mapping = this.ports.find((port) => port.guestPort === guestPort);
    if (mapping === undefined) {
      return false;
    }
    return probeTcp(mapping.host, mapping.hostPort);
  }

  async exec(
    command: SandboxCommand,
    options: DriverExecOptions
  ): Promise<SandboxExecResult> {
    if (options.signal?.aborted === true) {
      throw new SandboxError("cancelled", "exec aborted");
    }
    const [cmd, ...args] = toPosixArgv(command);
    if (cmd === undefined) {
      throw new SandboxError("invalid_contract", "exec requires a command");
    }

    const handle = await this.native.execStreamWith(cmd, (b) =>
      configureExec(b, args, options)
    );
    try {
      return options.signal
        ? await collectWithSignal(handle, options.signal)
        : await collectBoundedProcess(handle, MAX_EXEC_OUTPUT_BYTES);
    } finally {
      await handle[Symbol.asyncDispose]();
    }
  }

  async execStream(
    command: SandboxCommand | undefined,
    options: DriverExecOptions
  ): Promise<SandboxShell> {
    const argv = command === undefined ? ["/bin/sh"] : toPosixArgv(command);
    const [cmd, ...args] = argv;
    if (cmd === undefined) {
      throw new SandboxError(
        "invalid_contract",
        "execStream requires a command"
      );
    }

    const handle = await this.native.execStreamWith(cmd, (b) =>
      configureExec(b, args, options).tty(true).stdinPipe()
    );
    const stdin = await handle.takeStdin();

    const listeners = new Set<(chunk: string) => void>();
    const decoder = new TextDecoder();
    let closed = false;

    (async () => {
      for await (const event of handle) {
        if (
          event === undefined ||
          (event.kind !== "stdout" && event.kind !== "stderr")
        ) {
          continue;
        }
        const text = decoder.decode(event.data, { stream: true });
        for (const listener of listeners) {
          listener(text);
        }
      }
    })().catch(() => undefined);

    return {
      async close() {
        if (closed) {
          return;
        }
        closed = true;
        listeners.clear();
        await stdin?.close().catch(() => undefined);
        await handle[Symbol.asyncDispose]();
      },
      onData(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      write(data) {
        if (!closed) {
          stdin?.write(data).catch(() => undefined);
        }
      },
    };
  }

  async startProcess(
    command: SandboxCommand,
    options: DriverExecOptions
  ): Promise<DriverProcess> {
    const [cmd, ...args] = toPosixArgv(command);
    if (cmd === undefined) {
      throw new SandboxError(
        "invalid_contract",
        "startProcess requires a command"
      );
    }
    const handle = await this.native.execStreamWith(cmd, (builder) =>
      configureExec(builder, args, options).tty(false).stdinNull()
    );
    const settled = collectBoundedProcess(
      handle,
      MAX_SERVICE_OUTPUT_BYTES
    ).finally(() => handle[Symbol.asyncDispose]());
    return Object.freeze({
      id: `container-process-${globalThis.crypto.randomUUID()}`,
      kill: () => handle.kill(),
      terminate: () => handle.signal(SIGTERM),
      wait: () => settled,
    });
  }

  async spawn(command: SandboxCommand, options: DriverExecOptions) {
    options.signal?.throwIfAborted();
    const [cmd, ...args] = toPosixArgv(command);
    if (cmd === undefined) {
      throw new SandboxError("invalid_contract", "spawn requires a command");
    }
    const cancellation = Promise.withResolvers<never>();
    const abort = () =>
      cancellation.reject(
        options.signal?.reason ??
          new SandboxError("cancelled", "Process launch aborted")
      );
    options.signal?.addEventListener("abort", abort, { once: true });
    try {
      const launch = (async () => {
        const handle = await this.native.execStreamWith(cmd, (builder) =>
          configureExec(builder, args, options).tty(false).stdinPipe()
        );
        return pipedProcess(handle, options.signal);
      })();
      launch.catch(() => undefined);
      cancellation.promise.catch(() => undefined);
      return await Promise.race([launch, cancellation.promise]);
    } finally {
      options.signal?.removeEventListener("abort", abort);
    }
  }

  async readFile(path: string): Promise<Uint8Array> {
    return this.native.fs().read(path);
  }

  async writeFile(path: string, content: Uint8Array): Promise<void> {
    const parent = posix.dirname(path);
    if (parent !== path) {
      await this.ensureDirectory(parent).catch(() => undefined);
    }
    await this.native.fs().write(path, content);
  }

  async ensureDirectory(path: string): Promise<void> {
    await this.native.fs().mkdir(path);
  }

  async list(path: string): Promise<readonly SandboxDirectoryEntry[]> {
    try {
      if ((await this.storage.lstat(path)).type !== "directory") {
        return [];
      }
      return (await this.storage.readDirectory(path)).map(({ name, type }) => ({
        path: posix.join(path, name),
        type,
      }));
    } catch {
      return [];
    }
  }

  async stat(path: string): Promise<SandboxDirectoryEntry["type"] | undefined> {
    try {
      return (await this.storage.lstat(path)).type;
    } catch {
      return undefined;
    }
  }

  async unmount(id: string, target: string): Promise<void> {
    const result = await this.exec(["umount", target], {
      cwd: this.spec.workdir,
      env: { PATH: TRUSTED_GUEST_PATH },
    });
    if (result.exitCode !== 0) {
      throw new SandboxError(
        "provider_failed",
        `sandbox mount "${id}" could not be unmounted`,
        { details: { exitCode: result.exitCode } }
      );
    }
  }

  async stop(): Promise<void> {
    await this.native.stop();
  }

  async remove(): Promise<void> {
    try {
      await this.native.stopWithTimeout(REMOVE_STOP_TIMEOUT_MS);
    } catch {
      await this.native
        .destroy({
          force: true,
          timeoutMs: REMOVE_STOP_TIMEOUT_MS,
        })
        .catch(ignoreMissingSandbox);
      return;
    }
    await removeIfPresent(this.spec.name);
  }
}

async function collectBoundedProcess(
  handle: ExecHandle,
  limit: number
): Promise<SandboxExecResult> {
  const stdout = new BoundedBytes(limit);
  const stderr = new BoundedBytes(limit);
  let exitCode: number | undefined;
  for await (const event of handle) {
    if (event === undefined) {
      continue;
    }
    if (event.kind === "stdout") {
      stdout.append(event.data);
    }
    if (event.kind === "stderr") {
      stderr.append(event.data);
    }
    if (event.kind === "exited") {
      exitCode = event.code;
    }
  }
  exitCode ??= (await handle.wait()).code;
  return {
    exitCode,
    stderr: stderr.text(),
    stdout: stdout.text(),
  };
}

function configureExec(
  builder: ExecBuilder,
  args: string[],
  options: DriverExecOptions
): ExecBuilder {
  builder.args(args).cwd(options.cwd);
  if (Object.keys(options.env).length > 0) {
    builder.envs({ ...options.env });
  }
  if (options.user !== undefined) {
    builder.user(options.user);
  }
  return builder;
}

async function collectWithSignal(
  handle: ExecHandle,
  signal: AbortSignal
): Promise<SandboxExecResult> {
  const aborted = Promise.withResolvers<never>();
  aborted.promise.catch(() => undefined);
  const onAbort = (): void => {
    aborted.reject(new SandboxError("cancelled", "exec aborted"));
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    if (signal.aborted) {
      throw new SandboxError("cancelled", "exec aborted");
    }
    const running = collectBoundedProcess(handle, MAX_EXEC_OUTPUT_BYTES);
    running.catch(() => undefined);
    return await Promise.race([running, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
