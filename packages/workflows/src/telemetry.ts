import { type ClockNow, isoTimestamp } from "./clock";

export interface TelemetryLogEntry {
  readonly at: string;
  readonly level: "debug" | "info" | "warn" | "error";
  readonly message: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly path?: readonly string[];
  readonly stepId?: string;
}

export type LogCallback = (entry: TelemetryLogEntry) => void;

export interface TelemetryState {
  readonly logs: readonly TelemetryLogEntry[];
}

export interface TelemetryOptions {
  readonly logCapacity?: number;
  readonly now?: ClockNow;
}

export class Telemetry {
  readonly #logCapacity: number;
  readonly #now: ClockNow;
  readonly #logs: TelemetryLogEntry[] = [];

  constructor(options: TelemetryOptions = {}) {
    this.#logCapacity = options.logCapacity ?? 200;
    this.#now = options.now ?? Date.now;
  }

  appendLog(
    entry: Omit<TelemetryLogEntry, "at"> & { readonly at?: string }
  ): void {
    const next: TelemetryLogEntry = {
      at: entry.at ?? isoTimestamp(this.#now),
      level: entry.level,
      message: entry.message,
      ...(entry.metadata === undefined ? {} : { metadata: entry.metadata }),
      ...(entry.stepId === undefined ? {} : { stepId: entry.stepId }),
      ...(entry.path === undefined ? {} : { path: entry.path }),
    };
    this.#logs.push(next);
    if (this.#logs.length > this.#logCapacity) {
      this.#logs.splice(0, this.#logs.length - this.#logCapacity);
    }
  }

  restore(state: TelemetryState): void {
    this.#logs.splice(
      0,
      this.#logs.length,
      ...state.logs.slice(-this.#logCapacity)
    );
  }

  snapshot(): TelemetryState {
    return {
      logs: [...this.#logs],
    };
  }
}
