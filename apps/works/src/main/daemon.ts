import path from "node:path";
import { ORPCError } from "@orpc/server";
import type { RouterContext } from "./api/context";
import { RemoteDesktopError, RemoteDesktopHost } from "./api/desktop-relay";
import {
  type DetachedListenTarget,
  type DetachedWorksServer,
  startDetachedWorksServer,
} from "./api/detached-server";
import {
  EncryptionUnavailableError,
  type Encryptor,
  SecureStore,
} from "./vault/secure-store";
import { JsonFileStore } from "./vault/store";
import { Vault } from "./vault/vault";
import { composeWorks, type Works, type WorksOptions } from "./works";

const UNAVAILABLE_ENCRYPTOR: Encryptor = {
  available: () => false,
  decrypt: () => {
    throw new EncryptionUnavailableError();
  },
  encrypt: () => {
    throw new EncryptionUnavailableError();
  },
};

function formatError(error: unknown, seen = new Set<unknown>()): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  if (seen.has(error)) {
    return "[Circular error cause]";
  }
  seen.add(error);
  const head = error.stack ?? error.message;
  if (error.cause === undefined) {
    return head;
  }
  return `${head}\nCaused by: ${formatError(error.cause, seen)}`;
}

function translateDesktopUnavailable(error: unknown): never {
  if (
    error instanceof RemoteDesktopError &&
    error.code === "desktop-unavailable"
  ) {
    throw new ORPCError("SERVICE_UNAVAILABLE", {
      cause: error,
      message: error.message,
    });
  }
  throw error;
}

function detachedThemeService(
  desktopRelay: RemoteDesktopHost
): NonNullable<RouterContext["theme"]> {
  return {
    async adopt(mode) {
      try {
        return await desktopRelay.theme.adopt(mode);
      } catch (error) {
        translateDesktopUnavailable(error);
      }
    },
    async set(mode) {
      try {
        return await desktopRelay.theme.set(mode);
      } catch (error) {
        translateDesktopUnavailable(error);
      }
    },
    watch(signal) {
      if (!desktopRelay.available()) {
        throw new ORPCError("SERVICE_UNAVAILABLE", {
          message: "Remote desktop client is not attached for theme.watch",
        });
      }
      return (async function* () {
        try {
          yield* desktopRelay.theme.watch(signal);
        } catch (error) {
          translateDesktopUnavailable(error);
        }
      })();
    },
  };
}

interface WorksDaemonOptions extends Omit<WorksOptions, "theme"> {
  readonly allowedOrigins?: readonly string[];
  readonly encryptor?: Encryptor;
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
    encryptor,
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
        {
          secure: new SecureStore(
            new JsonFileStore(path.join(worksOptions.userData, "vault.json")),
            encryptor ?? UNAVAILABLE_ENCRYPTOR
          ),
          settings: new JsonFileStore(
            path.join(worksOptions.userData, "settings.json")
          ),
        },
        { authorization: works.authorization }
      ));
    server = await startDetachedWorksServer({
      ...(allowedOrigins === undefined ? {} : { allowedOrigins }),
      context: {
        ...works.rpc,
        theme: detachedThemeService(desktopRelay),
        vault,
      },
      desktopRelay,
      listen,
      onError: (error) => {
        worksOptions.print?.(`[works daemon rpc] ${formatError(error)}`);
      },
      ...(token === undefined ? {} : { token }),
    });
  } catch (error) {
    try {
      desktopRelay.detach("Daemon startup failed");
    } catch {
      // Preserve startup error while ensuring Works still closes cleanly.
    }
    await works.close();
    throw error;
  }

  return {
    address: server.address,
    async close(): Promise<void> {
      const errors: unknown[] = [];
      try {
        desktopRelay.detach("Works daemon shutting down");
      } catch (error) {
        errors.push(error);
      }
      try {
        await server.close();
      } catch (error) {
        errors.push(error);
      }
      try {
        await works.close();
      } catch (error) {
        errors.push(error);
      }
      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, "Works daemon cleanup failed");
      }
    },
    desktopRelay,
    rpcUrl: server.rpcUrl,
    token: server.token,
    works,
  };
}
