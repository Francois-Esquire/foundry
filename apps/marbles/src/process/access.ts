import { setTimeout as delay } from "node:timers/promises";
import { layout } from "~/layout";
import type { WorkspaceConnection, WorkspaceSummary } from "~/model/connection";
import {
  connect,
  type MarblesClient,
  ProcessMismatchError,
} from "~/process/client";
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

export interface AttachToProcessOptions {
  readonly triggers?: boolean;
}

export async function attachToProcess(
  args: HostOptions & {
    readonly directory: string;
    readonly sourceExplicit?: boolean;
  },
  run: (hosted: Hosted) => Promise<void>,
  options: AttachToProcessOptions = {}
): Promise<void> {
  const client = await connect({ layout: layout() });
  try {
    const summary = await client.attach(
      resolveSource(args.config, args.directory),
      {
        ...(args.sourceExplicit ? { exactSource: true } : {}),
        ...(options.triggers === undefined
          ? {}
          : { triggers: options.triggers }),
        root: args.directory,
      }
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

const RECONNECT_MIN_MS = 250;
const RECONNECT_MAX_MS = 2000;

export async function reconnectProcess(
  source: string,
  root: string,
  signal: AbortSignal,
  options: { readonly exactSource?: boolean } = {}
): Promise<
  | { readonly attached: WorkspaceSummary; readonly client: MarblesClient }
  | undefined
> {
  for (let backoff = RECONNECT_MIN_MS; !signal.aborted; ) {
    let next: MarblesClient | undefined;
    try {
      await delay(backoff, undefined, { signal });
      next = await connect({
        layout: layout(),
        start: false,
        timeoutMs: RECONNECT_MAX_MS,
      });
      if (signal.aborted) {
        next.close();
        return;
      }
      const abort = () => next?.close();
      signal.addEventListener("abort", abort, { once: true });
      const attached = await next
        .attach(source, {
          ...(options.exactSource ? { exactSource: true } : {}),
          root,
        })
        .finally(() => {
          signal.removeEventListener("abort", abort);
        });
      if (signal.aborted) {
        next.close();
        return;
      }
      return { attached, client: next };
    } catch (error) {
      next?.close();
      if (signal.aborted) {
        return;
      }
      if (error instanceof ProcessMismatchError) {
        throw error;
      }
      backoff = Math.min(backoff * 2, RECONNECT_MAX_MS);
    }
  }
}
