import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { KeyedQueue } from "@foundry/lib/keyed-queue";
import { thisProcess } from "@foundry/lib/node/process-identity";
import { z } from "zod";
import type { Engine } from "~/lib/engine";
import type { WorkspaceSummary } from "~/model/connection";
import type { Layout } from "~/paths";
import { DaemonCommandError } from "~/process/contract";
import {
  type SetupDraftParams,
  setupDraftSchema,
} from "~/process/contract-schemas";
import type { WorkspacePrint } from "~/process/fingerprint";
import {
  GenerationRetiringError,
  type GenerationRuntime,
  isPeerGone,
  isPeerTimeout,
} from "~/process/generation/runtime";
import type { SourceWatcher } from "~/process/generation/source-watcher";
import {
  CLIENT_NOTIFICATIONS,
  type LoadResult,
  loadParamsSchema,
  PEER_METHODS,
  type StartResult,
  type StewardPeer,
  type WorkspaceLoadEntry,
} from "~/process/protocol";
import { canonicalWorkspacePlacement } from "~/process/resolve";
import {
  recordedSummary,
  requireHostedWorkspace,
} from "~/process/routes/workspaces";
import { errorMessage } from "~/process/transport";
import {
  isInsideDir,
  type Workspace,
  type WorkspaceRecord,
} from "~/storage/workspace";
import type { GenerationHost, WorkspaceHost } from "~/workspace/host";
import {
  HostedWorkspaces,
  type StagedWorkspaces,
  type WorkspaceLoad,
} from "~/workspace/hosted";
import {
  registerSetupStep,
  SETUP_STEP,
  type SetupInput,
} from "~/workspace/setup-step";
import { DEFAULT_SOURCE } from "~/workspace/source";

interface Ticking {
  readonly cancel: AbortController;
  readonly done: Promise<void>;
  readonly stop: AbortController;
  readonly triggers: boolean;
}

const CANCEL_STOP_GRACE_MS = 5000;
const ORPHAN_RECOVERY_MS = 2000;
const startPayloadSchema = z.object({
  setups: z.record(z.string(), setupDraftSchema).optional(),
});
const sourcePathOf = (
  summary: Pick<WorkspaceSummary, "config" | "root">
): string => summary.config ?? join(summary.root, DEFAULT_SOURCE);

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return signal.aborted
    ? Promise.resolve()
    : new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, ms);
        signal.addEventListener("abort", done, { once: true });
      });
}

export class WorkspaceCoordinator {
  readonly summaries = new Map<string, WorkspaceSummary>();
  readonly #detaching = new Map<string, Promise<void>>();
  readonly #draining = new Set<string>();
  #hosted: HostedWorkspaces | undefined;
  readonly #machine: Layout;
  #opening: Promise<HostedWorkspaces> | undefined;
  readonly #queue = new KeyedQueue<string>();
  readonly #runtime: GenerationRuntime;
  #staged: StagedWorkspaces | undefined;
  #stagedRecords = new Map<string, WorkspaceRecord>();
  readonly #ticking = new Map<string, Ticking>();
  readonly #watcher: SourceWatcher;

  constructor(options: {
    readonly machine: Layout;
    readonly runtime: GenerationRuntime;
    readonly watcher: SourceWatcher;
  }) {
    this.#machine = options.machine;
    this.#runtime = options.runtime;
    this.#watcher = options.watcher;
  }

