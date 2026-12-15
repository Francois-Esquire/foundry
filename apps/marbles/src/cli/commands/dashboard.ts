import { defineCommand, noPositionals } from "~/cli/command";
import type { CliContext } from "~/cli/context";
import { type Hosted, reconnectProcess } from "~/process/access";
import {
  describeDisconnect,
  type MarblesClient,
  ProcessMismatchError,
} from "~/process/client";
import { resolveSource } from "~/workspace/source";

function interrupted() {
  const controller = new AbortController();
  const stop = () => controller.abort();
  const aborted = new Promise<"interrupted">((resolve) =>
    controller.signal.addEventListener("abort", () => resolve("interrupted"), {
      once: true,
    })
  );
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  return {
    aborted,
    release() {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    },
    signal: controller.signal,
  };
}

async function followUntilClosed(
  client: MarblesClient,
  id: string,
  aborted: Promise<"interrupted">,
  print: (line: string) => void
) {
  const unsubscribe = client.subscribe(id, {
    line: print,
    workspace(summary) {
      print(
        `[workspace] ${summary.state}${summary.error ? `: ${summary.error}` : ""}`
      );
    },
  });
  try {
    return await Promise.race([aborted, client.closed]);
  } finally {
    unsubscribe();
  }
}

async function runUntilStopped(ctx: CliContext, hosted: Hosted): Promise<void> {
  if (hosted.kind !== "remote") {
    return;
  }
  const { aborted, release, signal } = interrupted();
  let { client, id } = hosted;
  let ownsClient = false;
  const { root } = hosted.workspace;
  const source = resolveSource(ctx.flags.config, ctx.flags.directory);
  try {
    ctx.io.print(
      `[process] pid ${String(client.hello.pid)} hosts ${root} (${id}); Ctrl+C detaches and leaves it running`
    );
    for (;;) {
      const ended = await followUntilClosed(client, id, aborted, ctx.io.print);
      if (ended === "interrupted" || signal.aborted) {
        return;
      }
      ctx.io.print(
        `[process] ${describeDisconnect(ended)} — waiting to reconnect...`
      );
      if (ownsClient) {
        client.close();
        ownsClient = false;
      }
      let reconnected: Awaited<ReturnType<typeof reconnectProcess>>;
      try {
        reconnected = await reconnectProcess(
          source,
          root,
          signal,
          ctx.flags.sourceExplicit ? { exactSource: true } : {}
        );
      } catch (error) {
        if (error instanceof ProcessMismatchError) {
          ctx.io.print(`[process] ${error.message}`);
          process.exitCode = 1;
          return;
        }
        throw error;
      }
      if (reconnected === undefined) {
        return;
      }
      ({ client } = reconnected);
      ({ id } = reconnected.attached);
      ownsClient = true;
      ctx.io.print(`[process] reconnected to pid ${String(client.hello.pid)}`);
    }
  } finally {
    if (ownsClient) {
      client.close();
    }
    release();
  }
}

export const dashboardCommand = defineCommand({
  group: "core",
  hidden: true,
  async interactive(ctx) {
    if (!("Bun" in globalThis)) {
      throw new Error(
        "the interactive dashboard currently requires Bun; headless commands work natively on Node.js"
      );
    }
    const { runInteractive } = await import("~/tui/interactive");
    await runInteractive(ctx.flags);
  },
  json: false,
  name: "dashboard",
  needs: "daemon",
  parse: noPositionals("dashboard"),
  run(ctx) {
    return runUntilStopped(ctx, ctx.hosted);
  },
  summary: "open the dashboard; piped, host this workspace and follow it",
  usage: "marbles",
});
