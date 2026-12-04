import { createORPCClient } from "@orpc/client";
import { RPCLink as FetchRPCLink } from "@orpc/client/fetch";
import { RPCLink as MessagePortRPCLink } from "@orpc/client/message-port";
import type { RouterClient } from "@orpc/server";
import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import type { AppRouter } from "~/main/api";
import { RPC_CHANNELS } from "~/shared/rpc";

export type WorksClient = RouterClient<AppRouter>;

export type WorksApi = ReturnType<typeof createTanstackQueryUtils<WorksClient>>;

interface RemoteWorksConfig {
  readonly token: string;
  readonly url: string;
}

function remoteConfig(): RemoteWorksConfig | undefined {
  const candidate = (
    globalThis as typeof globalThis & {
      readonly worksRemote?: RemoteWorksConfig;
    }
  ).worksRemote;
  if (
    typeof candidate?.url !== "string" ||
    typeof candidate.token !== "string" ||
    candidate.token.length === 0
  ) {
    return undefined;
  }
  const parsed = URL.parse(candidate.url);
  if (
    parsed === null ||
    (parsed.protocol !== "http:" && parsed.protocol !== "https:")
  ) {
    return undefined;
  }
  return { token: candidate.token, url: parsed.href };
}

function connectWorksClient(): WorksClient {
  const remote = remoteConfig();
  if (remote !== undefined) {
    return createORPCClient(
      new FetchRPCLink({
        headers: () => ({ authorization: `Bearer ${remote.token}` }),
        url: remote.url,
      })
    );
  }
  const { port1: clientPort, port2: serverPort } = new MessageChannel();
  window.postMessage(RPC_CHANNELS.clientStart, "*", [serverPort]);
  const link = new MessagePortRPCLink({ port: clientPort });
  clientPort.start();
  return createORPCClient(link);
}

let api: WorksApi | undefined;

export function worksApi(): WorksApi {
  api ??= createTanstackQueryUtils(connectWorksClient());
  return api;
}
