import { resolve } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { GlobalFlags } from "~/cli/context";
import { readResourceView } from "~/database/open";
import { ToolRefusal } from "~/mcp/errors";
import { onRelayGone, protocolOutput, SHUTDOWN_GRACE_MS } from "~/mcp/relay";
import type { McpServerOptions } from "~/mcp/resources";
import { createMcpServer } from "~/mcp/server";
import type { WorkspaceSummary } from "~/model/connection";
import { NotHostedError } from "~/model/errors";
import { joinProcess, withRunningWorkspace } from "~/process/access";
import { insideState } from "~/state/workspace";
import type { OpenedWorkspace } from "~/workspace/open";
import {
  findWorkspace,
  recordedWorkspace,
  runStoredTask,
} from "~/workspace/open";

const print = (line: string): void => {
  process.stderr.write(`${line}\n`);
};

async function defaultWorkspace(
  flags: GlobalFlags
): Promise<OpenedWorkspace | undefined> {
  const opened = findWorkspace(flags);
  if (flags.sourceExplicit || opened.config !== null) {
    return opened;
  }
  try {
    return await recordedWorkspace(flags, opened.workspace.id);
  } catch {
    return undefined;
  }
}

async function serveGlobal(
  flags: GlobalFlags,
  onRelease: (release: () => Promise<void>) => void
): Promise<McpServerOptions> {
  const opened = await defaultWorkspace(flags);
  const own = opened?.workspace;
  const inFlight = new Set<Promise<unknown>>();
  const track = <T>(promise: Promise<T>): Promise<T> => {
    const settled = promise.then(
      () => undefined,
      () => undefined
    );
    inFlight.add(settled);
    settled.finally(() => {
      inFlight.delete(settled);
    });
    return promise;
  };
  let turn: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const next = turn.then(work, work);
    turn = next.catch(() => undefined);
    return next;
  };
  const recorded = async (id: string): Promise<OpenedWorkspace> => {
    if (opened !== undefined && id === opened.workspace.id) {
      return opened;
    }
    const found = await recordedWorkspace(flags, id);
    if (found === undefined) {
      throw new ToolRefusal(
        "not_found",
        `no workspace "${id}" is recorded under ${resolve(flags.state)}; list (resource: workspaces) names them`
      );
    }
    return found;
  };
  const ownSummary: WorkspaceSummary | undefined =
    opened === undefined
      ? undefined
      : {
          config: opened.config,
          id: opened.workspace.id,
          root: opened.workspace.root,
          state: "stopped",
        };
  const options: McpServerOptions = {
    ...(own === undefined ? {} : { id: own.id }),
    hosted(id, work) {
      return track(
        (async () => {
          try {
            return await withRunningWorkspace(flags, id, work);
          } catch (error) {
            if (
              error instanceof NotHostedError &&
              opened !== undefined &&
              id === opened.workspace.id &&
              opened.config === null
            ) {
              throw new NotHostedError(
                `no Marbles source at "${opened.configPath}"; ${error.message}`,
                { cause: error }
              );
            }
            throw error;
          }
        })()
      );
    },
    tasks: (command, workspaceId = own?.id) =>
      inTurn(async () => {
        if (workspaceId === undefined) {
          throw new ToolRefusal(
            "invalid_argument",
            "workspace is required when no default workspace is active; list (resource: workspaces) names them"
          );
        }
        const target = await recorded(workspaceId);
        return runStoredTask(flags.state, target.workspace, command);
      }),
    async workspaces() {
      const client = await joinProcess();
      let listed: readonly WorkspaceSummary[];
      if (client === undefined) {
        const workspaces = await readResourceView(flags.state, (view) =>
          view.all("workspace")
        );
        listed = (workspaces ?? [])
          .filter(({ ref }) => insideState(flags.state, ref.id))
          .map(({ value: { config, id, root } }) => ({
            config,
            id,
            root,
            state: "stopped" as const,
          }));
      } else {
        try {
          listed = await client.workspaces();
        } finally {
          client.close();
        }
      }
      if (ownSummary === undefined) {
        return listed;
      }
      return listed.some((entry) => entry.id === ownSummary.id)
        ? listed
        : [ownSummary, ...listed];
    },
  };
  onRelease(() =>
    Promise.allSettled([turn, ...inFlight]).then(() => undefined)
  );
  return options;
}

async function serve(flags: GlobalFlags): Promise<void> {
  const output = protocolOutput();
  let release = (): Promise<void> => Promise.resolve();
  const server = createMcpServer(
    await serveGlobal(flags, (drain) => {
      release = drain;
    })
  );
  const close = async (): Promise<void> => {
    try {
      await server.close();
    } finally {
      await release();
    }
  };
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
    close()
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
    await close();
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
