import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliProcess, CliSpawn } from "../harness/cli-process";
import {
  awaitWithDeadline,
  createTimeoutAbort,
  nodeCliSpawn,
  withKillOnce,
} from "../harness/node-cli-process";
import { permissionOutcomeCancelled } from "./permissions";
import {
  type AcpOpenedSession,
  AcpSession,
  type AcpSessionConnectOptions,
} from "./session";
import type { AcpConfigOptionValue, AcpDriverOptions } from "./types";

const PROCESS_EXIT_WAIT_MS = 2000;

export interface EphemeralAcpOptions<T>
  extends Pick<
    AcpSessionConnectOptions,
    | "acceptedProtocolVersions"
    | "authenticateEagerly"
    | "authMethodId"
    | "clientInfo"
    | "label"
    | "protocolVersion"
  > {
  readonly argv: readonly string[];
  readonly configOptions?: readonly AcpConfigOptionValue[] | undefined;
  readonly env: Readonly<Record<string, string>>;
  readonly initializeTimeoutMs: number;
  readonly instructions?: string | undefined;
  readonly modelConfigId?: string | undefined;
  readonly modelId?: string | undefined;
  readonly onMessage?: AcpSessionConnectOptions["onMessage"] | undefined;
  readonly requireSessionId?: boolean | undefined;
  readonly run: (ctx: {
    readonly opened: AcpOpenedSession;
    readonly session: AcpSession;
    readonly signal: AbortSignal;
    readonly tempDir: string;
  }) => Promise<T>;
  readonly sessionMeta?: AcpDriverOptions["sessionMeta"] | undefined;
  readonly sessionTimeoutMs?: number | undefined;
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
    let session: AcpSession | undefined;
    try {
      controller.signal.throwIfAborted();
      const wrapped = withKillOnce(
        await spawnFn(options.argv, {
          cwd: tempDir,
          env: options.env,
          signal: controller.signal,
        })
      );
      killChild = wrapped.killOnce;
      child = wrapped.process;
      const assertActive = () => controller.signal.throwIfAborted();
      session = await AcpSession.connect(child, {
        acceptedProtocolVersions: options.acceptedProtocolVersions,
        assertActive,
        authenticateEagerly: options.authenticateEagerly,
        authMethodId: options.authMethodId,
        clientInfo: options.clientInfo,
        initializeTimeoutMs: options.initializeTimeoutMs,
        label: options.label,
        onMessage: (active, method, params, id, seq) => {
          if (id !== undefined) {
            if (method === "session/request_permission") {
              active.connection.respond(id, permissionOutcomeCancelled());
            } else {
              active.connection.rejectUnsupported(id, method);
            }
            return;
          }
          options.onMessage?.(active, method, params, id, seq);
        },
        onSessionCreated: (created) => {
          session = created;
        },
        protocolVersion: options.protocolVersion,
        settleOnFailure: false,
        signal: controller.signal,
      });
      const opened = await session.openOrLoad({
        assertActive,
        cwd: tempDir,
        instructions: options.instructions,
        mcpServers: [],
        requireSessionId: options.requireSessionId,
        sessionMeta: options.sessionMeta,
        timeoutMs: options.sessionTimeoutMs,
      });
      if (options.modelId !== undefined || options.configOptions?.length) {
        await session.configure({
          assertActive,
          configOptions: options.configOptions,
          modelConfigId: options.modelConfigId,
          modelId: options.modelId,
          sessionId: opened.sessionId,
          sessionResponse: opened.response,
        });
      }
      return await options.run({
        opened,
        session,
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
      controller.abort();
      session?.close(new Error(`${options.label} completed.`));
      const pending: Promise<unknown>[] = [];
      if (usingDefaultSpawn) {
        await killChild?.();
      } else if (killChild !== undefined) {
        pending.push(killChild());
      }
      if (session !== undefined) {
        pending.push(session.settled.catch(() => undefined));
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
