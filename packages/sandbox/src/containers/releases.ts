import { isProviderFailure, ProviderReleaseError } from "../errors";
import type { ContainerRow } from "../store/schema";

const FIRST_RETRY_MS = 1000;
const MAX_RETRY_MS = 60_000;

export function canRetryRelease(
  row: ContainerRow | null,
  holder: string,
  nativeId: string
): row is ContainerRow {
  return (
    row?.holder === holder &&
    row.nativeId === nativeId &&
    (row.status === "running" ||
      row.status === "removing" ||
      row.status === "restarting")
  );
}

export class ContainerReleases {
  readonly #turns = new Map<string, Promise<void>>();
  readonly #pending = new Set<() => Promise<void>>();
  readonly #report: (line: string) => void;
  readonly #stopped: () => boolean;

  constructor(report: (line: string) => void, stopped: () => boolean) {
    this.#stopped = stopped;
    this.#report = report;
  }

  get turns(): Iterable<Promise<void>> {
    return this.#turns.values();
  }

  settled(id: string): Promise<void> | undefined {
    return this.#turns.get(id)?.catch(() => undefined);
  }

  turn(id: string, work: () => Promise<void>): Promise<void> {
    const done = Promise.resolve(this.settled(id))
      .then(work)
      .finally(() => {
        if (this.#turns.get(id) === done) {
          this.#turns.delete(id);
        }
      });
    this.#turns.set(id, done);
    return done;
  }

  track(id: string, release: () => Promise<void>, retry: () => Promise<void>) {
    let work = () => this.turn(id, release);
    let attempt: Promise<void> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = FIRST_RETRY_MS;

    const retryInBackground = () => close().catch(() => undefined);
    const close = (): Promise<void> => {
      clearTimeout(timer);
      attempt ??= work().then(
        () => {
          this.#pending.delete(close);
        },
        (error: unknown) => {
          attempt = undefined;
          work = retry;
          if (isProviderFailure(error)) {
            this.#pending.add(close);
            if (!this.#stopped()) {
              timer = setTimeout(retryInBackground, delay);
              timer.unref?.();
              const detail =
                error.cause === undefined ||
                error instanceof ProviderReleaseError
                  ? error.message
                  : `${error.message} (${String(error.cause)})`;
              this.#report(
                `container ${id}: ${detail}; retrying close in ${delay} ms`
              );
              delay = Math.min(delay * 2, MAX_RETRY_MS);
            }
          } else {
            this.#pending.delete(close);
            this.#report(`container ${id}: close failed: ${String(error)}`);
          }
          throw error instanceof ProviderReleaseError ? error.cause : error;
        }
      );
      return attempt;
    };
    return close;
  }

  drain(): Promise<PromiseSettledResult<void>[]> {
    return Promise.allSettled(Array.from(this.#pending, (close) => close()));
  }
}