  readonly acceptWorkspace = (id: string): boolean =>
    isInsideDir(this.#machine.workspacesDir, id);
  get artifactsRoot(): string {
    return this.#machine.artifacts;
  }

  get marblesDir(): string {
    return this.#machine.marblesDir;
  }

  get workspacesDir(): string {
    return this.#machine.workspacesDir;
  }
  liveHost(id: string): GenerationHost | undefined {
    return this.#hosted?.find(id);
  }
  isDetaching(id: string): boolean {
    return this.#draining.has(id);
  }

  idForRoot(root: string): string | undefined {
    const resolved = resolvePath(root);
    for (const summary of this.summaries.values()) {
      if (resolvePath(summary.root) === resolved) {
        return summary.id;
      }
    }
    return undefined;
  }

  open(): Promise<HostedWorkspaces> {
    if (this.#hosted !== undefined) {
      return Promise.resolve(this.#hosted);
    }
    this.#opening ??= HostedWorkspaces.open({
      artifacts: this.#machine.artifacts,
      askable: true,
      daemonOwned: true,
      marblesDir: this.#machine.marblesDir,
      prepare: (engine: Engine) => registerSetupStep(engine),
      print: (root, line) =>
        this.#runtime.forwardLine(this.idForRoot(root), line),
      read: (root, file) => {
        const id = this.idForRoot(root);
        if (id !== undefined) {
          this.#watcher.recordOutsideRead(id, file, Date.now());
        }
      },
      spawned: this.#machine.spawned,
      workspacesDir: this.#machine.workspacesDir,
    }).then(
      (opened) => {
        this.#hosted = opened;
        return opened;
      },
      (error: unknown) => {
        this.#opening = undefined;
        throw error;
      }
    );
    return this.#opening;
  }

  async listHostedRecords(): Promise<readonly WorkspaceRecord[]> {
    return (await (await this.open()).registry.list()).filter((r) => r.hosted);
  }

  async hostFor(id: string, allowDetaching: boolean): Promise<GenerationHost> {
    const summary = this.summaries.get(id);
    if (this.#draining.has(id) && !allowDetaching) {
      throw new DaemonCommandError("not_ready", `workspace ${id} is detaching`);
    }
    if (summary?.state === "failed") {
      throw new DaemonCommandError(
        "not_ready",
        `workspace ${id} is failed${summary.error ? `: ${summary.error}` : ""}`
      );
    }
    const all = await this.open();
    return (
      all.find(id) ??
      (await requireHostedWorkspace(id, new Map(), all.registry))
    );
  }

  announceSourceChanged(id: string): void {
    this.#runtime.forwardLine(id, "source changed · reloading");
    const summary = this.summaries.get(id);
    if (summary !== undefined && !this.#draining.has(id)) {
      this.#setState(summary, "reloading");
    }
  }

  applyRefusedLoad(
    why: string,
    loads: readonly WorkspaceLoadEntry[] | undefined
  ): void {
    const failures =
      loads === undefined
        ? undefined
        : new Map(
            loads
              .filter((e) => e.error !== undefined)
              .map((e) => [e.id ?? this.idForRoot(e.root), e.error as string])
          );
    for (const summary of this.summaries.values()) {
      const own = failures === undefined ? why : failures.get(summary.id);
      if (this.#hosted?.find(summary.id) !== undefined) {
        if (own === undefined) {
          this.#setState(summary, "ready");
        } else {
          const said = `a change did not load, so the previous load still runs: ${own}`;
          this.#setState(summary, "ready", { error: said });
          this.#runtime.forwardLine(summary.id, said);
        }
      } else if (
        summary.state === "starting" ||
        summary.state === "reloading"
      ) {
        this.#setState(summary, "failed", { error: own ?? why });
      }
    }
  }

