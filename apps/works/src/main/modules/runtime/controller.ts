import { randomUUID } from "node:crypto";
import type { InstallationId, ModuleVersion } from "@foundry/modules";
import { AsyncIteratorClass } from "@orpc/server";
import type { WorksExecution } from "~/main/execution/contract";
import { Changing, latest } from "~/main/platform/latest";
import { KeyedTurns } from "~/main/platform/turns";
import { WORKS_TASKS } from "~/shared/execution";
import type { ModuleSession } from "~/shared/modules";
import type { ModuleLibrary } from "../library";
import type { ProgramCalls } from "./program-calls";

export class ModuleRuntimeError extends Error {
  override readonly name = "ModuleRuntimeError";
}

export interface ModuleRuntime {
  revoked(input: {
    readonly installationId: InstallationId;
    readonly capability: string;
  }): void;
  shutdown(): Promise<void>;
  start(
    version: ModuleVersion,
    signal: AbortSignal
  ): Promise<{
    origin: string;
    close(): Promise<void>;
  }>;
}

export interface ModuleEndpoint {
  readonly origin: string;
  readonly signal: AbortSignal;
  readonly views: ModuleSession["views"];
}

interface ProgramLifetime {
  readonly origin: Promise<string>;
  readonly settled: Promise<void>;
  stop(): void;
}

type AppState =
  | { readonly kind: "starting" }
  | { readonly kind: "up" | "restarting"; readonly origin: string }
  | { readonly error: unknown; readonly kind: "failed" };

interface OpenApp {
  closed?: Promise<void>;
  readonly controller: AbortController;
  readonly moduleId: string;
  program?: {
    readonly launch: () => ProgramLifetime;
    lifetime: ProgramLifetime;
  };
  readonly signal: AbortSignal;
  readonly state: Changing<AppState>;
}

export interface ModuleSessionsOptions {
  readonly admit?: (moduleId: string) => Promise<void>;
  readonly calls?: Pick<ProgramCalls, "attach">;
  readonly execution: Pick<WorksExecution, "dispatch">;
  readonly library: Pick<ModuleLibrary, "release">;
  readonly runtime: ModuleRuntime;
}

export class ModuleSessions {
  readonly #active = new Map<string, ModuleEndpoint>();
  readonly #apps = new Set<OpenApp>();
  readonly #restarts = new KeyedTurns<string>();
  readonly #shutdown = new AbortController();
  readonly #admit: (moduleId: string) => Promise<void>;
  readonly #calls: Pick<ProgramCalls, "attach"> | undefined;
  readonly #execution: Pick<WorksExecution, "dispatch">;
  readonly #library: Pick<ModuleLibrary, "release">;
  readonly #runtime: ModuleRuntime;

  constructor(options: ModuleSessionsOptions) {
    this.#admit = options.admit ?? (() => Promise.resolve());
    this.#calls = options.calls;
    this.#execution = options.execution;
    this.#library = options.library;
    this.#runtime = options.runtime;
  }

