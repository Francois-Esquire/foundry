import { layout } from "~/layout";
import type { WorkspaceConnection } from "~/model/connection";
import type { MarblesClient } from "~/process/client";
import { connect } from "~/process/client";
import type { WorkspaceHost } from "~/workspace/host";
import type { HostOptions } from "~/workspace/open";
import { resolveSource } from "~/workspace/source";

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
