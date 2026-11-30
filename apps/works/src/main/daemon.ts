import { RemoteDesktopHost } from "./api/desktop-relay";
import {
  type DetachedListenTarget,
  type DetachedWorksServer,
  startDetachedWorksServer,
} from "./api/detached-server";
import { MemoryStore } from "./vault/store";
import { Vault } from "./vault/vault";
import { composeWorks, type Works, type WorksOptions } from "./works";

interface WorksDaemonOptions extends Omit<WorksOptions, "theme"> {
  readonly allowedOrigins?: readonly string[];
  readonly listen: DetachedListenTarget;
  readonly token?: string;
  readonly vault?: Vault;
}

interface WorksDaemon {
  readonly address: string;
  close(): Promise<void>;
  readonly desktopRelay: RemoteDesktopHost;
  readonly rpcUrl: string;
  readonly token: string;
  readonly works: Works;
}

export async function startWorksDaemon(
  options: WorksDaemonOptions
): Promise<WorksDaemon> {
  const {
    allowedOrigins,
    listen,
    token,
    vault: providedVault,
    ...worksOptions
  } = options;
  const desktopRelay = new RemoteDesktopHost();
  const works = await composeWorks({
    ...worksOptions,
    theme: desktopRelay.theme,
  });

  let server: DetachedWorksServer | undefined;
  try {
    const vault =
      providedVault ??
      (await Vault.open(
        { secure: new MemoryStore(), settings: new MemoryStore() },
        { authorization: works.authorization }
      ));
    server = await startDetachedWorksServer({
      ...(allowedOrigins === undefined ? {} : { allowedOrigins }),
      context: { ...works.rpc, vault },
      desktopRelay,
      listen,
      onError: (error) => {
        worksOptions.print?.(`[works daemon rpc] ${String(error)}`);
      },
      ...(token === undefined ? {} : { token }),
    });
  } catch (error) {
    desktopRelay.detach("Daemon startup failed");
    await works.close();
    throw error;
  }

  return {
    address: server.address,
    async close(): Promise<void> {
      desktopRelay.detach("Works daemon shutting down");
      await server.close();
      await works.close();
    },
    desktopRelay,
    rpcUrl: server.rpcUrl,
    token: server.token,
    works,
  };
}
