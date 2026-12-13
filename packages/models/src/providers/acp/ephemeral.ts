import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliProcess, CliSpawn } from "../harness/cli-process";
import type { JsonRpcId } from "../harness/json-rpc";
import {
  awaitWithDeadline,
  createTimeoutAbort,
  nodeCliSpawn,
} from "../harness/node-cli-process";
import { record } from "../harness/payload";
import { permissionOutcomeCancelled } from "./permissions";
import { AcpConnection, parseAcpCapabilities } from "./rpc";
import type { AcpClientInfo, AcpProtocolCapabilities } from "./types";

const DEFAULT_PROTOCOL_VERSION = 1;
const PROCESS_EXIT_WAIT_MS = 2000;
const DEFAULT_CLIENT_INFO: AcpClientInfo = {
  name: "foundry",
  title: "Foundry",
  version: "0.1.0",
};

export interface EphemeralAcpOptions<T> {
  readonly acceptedProtocolVersions?: readonly number[] | undefined;
  readonly argv: readonly string[];
  readonly clientInfo?: AcpClientInfo | undefined;
  readonly closeMessage?: string | undefined;
  readonly env: Readonly<Record<string, string>>;
  readonly initializeTimeoutMs: number;
  readonly label: string;
  readonly onClose?: (() => void) | undefined;
  readonly onMessage?:
    | ((
        connection: AcpConnection,
        method: string,
        params: Record<string, unknown>,
        id?: JsonRpcId,
        seq?: number
      ) => void)
    | undefined;
  readonly protocolVersion?: number | undefined;
  readonly run: (ctx: {
    readonly capabilities: AcpProtocolCapabilities;
    readonly connection: AcpConnection;
    readonly initResult: Record<string, unknown>;
    readonly signal: AbortSignal;
    readonly tempDir: string;
  }) => Promise<T>;
  readonly signal?: AbortSignal | undefined;
  readonly spawn?: CliSpawn | undefined;
  readonly spawnLabel: string;
  readonly tempPrefix: string;
  readonly timeoutMessage?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export async function runEphemeralAcp<T>(
  options: EphemeralAcpOptions<T>
): Promise<T> {
  options.signal?.throwIfAborted();
  const usingDefaultSpawn = options.spawn === undefined;
  const spawnFn = options.spawn ?? nodeCliSpawn({ label: options.spawnLabel });
  const requestedVersion = options.protocolVersion ?? DEFAULT_PROTOCOL_VERSION;
  const tempDir = await mkdtemp(join(tmpdir(), options.tempPrefix));
  try {
    await chmod(tempDir, 0o700);
    const { cleanup, controller } = createTimeoutAbort(
      options.signal,
      options.timeoutMs,
      options.timeoutMessage ?? `${options.label} timed out.`
    );
    let child: CliProcess | undefined;
    let killChild: (() => Promise<void>) | undefined;
    let connection: AcpConnection | undefined;
    try {
      const rawChild = await spawnFn(options.argv, {
        cwd: tempDir,
        env: options.env,
        signal: controller.signal,
      });
      let killPromise: Promise<void> | undefined;
      const killOnce = (): Promise<void> => {
        killPromise ??= Promise.resolve()
          .then(() => rawChild.kill())
          .catch(() => undefined);
        return killPromise;
      };
      killChild = killOnce;
      child = { ...rawChild, kill: killOnce };
      const liveConnection = new AcpConnection(child, {
        label: options.label,
        ...(options.onClose === undefined ? {} : { onClose: options.onClose }),
        onMessage: (method, params, id, seq) => {
          if (id !== undefined) {
            if (method === "session/request_permission") {
              liveConnection.respond(id, permissionOutcomeCancelled());
            } else {
              liveConnection.rejectUnsupported(id, method);
            }
            return;
          }
          options.onMessage?.(liveConnection, method, params, id, seq);
        },
        signal: controller.signal,
      });
      connection = liveConnection;
      const initResponse = await liveConnection.request(
        "initialize",
        {
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: options.clientInfo ?? DEFAULT_CLIENT_INFO,
          protocolVersion: requestedVersion,
        },
        { timeoutMs: options.initializeTimeoutMs }
      );
      const capabilities = parseAcpCapabilities(
        initResponse,
        requestedVersion,
        options.acceptedProtocolVersions
      );
      controller.signal.throwIfAborted();
      return await options.run({
        capabilities,
        connection: liveConnection,
        initResult: record(initResponse),
        signal: controller.signal,
        tempDir,
      });
    } catch (error) {
      if (
        controller.signal.aborted &&
        controller.signal.reason instanceof Error
      ) {
        throw controller.signal.reason;
      }
      throw error;
    } finally {
      cleanup();
      connection?.close(
        new Error(options.closeMessage ?? `${options.label} completed.`)
      );
      const pending: Promise<unknown>[] = [];
      if (usingDefaultSpawn) {
        await killChild?.();
      } else if (killChild !== undefined) {
        pending.push(killChild());
      }
      if (connection !== undefined) {
        pending.push(connection.settled.catch(() => undefined));
      }
      if (child !== undefined) {
        pending.push(child.exited.catch(() => undefined));
      }
      if (pending.length > 0) {
        await awaitWithDeadline(Promise.all(pending), PROCESS_EXIT_WAIT_MS);
      }
    }
  } finally {
    await rm(tempDir, { force: true, recursive: true }).catch(() => undefined);
  }
}
