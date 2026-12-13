import { fileURLToPath } from "node:url";
import { type Layout, layout } from "~/layout";
import { socketTransport } from "~/process/channel";
import { CommandRouter } from "~/process/generation/command-router";
import { GenerationRuntime } from "~/process/generation/runtime";
import { SourceWatcher } from "~/process/generation/source-watcher";
import { WorkspaceCoordinator } from "~/process/generation/workspace-coordinator";
import { envFilesLoaded } from "~/process/runtime";
import { dialSocket, errorMessage } from "~/process/transport";
import { version } from "../../package.json";

function parseArgs(argv: readonly string[]): {
  readonly layout: Layout;
  readonly socket: string;
  readonly token: string;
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
  return {
    layout: layout(),
    socket: required("socket"),
    token: required("token"),
  };
}

async function main(): Promise<void> {
  const {
    layout: machine,
    socket: socketPath,
    token,
  } = parseArgs(process.argv.slice(2));
  const runtime = new GenerationRuntime();
  const watcher = new SourceWatcher({
    ignoredRoots: [machine.home, machine.state, machine.artifacts],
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
