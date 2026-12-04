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
  readonly #cancelled = new Set<string>();
  readonly #inFlight = new Map<
    string,
    { readonly controller: AbortController; readonly settled: Promise<void> }
  >();

  isCancelled(key: ScopedRequestKey): boolean {
    return this.#cancelled.has(encodeScope(key));
  }

  beginStart(key: ScopedRequestKey): InFlightRequestStart {
    const scope = encodeScope(key);
    const controller = new AbortController();
    const deferred = Promise.withResolvers<void>();
    if (this.#cancelled.has(scope)) {
      controller.abort("Agent request was cancelled");
    }
    this.#inFlight.set(scope, { controller, settled: deferred.promise });
    return {
      finish: () => {
        this.#inFlight.delete(scope);
        deferred.resolve();
      },
      signal: controller.signal,
    };
  }

  async cancel(key: ScopedRequestKey): Promise<void> {
    const scope = encodeScope(key);
    this.#cancelled.add(scope);
    const active = this.#inFlight.get(scope);
    if (active === undefined) {
      return;
    }
    active.controller.abort("Agent request was cancelled");
    await active.settled;
  }

  clearInstallation(installationId: string): void {
    const prefix = `${installationId}\u0000`;
    for (const scope of this.#cancelled) {
      if (scope.startsWith(prefix)) {
        this.#cancelled.delete(scope);
      }
    }
  }
}