  async load(raw: unknown): Promise<LoadResult> {
    const { replacing = false } = loadParamsSchema.parse(raw ?? {});
    if (this.#staged !== undefined) {
      throw new Error("this generation has loaded its workspaces already");
    }
    const all = await this.open();
    const registered = await this.listHostedRecords();
    this.#stagedRecords = new Map(registered.map((r) => [r.id, r]));
    for (const r of registered) {
      this.summaries.set(r.id, {
        ...recordedSummary(r),
        pid: process.pid,
        state: "starting",
      });
    }
    this.#watcher.snapshotHosted(registered);
    this.#staged = await all.stageRegistered();
    // Resolve load-entry IDs before pruning summaries so detached failures drop cleanly.
    const rawEntries = this.#staged.loads.map((each) => this.#entryOf(each));
    const stillHosted = await this.#pruneUnhosted();
    const entries = rawEntries.filter(
      (e) => e.id === undefined || stillHosted.has(e.id)
    );
    const failed = entries.filter((e) => e.error !== undefined);
    const identity = thisProcess();
    if (replacing && failed.length > 0) {
      await this.#staged.abandon().catch(() => undefined);
      this.#staged = undefined;
      return {
        details: { loads: entries, outside: this.#watcher.outsideDigests() },
        error: failed
          .map((e) => e.error ?? `the workspace at ${e.root} did not load`)
          .join("; "),
        identity,
        ok: false,
      };
    }
    return { details: entries, identity, ok: true };
  }

  async start(params: unknown): Promise<StartResult> {
    const payload = startPayloadSchema.safeParse(params ?? {});
    const setups = payload.success ? (payload.data.setups ?? {}) : {};
    if (this.#staged === undefined) {
      throw new Error("this generation has nothing loaded to start");
    }
    const currentStaged = this.#staged;
    const all = await this.open();
    const currentHosted = await this.#pruneUnhosted();
    const unchangedIds = new Set(
      [...currentHosted]
        .filter(([id, r]) => {
          const prev = this.#stagedRecords.get(id);
          return prev?.config === r.config && prev.root === r.root;
        })
        .map(([id]) => id)
    );
    let startedLoads: readonly WorkspaceLoad[];
    try {
      startedLoads = await currentStaged.start(unchangedIds);
    } catch (error) {
      const why = errorMessage(error);
      for (const summary of this.summaries.values()) {
        this.#setState(summary, "failed", { error: why });
      }
      return { error: why, ok: true, retry: true };
    }
    this.#assertStillStarting();
    const addedEntries = await this.#registerAdded(
      all,
      currentHosted,
      unchangedIds
    );
    this.#assertStillStarting();
    const startedEntries = [
      ...startedLoads.map((each) => this.#entryOf(each)),
      ...addedEntries,
    ];
    const failedStaged = currentStaged.loads
      .filter((each) => !each.loaded)
      .map((each) => this.#entryOf(each))
      .filter((e) => e.id === undefined || unchangedIds.has(e.id));
    this.#publishStarted(
      [...startedEntries, ...failedStaged],
      setups,
      currentHosted
    );
    const notStarted = startedEntries.filter((e) => e.error !== undefined);
    return notStarted.length === 0
      ? { ok: true }
      : {
          error: notStarted
            .map(
              (e) =>
                `workspace ${e.id ?? e.root} did not start: ${e.error ?? "unknown"}`
            )
            .join("; "),
          ok: true,
          retry: true,
        };
  }

  attach = (
    source: string,
    setup?: SetupDraftParams,
    root?: string,
    exactSource?: boolean,
    triggers?: boolean
  ): Promise<WorkspaceSummary> => {
    if (!isAbsolute(source)) {
      return Promise.reject(
        new Error(`the source to attach must be absolute, not "${source}"`)
      );
    }
    const placement = canonicalWorkspacePlacement(source, root, {
      ...(exactSource ? { exactSource: true } : {}),
      marblesDir: this.#machine.marblesDir,
      workspacesDir: this.#machine.workspacesDir,
    });
    const workspace = this.#machine.workspace(placement.root);
    return this.#queue.run(workspace.id, async () => {
      this.#assertCanAttach(workspace);
      const existing = this.summaries.get(workspace.id);
      if (existing !== undefined && existing.state !== "stopped") {
        const all = await this.open();
        const recorded = await all.registry.read(workspace.id);
        if (
          recorded?.hosted !== true ||
          (triggers !== undefined && recorded.triggers !== triggers)
        ) {
          await all.registry.touch(workspace, placement.config, {
            hosted: true,
            ...(triggers === undefined ? {} : { triggers }),
          });
        }
        const again = await this.#attachAgain(
          existing,
          placement.configPath,
          setup,
          triggers
        );
        if (again !== undefined) {
          return again;
        }
      }
      await Promise.all(
        this.#runtime.peers.map((peer) =>
          this.#unhostRemotePeer(peer, workspace.id, false)
        )
      );
      this.#assertCanAttach(workspace);
      return await this.#hostNew(workspace, placement.config, setup, triggers);
    });
  };

  detach = (id: string): Promise<void> => {
    const active = this.#detaching.get(id);
    if (active !== undefined) {
      return active;
    }
    const pending = this.#queue
      .run(id, async () => {
        this.#runtime.assertNotRetiring("this generation is retiring");
        const { registry } = await this.open();
        const summary = this.summaries.get(id);
        if (summary === undefined) {
          await requireHostedWorkspace(id, this.summaries, registry);
          return;
        }
        await registry.unhost(id);
        this.#draining.add(id);
        try {
          const savedPart = this.#watcher.forgetWorkspace(id);
          const snapshotPeers = [...this.#runtime.peers];
          const genIds = [this.#runtime.id, ...snapshotPeers.map((p) => p.id)];
          this.#setState(summary, "stopped", {
            error: `detaching: waiting for engine generation${genIds.length === 1 ? "" : "s"} ${genIds.join(", ")} to finish its work`,
          });
          await this.#drainDetach(summary, snapshotPeers, savedPart);
        } finally {
          this.#draining.delete(id);
        }
      })
      .finally(() => {
        if (this.#detaching.get(id) === pending) {
          this.#detaching.delete(id);
        }
      });
    this.#detaching.set(id, pending);
    return pending;
  };

  reload = (id: string): Promise<WorkspaceSummary> =>
    this.#queue.run(id, async () => {
      this.#runtime.assertNotRetiring("this generation is retiring");
      const { registry } = await this.open();
      const summary =
        this.summaries.get(id) ??
        (await requireHostedWorkspace(id, this.summaries, registry));
      this.#setState(summary, "reloading");
      return await this.#reloadExisting(summary, {
        reason: `workspace ${id} reloaded`,
      });
    });

  async unhostPeer(id: string): Promise<void> {
    await this.#detaching.get(id)?.catch(() => undefined);
    await this.#unhostLocal(id);
  }

  async recoverRuns(): Promise<void> {
    if (!this.#runtime.closing) {
      await Promise.all(
        (this.#hosted?.list() ?? []).map((host) => this.#recoverHost(host))
      );
    }
  }

  retireHosts(
    successor: StewardPeer
  ): readonly Promise<{ readonly ended: Promise<void> }>[] {
    const hosts = (this.#hosted?.list() ?? []).filter(
      (each) =>
        !this.#draining.has(each.id) &&
        this.#ticking.get(each.id)?.stop.signal.aborted !== true
    );
    for (const each of hosts) {
      this.#ticking.get(each.id)?.stop.abort();
    }
    return hosts.map((each) =>
      each.engine.retire({ pid: successor.pid, started: successor.started })
    );
  }

  async leave(cancel: boolean): Promise<void> {
    await Promise.all(
      [...this.#ticking.keys()].map((id) => this.#untick(id, cancel))
    );
    const stopOptions = cancel
      ? { cancel: true, graceMs: CANCEL_STOP_GRACE_MS }
      : undefined;
    await Promise.allSettled(
      (this.#hosted?.list() ?? []).map((each) => each.engine.stop(stopOptions))
    );
    await Promise.allSettled(this.#detaching.values());
    await this.#staged?.abandon().catch(() => undefined);
    await this.#hosted?.close();
  }

  escalateOrphanStop(): void {
    for (const loop of this.#ticking.values()) {
      loop.cancel.abort();
    }
    for (const each of this.#hosted?.list() ?? []) {
      each.engine
        .stop({ cancel: true, graceMs: CANCEL_STOP_GRACE_MS })
        .catch(() => undefined);
    }
  }

  #entryOf(load: WorkspaceLoad): WorkspaceLoadEntry {
    const id = load.loaded ? load.id : this.idForRoot(load.root);
    return load.loaded
      ? { id: load.id, root: load.root }
      : {
          error: load.error.message,
          ...(id === undefined ? {} : { id }),
          root: load.root,
        };
  }

  async #registerAdded(
    all: HostedWorkspaces,
    currentHosted: ReadonlyMap<string, WorkspaceRecord>,
    unchangedIds: ReadonlySet<string>
  ): Promise<WorkspaceLoadEntry[]> {
    const addedEntries: WorkspaceLoadEntry[] = [];
    for (const [id, record] of currentHosted) {
      if (unchangedIds.has(id) || !this.acceptWorkspace(id)) {
        continue;
      }
      this.summaries.set(id, {
        ...recordedSummary(record),
        pid: process.pid,
        state: "starting",
      });
      this.#watcher.setWorkspace(id, record);
      try {
        const added = await all.register(
          { config: record.config, root: record.root },
          { markHosted: false }
        );
        addedEntries.push({ id: added.id, root: added.root });
      } catch (error) {
        addedEntries.push({
          error: errorMessage(error),
          id,
          root: record.root,
        });
      }
    }
    return addedEntries;
  }

  #publishStarted(
    loads: readonly WorkspaceLoadEntry[],
    setups: Readonly<Record<string, SetupDraftParams>>,
    hostedRecords: ReadonlyMap<string, WorkspaceRecord>
  ): void {
    for (const load of loads) {
      const summary =
        load.id === undefined ? undefined : this.summaries.get(load.id);
      if (summary !== undefined) {
        this.#setState(
          summary,
          load.error === undefined ? "ready" : "failed",
          load.error === undefined
            ? { pid: process.pid }
            : { error: load.error }
        );
      }
    }
    for (const host of this.#hosted?.list() ?? []) {
      const triggers = hostedRecords.get(host.id)?.triggers ?? true;
      this.#tick(host, triggers);
      const draft = setups[host.id];
      if (draft !== undefined) {
        this.#runSetup(host, draft);
      }
    }
  }

  #assertStillStarting(): void {
    if (this.#runtime.phase !== "staged") {
      throw new Error("this generation stopped while it started");
    }
  }

  #assertCanAttach(workspace: Workspace): void {
    this.#runtime.assertNotRetiring("this generation is retiring");
    if (!this.#runtime.acceptingWork) {
      throw new DaemonCommandError(
        "not_ready",
        "the Marbles process is stopping; retry once it has exited"
      );
    }
    if (!this.acceptWorkspace(workspace.id)) {
      throw new Error(
        `the state of workspace ${workspace.id} at ${workspace.dir} links out of the workspaces directory; it is not hosted`
      );
    }
  }

  #setState(
    current: WorkspaceSummary,
    state: WorkspaceSummary["state"],
    changes: { readonly error?: string; readonly pid?: number } = {}
  ): WorkspaceSummary {
    const live = this.summaries.get(current.id) ?? current;
    const { error: _error, pid: _pid, ...rest } = live;
    const pid = changes.pid ?? live.pid;
    const next: WorkspaceSummary = {
      ...rest,
      ...(changes.error === undefined ? {} : { error: changes.error }),
      ...(pid === undefined || state === "stopped" ? {} : { pid }),
      state,
    };
    const changed =
      live.state !== next.state ||
      live.error !== next.error ||
      live.pid !== next.pid;
    if (this.summaries.has(next.id)) {
      this.summaries.set(next.id, next);
    }
    if (changed) {
      this.#runtime.notifySteward("*", CLIENT_NOTIFICATIONS.workspace, next);
    }
    return next;
  }

  async #recoverHost(host: WorkspaceHost): Promise<void> {
    try {
      await host.engine.recoverRuns();
    } catch (error) {
      this.#runtime.forwardLine(host.id, `[recovery] ${errorMessage(error)}`);
    }
  }

  #tick(host: WorkspaceHost, triggers: boolean): void {
    const stop = new AbortController();
    const cancel = new AbortController();
    const recover = async (): Promise<void> => {
      while (!stop.signal.aborted) {
        await waitAbortable(ORPHAN_RECOVERY_MS, stop.signal);
        if (stop.signal.aborted || this.#runtime.closing) {
          return;
        }
        await this.#recoverHost(host);
      }
    };
    const updateStatus = async (): Promise<void> => {
      try {
        host.setStatus(
          (await host.engine.schedules()).length === 0
            ? "Ready · no triggers configured"
            : "Watching triggers"
        );
      } catch (error) {
        this.#runtime.forwardLine(host.id, `[schedule] ${String(error)}`);
      }
    };
    const runScheduler = async (): Promise<void> => {
      try {
        await host.run(stop.signal, cancel.signal);
      } catch (error) {
        this.#runtime.forwardLine(host.id, `[schedule] ${String(error)}`);
      }
    };
    let done: Promise<void>;
    if (triggers) {
      done = Promise.all([updateStatus().then(runScheduler), recover()]).then(
        () => undefined
      );
    } else {
      host.setStatus("Ready · triggers disabled");
      done = recover();
    }
    const loop = { cancel, done, stop, triggers };
    this.#ticking.set(host.id, loop);
    done
      .finally(() => {
        if (this.#ticking.get(host.id) === loop) {
          this.#ticking.delete(host.id);
        }
      })
      .catch(() => undefined);
  }

  async #untick(id: string, cancel: boolean): Promise<void> {
    const loop = this.#ticking.get(id);
    if (loop === undefined) {
      return;
    }
    loop.stop.abort();
    if (cancel) {
      loop.cancel.abort();
    }
    await loop.done;
  }

  async #unhostLocal(id: string): Promise<void> {
    await this.#untick(id, false);
    if (this.#hosted === undefined) {
      return;
    }
    await this.#hosted.find(id)?.engine.stop();
    await this.#hosted.unregister(id, { unhost: false });
  }

  async #unhostRemotePeer(
    peer: StewardPeer,
    id: string,
    ignoreStopping: boolean
  ): Promise<void> {
    for (;;) {
      try {
        await this.#runtime.peerCall(peer.id, PEER_METHODS.unhost, { id });
        return;
      } catch (error) {
        if (isPeerGone(error) || (ignoreStopping && this.#runtime.stopping)) {
          return;
        }
        if (!isPeerTimeout(error)) {
          throw error;
        }
        if (!this.#runtime.peers.some((p) => p.id === peer.id)) {
          return;
        }
        if (!ignoreStopping && this.#runtime.closing) {
          throw new GenerationRetiringError(
            "this generation retired while waiting for peer unhost",
            { cause: error }
          );
        }
      }
    }
  }

  async #reloadExisting(
    summary: WorkspaceSummary,
    options: { readonly params?: unknown; readonly reason: string }
  ): Promise<WorkspaceSummary> {
    const outcome = await this.#watcher.requestReload({
      force: true,
      ...options,
    });
    if (outcome.superseded === true) {
      throw new GenerationRetiringError("this generation was superseded");
    }
    if (!outcome.ok || outcome.error !== undefined) {
      throw new Error(outcome.error ?? "the workspace did not load");
    }
    return {
      config: summary.config,
      id: summary.id,
      ...(outcome.pid === undefined ? {} : { pid: outcome.pid }),
      root: summary.root,
      state: "ready",
    };
  }

  async #attachAgain(
    existing: WorkspaceSummary,
    configPath: string,
    setup: SetupDraftParams | undefined,
    triggers: boolean | undefined
  ): Promise<WorkspaceSummary | undefined> {
    const hostedSource = sourcePathOf(existing);
    if (hostedSource !== configPath) {
      throw new Error(
        `workspace ${existing.id} is hosted from ${hostedSource}; detach it first`
      );
    }
    if (setup === undefined && existing.state !== "failed") {
      if (triggers !== undefined) {
        const host = (await this.open()).find(existing.id);
        const currentLoop = this.#ticking.get(existing.id);
        if (host !== undefined && currentLoop?.triggers !== triggers) {
          await this.#untick(existing.id, false);
          this.#tick(host, triggers);
        }
      }
      return existing;
    }
    if (
      (await this.open()).find(existing.id) === undefined &&
      setup === undefined
    ) {
      return undefined;
    }
    this.#setState(existing, "reloading");
    return await this.#reloadExisting(existing, {
      ...(setup === undefined
        ? {}
        : { params: { setups: { [existing.id]: setup } } }),
      reason: `workspace ${existing.id} attached again`,
    });
  }

  async #hostNew(
    workspace: Workspace,
    config: string | null,
    setup: SetupDraftParams | undefined,
    triggers: boolean | undefined
  ): Promise<WorkspaceSummary> {
    const all = await this.open();
    const before = await all.registry.read(workspace.id);
    const triggersEnabled = triggers ?? before?.triggers ?? true;
    const initial: WorkspaceSummary = {
      config,
      id: workspace.id,
      pid: process.pid,
      root: workspace.root,
      state: "starting",
    };
    this.summaries.set(workspace.id, initial);
    this.#runtime.notifySteward("*", CLIENT_NOTIFICATIONS.workspace, initial);
    this.#watcher.beginPending({
      config,
      id: workspace.id,
      root: workspace.root,
    });
    let loadedHost: GenerationHost | undefined;
    let committed = false;
    try {
      loadedHost = await all.register(
        { config, root: workspace.root },
        { markHosted: false }
      );
      this.#runtime.assertActiveForCommit(
        "this generation began to retire or stop as it loaded"
      );
      await all.registry.touch(workspace, config, {
        hosted: true,
        triggers: triggersEnabled,
      });
      this.#runtime.assertActiveForCommit(
        "this generation began to retire or stop while committing attachment"
      );
      committed = true;
      this.#watcher.endPending(workspace.id, true);
      if (!this.#ticking.has(loadedHost.id)) {
        this.#tick(loadedHost, triggersEnabled);
      }
      if (setup !== undefined) {
        this.#runSetup(loadedHost, setup);
      }
      return this.#setState(initial, "ready", { pid: process.pid });
    } catch (error) {
      this.#watcher.endPending(workspace.id, false);
      if (loadedHost !== undefined && !committed) {
        await all
          .unregister(loadedHost.id, { unhost: false })
          .catch((err) =>
            this.#runtime.forwardLine(
              loadedHost?.id,
              `failed to stop workspace after attach failure: ${errorMessage(err)}`
            )
          );
      }
      const failed = this.#setState(initial, "failed", {
        error: errorMessage(error),
      });
      if (
        before?.hosted !== true &&
        this.summaries.get(workspace.id) === failed
      ) {
        this.summaries.delete(workspace.id);
      }
      throw error;
    }
  }

  async #drainDetach(
    summary: WorkspaceSummary,
    snapshotPeers: readonly StewardPeer[],
    savedPart: WorkspacePrint | undefined
  ): Promise<void> {
    const { id } = summary;
    let failure: { readonly error: unknown } | undefined;
    try {
      const all = await this.open();
      if (all.find(id) !== undefined) {
        this.#runtime.forwardLine(
          id,
          `detaching · waiting for engine generation ${this.#runtime.id} to finish its work`
        );
        try {
          await this.#unhostLocal(id);
        } catch (error) {
          if (!this.#runtime.stopping) {
            throw error;
          }
        }
      }
      for (const peer of snapshotPeers) {
        this.#runtime.forwardLine(
          id,
          `detaching · waiting for engine generation ${peer.id} to finish its work`
        );
        await this.#unhostRemotePeer(peer, id, true);
      }
    } catch (error) {
      failure = { error };
    }
    const current = this.summaries.get(id) ?? summary;
    if (failure === undefined) {
      this.summaries.delete(id);
      this.#setState(current, "stopped");
      return;
    }
    if (savedPart !== undefined) {
      this.#watcher.setWorkspace(id, savedPart);
    }
    const why = `detach failed: ${errorMessage(failure.error)}`;
    try {
      await (await this.open()).registry.touch(
        this.#machine.workspace(current.root),
        current.config,
        { hosted: true }
      );
      this.#setState(current, "failed", {
        error: `${why}; attach it again to load it afresh`,
      });
    } catch (restoreError) {
      this.#setState(current, "failed", {
        error: `${why}; its registration was not put back (${errorMessage(restoreError)}); attach it again to repair it`,
      });
    }
    throw failure.error;
  }

  #runSetup(host: WorkspaceHost, draft: SetupDraftParams): void {
    const input: SetupInput = {
      configPath: host.configPath,
      draft,
      root: host.root,
    };
    host.engine
      .run(SETUP_STEP, input)
      .catch((error: unknown) => host.setStatus(`[feed] ${String(error)}`));
  }

  async #pruneUnhosted(): Promise<ReadonlyMap<string, WorkspaceRecord>> {
    const hostedById = new Map(
      (await this.listHostedRecords()).map((r) => [r.id, r] as const)
    );
    for (const id of [...this.summaries.keys()]) {
      if (!hostedById.has(id)) {
        this.summaries.delete(id);
        this.#watcher.forgetWorkspace(id);
      }
    }
    return hostedById;
  }
}
