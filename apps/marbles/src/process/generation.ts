import { fileURLToPath } from "node:url";
import { type Layout, layout } from "~/paths";
import { socketTransport } from "~/process/channel";
import { CommandRouter } from "~/process/generation/command-router";
import { GenerationRuntime } from "~/process/generation/runtime";
import { SourceWatcher } from "~/process/generation/source-watcher";
import { WorkspaceCoordinator } from "~/process/generation/workspace-coordinator";
import { envFilesLoaded } from "~/process/runtime";
import { dialSocket, errorMessage } from "~/process/transport";
import { version } from "../../package.json";

const MAX_TOKEN_BYTES = 4096;

function parseArgs(argv: readonly string[]): {
  readonly layout: Layout;
  readonly socket: string;
  readonly token?: string;
} {
  const values = new Map<string, string>();
  const words = argv.values();
  for (const word of words) {
    if (word.startsWith("--")) {
      const { value } = words.next();
      if (value !== undefined) {
        values.set(word.slice(2), value);
      }
    }
  }
  const required = (name: string): string => {
    const value = values.get(name);
    if (value === undefined) {
      throw new Error(`a generation needs --${name}`);
    }
    return value;
  };
  const legacyToken = values.get("token");
  return {
    layout: layout(),
    socket: required("socket"),
    ...(legacyToken === undefined ? {} : { token: legacyToken }),
  };
}

function readTokenFromStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const cleanup = (): void => {
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("error", onError);
      process.stdin.pause();
    };
    const finish = (raw: string): void => {
      cleanup();
      const token = raw.trim();
      if (token === "") {
        reject(new Error("a generation needs a registration token on stdin"));
        return;
      }
      resolve(token);
    };
    const onData = (chunk: Buffer | string): void => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const newline = buffer.indexOf(0x0a);
      const slice = newline === -1 ? buffer : buffer.subarray(0, newline);
      total += slice.length;
      if (total > MAX_TOKEN_BYTES) {
        cleanup();
        reject(new Error("generation token on stdin is too large"));
        return;
      }
      chunks.push(slice);
      if (newline !== -1) {
        finish(Buffer.concat(chunks).toString("utf8"));
      }
    };
    const onEnd = (): void => {
      finish(Buffer.concat(chunks).toString("utf8"));
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    process.stdin.on("data", onData);
    process.stdin.once("end", onEnd);
    process.stdin.once("error", onError);
    process.stdin.resume();
  });
}

async function main(): Promise<void> {
  const {
    layout: machine,
    socket: socketPath,
    token: legacyToken,
  } = parseArgs(process.argv.slice(2));
  const token = legacyToken ?? (await readTokenFromStdin());
  const runtime = new GenerationRuntime();
  const watcher = new SourceWatcher({
    ignoredRoots: [
      machine.baseDir,
      machine.marblesDir,
      machine.workspacesDir,
      machine.artifacts,
    ],
    runtime,
    selfScript: fileURLToPath(import.meta.url),
    version,
  });
  const coordinator = new WorkspaceCoordinator({ machine, runtime, watcher });
  watcher.bind(coordinator);
  const router = new CommandRouter({ coordinator, runtime });
  runtime.bind({ coordinator, router, watcher });

  const socket = await dialSocket(socketPath);
  await runtime.connect(socketTransport(socket), token);
  process.once("SIGTERM", () => {
    runtime.stop().catch(() => undefined);
  });
  process.once("SIGINT", () => {
    runtime.stop().catch(() => undefined);
  });
  try {
    await runtime.finished;
  } finally {
    await new Promise((resolve) => setImmediate(resolve));
    socket.end();
  }
}

try {
  const refusal = envFilesLoaded();
  if (refusal !== undefined) {
    throw new Error(refusal);
  }
  await main();
} catch (error) {
  process.stderr.write(`${errorMessage(error)}\n`);
  process.exit(1);
}
process.exit(0);
