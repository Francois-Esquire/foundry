import { layout } from "~/layout";
import type { WorkspaceConnection } from "~/model/connection";
import { NotHostedError, NotReadyError } from "~/model/errors";
import type { MarblesClient } from "~/process/client";
import { connect, NoProcessError } from "~/process/client";
import type { WorkspaceHost } from "~/workspace/host";
import type { HostOptions } from "~/workspace/open";
import { resolveSource } from "~/workspace/source";

const ATTACH_HINT = "`marbles start` in its root hosts it";

export async function joinProcess(): Promise<MarblesClient | undefined> {
  try {
    return await connect({ layout: layout(), start: false });
  } catch (error) {
    if (error instanceof NoProcessError) {
      return undefined;
    }
    throw error;
  }
}

export async function withRunningWorkspace<T>(
  args: HostOptions,
  id: string,
  work: (workspace: WorkspaceConnection) => Promise<T>
): Promise<T> {
  const client = await joinProcess();
  if (client === undefined) {
    throw new NotHostedError(
      `no Marbles process runs for ${args.state}, so nothing hosts workspace ${id}; ${ATTACH_HINT}`
    );
  }
  try {
    const summary = (await client.workspaces()).find(
      (entry) => entry.id === id
    );
    if (summary === undefined) {
      throw new NotHostedError(
        `Marbles process pid ${String(client.hello.pid)} does not host workspace ${id}; ${ATTACH_HINT}`
      );
    }
    if (summary.state === "starting" || summary.state === "reloading") {
      throw new NotReadyError(
        `workspace ${id} is ${summary.state} in the Marbles process; retry once it is ready`
      );
    }
    if (summary.state !== "ready") {
      const Refusal =
        summary.state === "stopped" ? NotHostedError : NotReadyError;
      throw new Refusal(
        `workspace ${id} is ${summary.state} in the Marbles process${summary.error ? `: ${summary.error}` : ""}; ${ATTACH_HINT}`
      );
    }
    return await work(client.workspace(summary));
  } finally {
    client.close();
  }
}

export type Hosted =
  | { readonly kind: "local"; readonly host: WorkspaceHost }
  | {
      readonly kind: "remote";
      readonly client: MarblesClient;
      readonly id: string;
      readonly workspace: WorkspaceConnection;
    };

export async function attachToProcess(
  args: HostOptions & { readonly directory: string },
  run: (hosted: Hosted) => Promise<void>
): Promise<void> {
  const client = await connect({ layout: layout() });
  try {
    const summary = await client.attach(
      resolveSource(args.config, args.directory),
      { root: args.directory }
    );
    await run({
      client,
      id: summary.id,
      kind: "remote",
      workspace: client.workspace(summary),
    });
  } finally {
    client.close();
  }
}
