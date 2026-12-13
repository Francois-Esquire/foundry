import type { HarnessPermissionResult } from "@foundry/core/agents";

type HeldAllowPermit = Pick<
  Extract<HarnessPermissionResult, { behavior: "allow" }>,
  "release" | "signal"
>;

export interface PermitScope<TMeta = unknown> {
  readonly closed: boolean;
  dispose(): void;
  get(id: string): TMeta | undefined;
  hold(
    id: string,
    permit: HeldAllowPermit,
    options?: {
      readonly meta?: TMeta;
      readonly onAbort?: () => void;
      readonly onAlreadyAborted?: () => void;
      readonly signal?: AbortSignal;
    }
  ): boolean;
  release(id: string): TMeta | undefined;
  releaseAll(): void;
  releaseWhere(predicate: (meta: TMeta, id: string) => boolean): void;
}

export function createPermitScope<TMeta = unknown>(
  options: {
    readonly disposeOnAbort?: boolean;
    readonly isActive?: () => boolean;
    readonly signal?: AbortSignal;
  } = {}
): PermitScope<TMeta> {
  const entries = new Map<
    string,
    {
      readonly cleanup: () => void;
      readonly meta: TMeta;
      readonly release: () => void;
    }
  >();
  let closed = Boolean(options.disposeOnAbort && options.signal?.aborted);

  const release = (id: string): TMeta | undefined => {
    const entry = entries.get(id);
    if (!entry) {
      return undefined;
    }
    entries.delete(id);
    entry.cleanup();
    entry.release();
    return entry.meta;
  };
  const releaseAll = (): void => {
    for (const id of [...entries.keys()]) {
      release(id);
    }
  };
  const dispose = (): void => {
    closed = true;
    if (options.disposeOnAbort) {
      options.signal?.removeEventListener("abort", dispose);
    }
    releaseAll();
  };
  if (options.disposeOnAbort && options.signal && !closed) {
    options.signal.addEventListener("abort", dispose, { once: true });
  }

  return {
    get closed() {
      return closed;
    },
    dispose,
    get: (id) => entries.get(id)?.meta,
    hold(id, permit, holdOptions) {
      if (
        closed ||
        options.isActive?.() === false ||
        options.signal?.aborted ||
        holdOptions?.signal?.aborted
      ) {
        permit.release?.();
        return false;
      }
      if (permit.signal?.aborted) {
        permit.release?.();
        holdOptions?.onAlreadyAborted?.();
        return false;
      }
      release(id);
      const onAbort = holdOptions?.onAbort;
      const handleAbort = onAbort
        ? () => {
            release(id);
            onAbort();
          }
        : undefined;
      if (permit.signal && handleAbort) {
        permit.signal.addEventListener("abort", handleAbort, { once: true });
      }
      entries.set(id, {
        cleanup: () => {
          if (handleAbort) {
            permit.signal?.removeEventListener("abort", handleAbort);
          }
        },
        meta: holdOptions?.meta as TMeta,
        release: () => permit.release?.(),
      });
      return true;
    },
    release,
    releaseAll,
    releaseWhere(predicate) {
      for (const [id, entry] of [...entries]) {
        if (predicate(entry.meta, id)) {
          release(id);
        }
      }
    },
  };
}
