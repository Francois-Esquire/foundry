import { ToolRefusal } from "~/mcp/errors";

const DEFAULT_ROOTS_TIMEOUT_MS = 5000;
const MAX_ROOTS_ATTEMPTS = 4;

export interface RootsCapableServer {
  getClientCapabilities(): { readonly roots?: unknown } | undefined;
  listRoots(
    params?: Record<string, unknown>,
    options?: { readonly timeout?: number }
  ): Promise<{ readonly roots: readonly { readonly uri: string }[] }>;
}

export interface RootsTracker {
  invalidate(): void;
  read(server: RootsCapableServer): Promise<readonly string[] | undefined>;
}

interface CachedRoots {
  readonly generation: number;
  readonly roots: readonly string[];
}

interface InflightRoots {
  readonly generation: number;
  readonly promise: Promise<readonly string[]>;
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`roots/list timed out after ${String(ms)}ms`)),
        ms
      );
    }),
  ]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

function rootsRefusal(error: unknown): ToolRefusal {
  const detail = error instanceof Error ? error.message : String(error);
  return new ToolRefusal(
    "not_ready",
    `could not read MCP client roots: ${detail}`,
    {
      cause: error,
      hint: "Retry the request or pass an explicit workspace selector.",
    }
  );
}

function supportsListChanged(rootsCapability: unknown): boolean {
  return (
    typeof rootsCapability === "object" &&
    rootsCapability !== null &&
    (rootsCapability as { readonly listChanged?: unknown }).listChanged === true
  );
}

export function createRootsTracker(
  options: { readonly timeoutMs?: number } = {}
): RootsTracker {
  const timeoutMs = options.timeoutMs ?? DEFAULT_ROOTS_TIMEOUT_MS;
  let generation = 0;
  let cached: CachedRoots | undefined;
  let inflight: InflightRoots | undefined;

  function fetchRoots(server: RootsCapableServer): Promise<readonly string[]> {
    return withTimeout(
      server
        .listRoots(undefined, { timeout: timeoutMs })
        .then((result) => result.roots.map((entry) => entry.uri)),
      timeoutMs
    );
  }

  function fetchFor(server: RootsCapableServer, target: number): InflightRoots {
    if (inflight !== undefined && inflight.generation === target) {
      return inflight;
    }
    const promise = fetchRoots(server);
    const current: InflightRoots = { generation: target, promise };
    inflight = current;
    return current;
  }

  async function readOnce(
    server: RootsCapableServer,
    target: number
  ): Promise<readonly string[] | undefined> {
    const current = fetchFor(server, target);
    try {
      const roots = await current.promise;
      if (inflight === current) {
        inflight = undefined;
      }
      if (generation !== target) {
        return undefined;
      }
      cached = { generation: target, roots };
      return roots;
    } catch (error) {
      if (inflight === current) {
        inflight = undefined;
      }
      if (generation !== target) {
        return undefined;
      }
      throw rootsRefusal(error);
    }
  }

  return {
    invalidate(): void {
      generation += 1;
      cached = undefined;
      inflight = undefined;
    },
    async read(
      server: RootsCapableServer
    ): Promise<readonly string[] | undefined> {
      const rootsCapability = server.getClientCapabilities()?.roots;
      if (rootsCapability === undefined) {
        return undefined;
      }
      if (!supportsListChanged(rootsCapability)) {
        try {
          return await fetchRoots(server);
        } catch (error) {
          throw rootsRefusal(error);
        }
      }
      for (let attempt = 0; attempt < MAX_ROOTS_ATTEMPTS; attempt += 1) {
        const target = generation;
        if (cached !== undefined && cached.generation === target) {
          return cached.roots;
        }
        const roots = await readOnce(server, target);
        if (roots !== undefined) {
          return roots;
        }
      }
      throw new ToolRefusal(
        "not_ready",
        "MCP client roots kept changing while resolving",
        {
          hint: "Retry the request or pass an explicit workspace selector.",
        }
      );
    },
  };
}
