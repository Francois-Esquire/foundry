import { resolve } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { GlobalFlags } from "~/cli/context";
import { onRelayGone, protocolOutput, SHUTDOWN_GRACE_MS } from "~/mcp/relay";
import { createRootsTracker } from "~/mcp/roots";
import { createMcpServer } from "~/mcp/server";
import { type Layout, layout } from "~/paths";
import { connect } from "~/process/client";

const print = (line: string): void => {
  process.stderr.write(`${line}\n`);
};

function layoutFor(flags: GlobalFlags): Layout {
  const marblesDir = resolve(flags.marblesDir);
  const artifacts = resolve(flags.artifacts);
  return layout({
    artifacts,
    marblesDir,
    ...(flags.workspacesDir === undefined
      ? {}
      : { workspacesDir: flags.workspacesDir }),
  });
}

async function serve(flags: GlobalFlags): Promise<void> {
  const output = protocolOutput();
  const machine = layoutFor(flags);
  const cwd = resolve(flags.directory);
  const roots = createRootsTracker();
  const server = createMcpServer({
    connect: () => connect({ layout: machine, replace: "idle", start: false }),
    cwd,
    roots,
    ...(flags.sourceExplicit ? { source: resolve(cwd, flags.config) } : {}),
  });
  let closing = false;
  const shutdown = (): void => {
    if (closing) {
      return;
    }
    closing = true;
    setTimeout(() => {
      print(
        `marbles mcp: shutdown did not finish within ${SHUTDOWN_GRACE_MS}ms; exiting`
      );
      process.exit(1);
    }, SHUTDOWN_GRACE_MS).unref();
    server
      .close()
      .catch((error: unknown) => {
        print(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      })
      .finally(() => {
        output.end(() => process.exit());
      });
  };
  output.on("error", (error: Error) => {
    print(`marbles mcp: the protocol output failed: ${error.message}`);
    shutdown();
  });
  process.on("SIGHUP", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.once("end", shutdown);
  try {
    await server.connect(new StdioServerTransport(process.stdin, output));
  } catch (error) {
    await server.close();
    throw error;
  }
  onRelayGone(shutdown);
}

function report(error: unknown): void {
  print(
    `marbles mcp: ${error instanceof Error ? error.message : String(error)}`
  );
  const cause = error instanceof Error ? error.cause : undefined;
  if (cause !== undefined) {
    print(
      cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)
    );
  }
  process.exitCode = 1;
}

export async function serveStdio(flags: GlobalFlags): Promise<void> {
  await serve(flags).catch(report);
}
