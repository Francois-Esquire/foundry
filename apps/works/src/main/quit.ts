export interface QuitCleanup {
  shutdown(): Promise<void>;
}

interface QuitEvent {
  preventDefault(): void;
}

export interface QuitWindow {
  close(): void;
  isDestroyed(): boolean;
  once(event: "closed", listener: () => void): unknown;
  removeListener(event: "closed", listener: () => void): unknown;
  readonly webContents: {
    on(
      event: "will-prevent-unload",
      listener: (event: QuitEvent) => void
    ): unknown;
  };
}

export class QuitWindows<T extends QuitWindow = QuitWindow> {
  readonly #cancelWaiters = new Map<T, () => void>();
  readonly #confirmUnload: (window: T) => boolean;
  readonly #windows = new Set<T>();

  constructor(confirmUnload: (window: T) => boolean) {
    this.#confirmUnload = confirmUnload;
  }

  track(window: T): T {
    if (this.#windows.has(window)) {
      return window;
    }
    this.#windows.add(window);
    window.once("closed", () => {
      this.#windows.delete(window);
      this.#cancelWaiters.delete(window);
    });
    window.webContents.on("will-prevent-unload", (event) => {
      if (this.#confirmUnload(window)) {
        event.preventDefault();
        return;
      }
      this.#cancelWaiters.get(window)?.();
    });
    return window;
  }

  async confirmQuit(): Promise<boolean> {
    for (const window of [...this.#windows]) {
      if (window.isDestroyed()) {
        this.#windows.delete(window);
        continue;
      }
      const closed = await new Promise<boolean>((resolve) => {
        const settle = (value: boolean) => {
          window.removeListener("closed", onClosed);
          this.#cancelWaiters.delete(window);
          resolve(value);
        };
        const onClosed = () => settle(true);
        const onCancel = () => settle(false);
        this.#cancelWaiters.set(window, onCancel);
        window.once("closed", onClosed);
        window.close();
      });
      if (!closed) {
        return false;
      }
    }
    return true;
  }
}

export interface QuitHost {
  on(event: "before-quit", listener: (event: QuitEvent) => void): unknown;
  quit(): void;
}

export async function shutdownInStages(
  stages: readonly (readonly QuitCleanup[])[]
): Promise<unknown[]> {
  const failures: unknown[] = [];
  for (const stage of stages) {
    const results = await Promise.allSettled(
      stage.map((cleanup) => cleanup.shutdown())
    );
    for (const result of results) {
      if (result.status === "rejected") {
        failures.push(result.reason);
      }
    }
  }
  return failures;
}

export function registerQuitCleanup(
  host: QuitHost,
  stages: readonly (readonly QuitCleanup[])[],
  report: (reason: unknown) => void,
  confirm: () => Promise<boolean> = () => Promise.resolve(true)
): void {
  let state: "running" | "confirming" | "cleaning" | "ready" = "running";
  host.on("before-quit", async (event) => {
    if (state === "ready") {
      return;
    }
    event.preventDefault();
    if (state !== "running") {
      return;
    }
    state = "confirming";
    let confirmed = false;
    try {
      confirmed = await confirm();
    } catch (error) {
      report(error);
    }
    if (!confirmed) {
      state = "running";
      return;
    }
    state = "cleaning";
    try {
      for (const failure of await shutdownInStages(stages)) {
        report(failure);
      }
    } finally {
      state = "ready";
      host.quit();
    }
  });
}
