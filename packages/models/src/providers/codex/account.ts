import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { environmentOverlay } from "../environment-overlay";
import type { CliProcess, CliSpawn } from "../harness/cli-process";
import { awaitWithDeadline, nodeCliSpawn } from "../harness/node-cli-process";
import { record } from "../harness/payload";
import { AppServerConnection } from "./app-server";

export interface OpenedCodexAppServer {
  close(): Promise<void>;
  readonly connection: AppServerConnection;
}

export async function openCodexAppServer({
  apiKey,
  binPath,
  env,
  signal,
  spawn: spawnCli,
  subscription,
}: {
  readonly apiKey?: string;
  readonly binPath: string;
  readonly env: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly spawn?: CliSpawn;
  readonly subscription?: boolean;
}): Promise<OpenedCodexAppServer> {
  const home = apiKey
    ? mkdtempSync(join(tmpdir(), "codex-account-"))
    : undefined;
  const cleanupHome = () => {
    if (home) {
      rmSync(home, { force: true, recursive: true });
    }
  };
  const abortController = new AbortController();
  const forwardAbort = () => abortController.abort(signal?.reason);
  if (signal?.aborted) {
    forwardAbort();
  }
  signal?.addEventListener("abort", forwardAbort, { once: true });

  const usingDefaultSpawn = spawnCli === undefined;
  let connection: AppServerConnection | undefined;
  let killChild: (() => Promise<void>) | undefined;
  const close = async () => {
    signal?.removeEventListener("abort", forwardAbort);
    abortController.abort();
    connection?.close();
    try {
      const pending: Promise<unknown>[] = [];
      if (connection !== undefined) {
        pending.push(connection.settled.catch(() => undefined));
      }
      if (killChild !== undefined) {
        if (usingDefaultSpawn) {
          pending.push(killChild());
        } else if (connection === undefined) {
          pending.push(awaitWithDeadline(killChild(), 2000));
        }
      }
      await Promise.all(pending);
    } finally {
      cleanupHome();
    }
  };

  try {
    abortController.signal.throwIfAborted();
    const childEnv: Record<string, string> = {
      ...environmentOverlay(env, ""),
      ...env,
    };
    if (home) {
      writeFileSync(
        join(home, "config.toml"),
        'cli_auth_credentials_store = "ephemeral"\n',
        { mode: 0o600 }
      );
      Object.assign(childEnv, {
        CODEX_API_KEY: "",
        CODEX_HOME: home,
        OPENAI_API_KEY: "",
      });
    }
    const spawnFn = spawnCli ?? nodeCliSpawn({ label: "Codex app-server" });
    const rawChild = await spawnFn([binPath, "app-server"], {
      cwd: process.cwd(),
      env: childEnv,
      signal: abortController.signal,
    });
    let killPromise: Promise<void> | undefined;
    const killOnce = (): Promise<void> => {
      killPromise ??= Promise.resolve()
        .then(() => rawChild.kill())
        .catch(() => undefined);
      return killPromise;
    };
    killChild = killOnce;
    const cliProcess: CliProcess = { ...rawChild, kill: killOnce };
    connection = new AppServerConnection(
      cliProcess,
      abortController.signal,
      async () => undefined
    );
    await connection.request("initialize", {
      capabilities: { experimentalApi: true },
      clientInfo: { name: "foundry", title: "Foundry", version: "0.1.0" },
    });
    connection.notify("initialized");
    await authorizeConnection(connection, apiKey, subscription);
    return { close, connection };
  } catch (error) {
    await close();
    throw error;
  }
}

async function authorizeConnection(
  connection: AppServerConnection,
  apiKey?: string,
  subscription?: boolean
): Promise<void> {
  if (!(apiKey || subscription)) {
    return;
  }
  if (apiKey) {
    const login = record(
      await connection.request("account/login/start", {
        apiKey,
        type: "apiKey",
      })
    );
    if (login.type !== "apiKey") {
      throw new Error("Codex did not accept the selected API account.");
    }
    return;
  }
  const response = record(
    await connection.request("account/read", {
      refreshToken: false,
    })
  );
  if (record(response.account).type !== "chatgpt") {
    throw new Error(
      "The selected Codex home requires a signed-in ChatGPT subscription."
    );
  }
}
