import { spawnRecoveryDirectory } from "@foundry/lib/node/spawn-record";
import { DEFAULT_POOL } from "@foundry/queue";
import { Catalog, type CollectInput } from "~/authoring/catalog";
import { releaseEngine, setHost } from "~/authoring/runtime";
import { createEngine } from "~/create";
import type { RunRetryPolicy } from "~/lib/definitions";
import type { Engine } from "~/lib/engine";
import type { PoolConfig } from "~/lib/executions";
import type { RunQuery, RunView } from "~/lib/managers/runs";
import { idempotencyKeyOf, type Launched } from "~/lib/runs";
import type { MarblesStore, OpenedStore } from "~/sdk/store";
import { recoveryDirectory } from "~/storage/state";

export type Execution = "own" | "external";

export interface MarblesOptions {
  readonly askable?: boolean;
  readonly definitions?: CollectInput;
  readonly execution?: Execution;
  readonly pools?: Readonly<Record<string, PoolConfig>>;
  readonly print?: (line: string) => void;
  readonly root: string;
  readonly state?: string;
  readonly store?: MarblesStore;
  readonly workspaceId?: string;
}

export interface MarblesLaunchOptions {
  readonly key?: string;
  readonly retry?: RunRetryPolicy;
}

export interface MarblesRuns {
  get(id: string): Promise<RunView | null>;
  list(query?: RunQuery): Promise<readonly RunView[]>;
}

const DEFAULT_WORKSPACE = "default";
const EXTERNAL_RECOVERY_MS = 2000;

export class Marbles {
  readonly runs: MarblesRuns = {
    get: (id) => this.engine.readRun(id),
    list: (query) => this.engine.readRuns(query),
  };

  readonly #options: MarblesOptions;
  #engine: Engine | undefined;
  #opened: OpenedStore | undefined;
  #starting: Promise<this> | undefined;

  constructor(options: MarblesOptions) {
    this.#options = options;
  }

  get engine(): Engine {
    if (this.#engine === undefined) {
      throw new Error("Marbles has not started; call start() first");
    }
    return this.#engine;
  }

  start(): Promise<this> {
    this.#starting ??= this.#start();
    return this.#starting;
  }

  async launch<O>(
    name: string,
    input: unknown,
    options: MarblesLaunchOptions = {}
  ): Promise<Launched<O>> {
    return await this.engine.launch<O>(name, input, {
      ...(options.key === undefined
        ? {}
        : { idempotencyKey: idempotencyKeyOf(name, options.key) }),
      ...(options.retry === undefined ? {} : { retry: options.retry }),
    });
  }

  async dispose(): Promise<void> {
    await this.#starting?.catch(() => undefined);
    try {
      await this.#engine?.dispose();
    } finally {
      if (this.#engine !== undefined) {
        releaseEngine(this.#engine);
      }
      this.#opened?.close();
      this.#opened = undefined;
    }
  }

  async #start(): Promise<this> {
    const { execution, root, store } = this.#options;
    const external = execution === "external";
    const spawned = spawnRecoveryDirectory();
    const catalog = Catalog.collect(this.#options.definitions ?? []);
    this.#opened = await store?.open(this.#options.state);
    const state =
      this.#options.state ??
      (this.#opened?.file ? recoveryDirectory(this.#opened.file) : undefined);
    this.#engine = createEngine({
      ...(this.#options.askable === undefined
        ? {}
        : { askable: this.#options.askable }),
      catalog,
      ...(state ? { state } : { stores: {} }),
      ...(this.#opened === undefined
        ? {}
        : { database: this.#opened.database }),
      ...(this.#opened?.file === undefined
        ? {}
        : { databaseFile: this.#opened.file }),
      pools: {
        ...(external ? { [DEFAULT_POOL]: Number.POSITIVE_INFINITY } : {}),
        ...this.#options.pools,
      },
      print: this.#options.print ?? (() => undefined),
      ...(external
        ? {
            ignoreWorkflowRetry: true,
            recoveryIntervalMs: EXTERNAL_RECOVERY_MS,
          }
        : {}),
      root,
      ...(spawned === undefined ? {} : { spawned }),
      workspaceId: this.#options.workspaceId ?? DEFAULT_WORKSPACE,
    });
    setHost(this.#engine, catalog);
    await this.#engine.start();
    return this;
  }
}