  watch(
    id: string,
    contentId: string,
    signal?: AbortSignal
  ): AsyncIteratorClass<ModuleSession, void> {
    if (this.#shutdown.signal.aborted) {
      throw new ModuleRuntimeError("Module runtime is shutting down");
    }
    const closed = new AbortController();
    const iterator = this.#watch(
      id,
      contentId,
      AbortSignal.any([closed.signal, ...(signal ? [signal] : [])])
    );
    return new AsyncIteratorClass<ModuleSession, void>(
      () => iterator.next(),
      async () => {
        closed.abort();
        await iterator.return(undefined);
      }
    );
  }

  async *#watch(
    id: string,
    contentId: string,
    watcher: AbortSignal
  ): AsyncGenerator<ModuleSession, void> {
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      this.#shutdown.signal,
      watcher,
    ]);
    const state = new Changing<AppState>({ kind: "starting" });
    const app: OpenApp = {
      controller,
      moduleId: id,
      signal,
      state,
    };
    this.#apps.add(app);
    try {
      await this.#admit(id);
      const version = await this.#library.release(id, contentId);
      if (!version) {
        throw new ModuleRuntimeError("Module release not found");
      }
      const views = Object.entries(version.manifest.views).map(
        ([viewId, view]) => ({ id: viewId, ...view })
      );
      if (views.length === 0) {
        throw new ModuleRuntimeError("This release has no views");
      }
      signal.throwIfAborted();
      const launch = () =>
        this.#launch({ contentId, id, signal, state, version, views });
      app.program = { launch, lifetime: launch() };
      for await (const current of latest({
        read: () => state.value,
        signal,
        subscribe: (changed) => state.subscribe(changed),
      })) {
        if (current.kind === "failed") {
          throw current.error;
        }
        if (current.kind !== "starting") {
          yield {
            origin: current.origin,
            ...(current.kind === "restarting" ? { restarting: true } : {}),
            views,
          };
        }
      }
    } finally {
      await this.#close(app);
    }
  }

  #close(app: OpenApp): Promise<void> {
    app.closed ??= (async () => {
      app.controller.abort();
      try {
        app.program?.lifetime.stop();
        await app.program?.lifetime.settled;
      } finally {
        this.#apps.delete(app);
      }
    })();
    return app.closed;
  }

  #launch(app: {
    readonly contentId: string;
    readonly id: string;
    readonly signal: AbortSignal;
    readonly state: Changing<AppState>;
    readonly version: ModuleVersion;
    readonly views: ModuleSession["views"];
  }): ProgramLifetime {
    const { contentId, id, signal, version, views } = app;
    const cancel = new AbortController();
    const stop = new AbortController();
    let running = false;
    const stopStart = () => {
      if (!running) {
        cancel.abort(signal.reason);
      }
    };
    signal.addEventListener("abort", stopStart, { once: true });
    if (signal.aborted) {
      cancel.abort(signal.reason);
    }
    const started = Promise.withResolvers<string>();
    const lifetime: ProgramLifetime = {
      origin: started.promise,
      settled: this.#execution.dispatch(
        WORKS_TASKS.program,
        {
          correlation: { contentId, moduleId: id },
          signal: cancel.signal,
        },
        async (context) => {
          const handle = await this.#runtime.start(version, context.signal);
          running = true;
          const detach = this.#calls?.attach(id, context);
          signal.removeEventListener("abort", stopStart);
          const token = randomUUID();
          const serving = new AbortController();
          try {
            this.#active.set(token, {
              origin: handle.origin,
              signal: serving.signal,
              views,
            });
            started.resolve(token);
            await aborted(
              AbortSignal.any([signal, context.signal, stop.signal])
            );
          } finally {
            this.#active.delete(token);
            serving.abort();
            try {
              await handle.close();
            } finally {
              detach?.();
            }
          }
        }
      ),
      stop: () => {
        if (!running) {
          cancel.abort(new Error("Restarting module session"));
        }
        stop.abort();
      },
    };
    lifetime.settled.catch((error: unknown) => started.reject(error));
    started.promise.then(
      (token) => app.state.set({ kind: "up", origin: `module-app://${token}` }),
      (error: unknown) => {
        if (!stop.signal.aborted) {
          app.state.set({ error, kind: "failed" });
        }
      }
    );
    return lifetime;
  }

  restart(moduleId: string): Promise<number> {
    return this.#restarts.run(moduleId, async () => {
      const targets = [...this.#apps].filter(
        (app): app is OpenApp & { program: NonNullable<OpenApp["program"]> } =>
          app.moduleId === moduleId &&
          app.program !== undefined &&
          !app.signal.aborted
      );
      if (targets.length === 0) {
        return 0;
      }
      const stopResults = await Promise.allSettled(
        targets.map(async (app) => {
          if (app.state.value.kind === "up") {
            app.state.set({
              kind: "restarting",
              origin: app.state.value.origin,
            });
          }
          app.program.lifetime.stop();
          await app.program.lifetime.settled;
        })
      );
      const stopFailures = stopResults.flatMap((result) =>
        result.status === "rejected" && !isRestartCancel(result.reason)
          ? [result.reason]
          : []
      );
      if (stopFailures.length === 1) {
        throw stopFailures[0];
      }
      if (stopFailures.length > 1) {
        throw new AggregateError(
          stopFailures,
          "One or more module sessions failed to stop during restart"
        );
      }

      const live = targets.filter((app) => !app.signal.aborted);
      let restarted = 0;
      for (const [index, app] of live.entries()) {
        app.program.lifetime = app.program.launch();
        restarted += 1;
        if (index === 0) {
          await app.program.lifetime.origin.catch(() => undefined);
        }
      }
      return restarted;
    });
  }

  async stop(moduleId: string): Promise<void> {
    const failures = await closeAll(
      [...this.#apps].filter((app) => app.moduleId === moduleId),
      (app) => this.#close(app)
    );
    if (failures.length) {
      throw new AggregateError(failures, "The Module's app did not stop");
    }
  }

  endpoint(token: string): ModuleEndpoint | undefined {
    return this.#active.get(token);
  }

  async shutdown(): Promise<void> {
    this.#shutdown.abort();
    this.#active.clear();
    const failures = await closeAll([...this.#apps], (app) => this.#close(app));
    await this.#runtime.shutdown();
    if (failures.length) {
      throw new AggregateError(failures, "Module runtime cleanup failed");
    }
  }
}

function isRestartCancel(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message === "Restarting module session" ||
      error.name === "AbortError" ||
      error.name === "ExecutionCancelledError")
  );
}

async function closeAll(
  apps: readonly OpenApp[],
  close: (app: OpenApp) => Promise<void>
): Promise<unknown[]> {
  const results = await Promise.allSettled(apps.map(close));
  return results
    .filter((result) => result.status === "rejected")
    .map((result) => result.reason);
}

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}
