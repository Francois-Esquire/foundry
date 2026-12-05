export const MAX_TOMBSTONES_PER_INSTALLATION = 512;

export interface ScopedRequestKey {
  readonly installationId: string;
  readonly request: string;
  readonly runtimeInstanceId: string;
}

export interface InFlightRequestStart {
  finish(): void;
  readonly signal: AbortSignal;
}

function encodeScope(key: ScopedRequestKey): string {
  return `${key.installationId}\u0000${key.runtimeInstanceId}\u0000${key.request}`;
}

export class RequestCancellationTracker {
  readonly #cancelledByInstallation = new Map<string, Set<string>>();
  readonly #inFlight = new Map<
    string,
    { readonly controller: AbortController; readonly settled: Promise<void> }
  >();
  readonly #maxTombstonesPerInstallation: number;

  constructor(options?: { readonly maxTombstonesPerInstallation?: number }) {
    this.#maxTombstonesPerInstallation = Math.max(
      1,
      options?.maxTombstonesPerInstallation ?? MAX_TOMBSTONES_PER_INSTALLATION
    );
  }

  isCancelled(key: ScopedRequestKey): boolean {
    return (
      this.#cancelledByInstallation
        .get(key.installationId)
        ?.has(encodeScope(key)) ?? false
    );
  }

  beginStart(key: ScopedRequestKey): InFlightRequestStart {
    const scope = encodeScope(key);
    const controller = new AbortController();
    const deferred = Promise.withResolvers<void>();
    if (this.isCancelled(key)) {
      controller.abort("Agent request was cancelled");
    }
    this.#inFlight.set(scope, { controller, settled: deferred.promise });
    return {
      finish: () => {
        this.#inFlight.delete(scope);
        this.#evictOverflow(key.installationId);
        deferred.resolve();
      },
      signal: controller.signal,
    };
  }

  async cancel(key: ScopedRequestKey): Promise<boolean> {
    const scope = encodeScope(key);
    let tombstones = this.#cancelledByInstallation.get(key.installationId);
    if (tombstones === undefined) {
      tombstones = new Set();
      this.#cancelledByInstallation.set(key.installationId, tombstones);
    }
    if (!tombstones.has(scope)) {
      tombstones.add(scope);
      this.#evictOverflow(key.installationId);
    }
    const active = this.#inFlight.get(scope);
    if (active === undefined) {
      return false;
    }
    const abortedHere = !active.controller.signal.aborted;
    if (abortedHere) {
      active.controller.abort("Agent request was cancelled");
    }
    await active.settled;
    return abortedHere;
  }

  clearInstallation(installationId: string): void {
    this.#cancelledByInstallation.delete(installationId);
  }

  #evictOverflow(installationId: string): void {
    const tombstones = this.#cancelledByInstallation.get(installationId);
    if (
      tombstones === undefined ||
      tombstones.size <= this.#maxTombstonesPerInstallation
    ) {
      return;
    }
    for (const candidate of tombstones) {
      if (tombstones.size <= this.#maxTombstonesPerInstallation) {
        break;
      }
      if (!this.#inFlight.has(candidate)) {
        tombstones.delete(candidate);
      }
    }
  }
}
