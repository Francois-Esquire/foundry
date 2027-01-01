import { type FSWatcher, realpathSync, watch as watchFs } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { z } from "zod";
import {
  FileDigests,
  type Fingerprint,
  fingerprintOf,
  installationDigest,
  printNow,
  type WorkspacePrint,
  watching,
  withRead,
} from "~/process/fingerprint";
import type { GenerationRuntime } from "~/process/generation/runtime";
import {
  loadEntrySchema,
  STEWARD_METHODS,
  type StewardReloadResult,
  stewardReloadResultSchema,
  type WorkspaceLoadEntry,
} from "~/process/protocol";
import { errorMessage } from "~/process/transport";
import type { WorkspaceRecord } from "~/storage/workspace";

type PrintTarget = Pick<WorkspaceRecord, "config" | "id" | "root">;

export interface SourceWatcherCoordinator {
  announceSourceChanged(id: string): void;
  applyRefusedLoad(
    why: string,
    loads: readonly WorkspaceLoadEntry[] | undefined
  ): void;
  listHostedRecords(): Promise<readonly PrintTarget[]>;
}

export interface SourceWatcherOptions {
  readonly debounceMs?: number;
  readonly ignoredRoots: readonly string[];
  readonly installationPollMs?: number;
  readonly pollMs?: number;
  readonly runtime: Pick<
    GenerationRuntime,
    "acceptingWork" | "forwardLine" | "phase" | "requestSteward"
  >;
  readonly selfScript: string;
  readonly version: string;
}

const refusalSchema = z.object({
  loads: z.array(loadEntrySchema),
  outside: z.record(z.string(), z.record(z.string(), z.string())).optional(),
});

function withSource(
  fp: Fingerprint,
  id: string,
  part?: WorkspacePrint
): Fingerprint {
  const sources = new Map(fp.sources);
  if (part === undefined) {
    sources.delete(id);
  } else {
    sources.set(id, part);
  }
  return fingerprintOf(fp.installation, sources);
}

function mergeOutside(
  watched: Fingerprint,
  outside?: Readonly<Record<string, Readonly<Record<string, string>>>>
): Fingerprint {
  if (outside === undefined) {
    return watching(watched, watched);
  }
  const sources = new Map(
    [...watched.sources].map(([id, part]) => {
      const extra = outside[id];
      return [
        id,
        extra
          ? {
              ...part,
              outside: new Map([...part.outside, ...Object.entries(extra)]),
            }
          : part,
      ];
    })
  );
  return fingerprintOf(watched.installation, sources);
}

const FAST_SKIP_SEGMENTS = new Set([
  ".cache",
  ".git",
  ".next",
  ".turbo",
  "build",
  "coverage",
  "dist",
  "node_modules",
]);

function isFastSkippedFilename(filename: string | Buffer | null): boolean {
  if (filename === null) {
    return false;
  }
  const text = typeof filename === "string" ? filename : filename.toString();
  if (text === "") {
    return false;
  }
  const normalized = text.replaceAll("\\", "/");
  for (const segment of normalized.split("/")) {
    if (FAST_SKIP_SEGMENTS.has(segment)) {
      return true;
    }
  }
  return false;
}

export class SourceWatcher {
  #coordinator!: SourceWatcherCoordinator;
  #current: Fingerprint;
  #debounceTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #digests = new FileDigests();
  readonly #dirtyRoots = new Set<string>();
  #epoch = 0;
  readonly #fsWatchers = new Map<string, FSWatcher>();
  readonly #ignored: ReadonlySet<string>;
  #installation = "";
  #installationAt = 0;
  readonly #opts: SourceWatcherOptions;
  readonly #pending = new Map<string, WorkspacePrint>();
  #pollTimer: ReturnType<typeof setInterval> | undefined;
  #polling: boolean;
  #refused: Fingerprint | undefined;
  #reloadsInFlight = 0;
  readonly #rootEventSeq = new Map<string, number>();
  #watchTriggerTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(opts: SourceWatcherOptions) {
    this.#opts = opts;
    this.#polling = false;
    this.#ignored = new Set(
      opts.ignoredRoots.flatMap((p) => {
        const resolved = resolvePath(p);
        try {
          return [resolved, realpathSync(resolved)];
        } catch {
          return [resolved];
        }
      })
    );
    this.#refreshInstallation();
    this.#current = fingerprintOf(this.#installation, new Map());
  }

  bind(coordinator: SourceWatcherCoordinator): void {
    this.#coordinator = coordinator;
  }

  snapshotHosted(records: readonly PrintTarget[]): void {
    this.#refreshInstallation();
    this.#current = fingerprintOf(
      this.#installation,
      new Map(records.map((r) => [r.id, this.#print(r)]))
    );
    this.#syncFsWatchers();
  }

  setWorkspace(id: string, source: PrintTarget | WorkspacePrint): void {
    const print = "files" in source ? source : this.#print(source);
    this.#current = withSource(this.#current, id, print);
    this.#syncFsWatchers();
  }

  beginPending(record: PrintTarget): void {
    this.#pending.set(record.id, this.#print(record));
  }

  endPending(id: string, commit: boolean): void {
    const print = this.#pending.get(id);
    this.#pending.delete(id);
    if (commit && print !== undefined) {
      this.#current = withSource(this.#current, id, print);
      this.#syncFsWatchers();
    }
  }

  forgetWorkspace(id: string): WorkspacePrint | undefined {
    const saved = this.#current.sources.get(id);
    this.#current = withSource(this.#current, id);
    this.#syncFsWatchers();
    return saved;
  }

  recordOutsideRead(id: string, file: string, readAt: number): void {
    const pending = this.#pending.get(id);
    if (pending !== undefined) {
      this.#pending.set(id, withRead(pending, file, readAt, this.#digests));
      return;
    }
    const part = this.#current.sources.get(id);
    if (part !== undefined) {
      const next = withRead(part, file, readAt, this.#digests);
      if (next !== part) {
        this.#current = withSource(this.#current, id, next);
      }
    }
  }

  outsideDigests(): Record<string, Readonly<Record<string, string>>> {
    return Object.fromEntries(
      [...this.#current.sources]
        .filter(([, part]) => part.outside.size > 0)
        .map(([id, part]) => [id, Object.fromEntries(part.outside)])
    );
  }

  start(): void {
    if (this.#pollTimer !== undefined || !this.#canWatch()) {
      return;
    }
    const intervalMs = this.#opts.pollMs ?? 5000;
    this.#pollTimer = setInterval(() => {
      this.#triggerPoll(this.#opts.pollMs === undefined);
    }, intervalMs);
    this.#pollTimer.unref();
    this.#syncFsWatchers();
  }

  stop(): void {
    this.#epoch += 1;
    clearInterval(this.#pollTimer);
    this.#pollTimer = undefined;
    clearTimeout(this.#debounceTimer);
    this.#debounceTimer = undefined;
    clearTimeout(this.#watchTriggerTimer);
    this.#watchTriggerTimer = undefined;
    for (const watcher of this.#fsWatchers.values()) {
      try {
        watcher.close();
      } catch {
        // Ignore close errors during teardown.
      }
    }
    this.#fsWatchers.clear();
    this.#dirtyRoots.clear();
    this.#rootEventSeq.clear();
  }

  #triggerPoll(onlyDirty: boolean): void {
    if (this.#polling) {
      return;
    }
    this.#polling = true;
    this.#pollWithMode(onlyDirty)
      .catch(() => undefined)
      .finally(() => {
        this.#polling = false;
      });
  }

  #scheduleFsPoll(): void {
    if (this.#watchTriggerTimer !== undefined || !this.#canWatch()) {
      return;
    }
    this.#watchTriggerTimer = setTimeout(() => {
      this.#watchTriggerTimer = undefined;
      this.#triggerPoll(true);
    }, 50);
    this.#watchTriggerTimer.unref();
  }

  #syncFsWatchers(): void {
    if (this.#pollTimer === undefined) {
      return;
    }
    const desired = new Set<string>();
    for (const part of this.#current.sources.values()) {
      desired.add(part.root);
    }
    for (const [root, watcher] of this.#fsWatchers) {
      if (!desired.has(root)) {
        try {
          watcher.close();
        } catch {
          // Ignore close errors.
        }
        this.#fsWatchers.delete(root);
        this.#dirtyRoots.delete(root);
        this.#rootEventSeq.delete(root);
      }
    }
    for (const root of desired) {
      if (this.#fsWatchers.has(root)) {
        continue;
      }
      try {
        const watcher = watchFs(
          root,
          { persistent: false, recursive: true },
          (_event, filename) => {
            if (isFastSkippedFilename(filename)) {
              return;
            }
            this.#markRootDirty(root);
            this.#scheduleFsPoll();
          }
        );
        watcher.on("error", () => {
          try {
            watcher.close();
          } catch {
            // Ignore close errors.
          }
          this.#fsWatchers.delete(root);
          this.#markRootDirty(root);
        });
        this.#fsWatchers.set(root, watcher);
        // Verify once after attaching in case a file changed during load before fs.watch started.
        this.#markRootDirty(root);
        this.#scheduleFsPoll();
      } catch {
        // Platform or filesystem does not support recursive fs.watch; fallback polling covers this root.
      }
    }
  }

  async requestReload(options: {
    readonly force?: boolean;
    readonly params?: unknown;
    readonly reason: string;
    readonly watched?: Fingerprint;
    readonly watchedSeq?: ReadonlyMap<string, number>;
  }): Promise<StewardReloadResult> {
    this.#reloadsInFlight += 1;
    try {
      const result = stewardReloadResultSchema.parse(
        await this.#opts.runtime.requestSteward(STEWARD_METHODS.reload, {
          ...(options.force === undefined ? {} : { force: options.force }),
          ...(options.params === undefined ? {} : { params: options.params }),
          reason: options.reason,
        })
      );
      if (!(result.ok || result.superseded)) {
        this.#recordRefusal(result, options.watched, options.watchedSeq);
      }
      return result;
    } finally {
      this.#reloadsInFlight -= 1;
    }
  }

  async pollOnce(): Promise<void> {
    await this.#pollWithMode(false);
  }

  async #pollWithMode(onlyDirty: boolean): Promise<void> {
    const epoch = this.#epoch;
    if (this.#paused()) {
      return;
    }
    const against = this.#refused
      ? watching(this.#current, this.#refused)
      : this.#current;
    const now = await this.#fingerprintNow(against, onlyDirty);
    if (
      this.#stale(epoch, now) ||
      this.#matchesRefused(now) ||
      this.#paused() ||
      epoch !== this.#epoch
    ) {
      return;
    }
    this.#debounceTimer = setTimeout(() => {
      this.#debounceTimer = undefined;
      if (epoch === this.#epoch) {
        this.#runDebounced(epoch).catch(() => undefined);
      }
    }, this.#opts.debounceMs ?? 500);
  }

  #canWatch(): boolean {
    return (
      this.#opts.runtime.acceptingWork && this.#opts.runtime.phase === "active"
    );
  }

  #refreshInstallation(): void {
    this.#installation = installationDigest(
      this.#opts.selfScript,
      this.#opts.version
    );
    this.#installationAt = Date.now();
  }

  #markRootDirty(root: string): void {
    this.#rootEventSeq.set(root, (this.#rootEventSeq.get(root) ?? 0) + 1);
    this.#dirtyRoots.add(root);
  }

  #recordRefusal(
    result: StewardReloadResult,
    watched?: Fingerprint,
    watchedSeq?: ReadonlyMap<string, number>
  ): void {
    const parsed = refusalSchema.safeParse(result.details);
    if (watched !== undefined) {
      this.#refused = mergeOutside(
        watched,
        parsed.success ? parsed.data.outside : undefined
      );
      if (watchedSeq !== undefined) {
        for (const part of this.#refused.sources.values()) {
          if (
            this.#fsWatchers.has(part.root) &&
            this.#rootEventSeq.get(part.root) === watchedSeq.get(part.root)
          ) {
            this.#dirtyRoots.delete(part.root);
          }
        }
      }
    }
    this.#coordinator.applyRefusedLoad(
      result.error ?? "the workspace did not load",
      parsed.success ? parsed.data.loads : undefined
    );
  }

  #print(record: PrintTarget, outside: Iterable<string> = []): WorkspacePrint {
    return printNow(record, outside, this.#digests, this.#ignored);
  }

  #paused(): boolean {
    return (
      !this.#canWatch() ||
      this.#reloadsInFlight > 0 ||
      this.#debounceTimer !== undefined
    );
  }

  #stale(epoch: number, fp: Fingerprint): boolean {
    return (
      epoch !== this.#epoch ||
      !this.#canWatch() ||
      fp.digest === this.#current.digest
    );
  }

  async #fingerprintNow(
    against?: Fingerprint,
    onlyDirty = false
  ): Promise<Fingerprint> {
    if (
      Date.now() - this.#installationAt >=
      (this.#opts.installationPollMs ?? 5000)
    ) {
      this.#refreshInstallation();
    }
    const records = await this.#coordinator.listHostedRecords();
    const sources = new Map<string, WorkspacePrint>();
    for (const r of records) {
      const outsideKeys = against?.sources.get(r.id)?.outside.keys() ?? [];
      const existing = this.#current.sources.get(r.id);
      const refused = this.#refused?.sources.get(r.id);
      const baseline = refused ?? existing;
      const canReuseTree =
        onlyDirty &&
        baseline !== undefined &&
        this.#fsWatchers.has(baseline.root) &&
        !this.#dirtyRoots.has(baseline.root);
      if (canReuseTree) {
        const read = new Map<string, string>();
        for (const file of outsideKeys) {
          read.set(file, this.#digests.of(file) ?? "missing");
        }
        sources.set(r.id, { ...baseline, outside: read });
      } else {
        const printed = this.#print(r, outsideKeys);
        if (
          this.#fsWatchers.has(printed.root) &&
          ((existing !== undefined && printed.tree === existing.tree) ||
            (refused !== undefined && printed.tree === refused.tree))
        ) {
          this.#dirtyRoots.delete(printed.root);
        }
        sources.set(r.id, printed);
      }
    }
    return fingerprintOf(this.#installation, sources);
  }

  #matchesRefused(now: Fingerprint): boolean {
    if (this.#refused === undefined) {
      return false;
    }
    const sources = new Map<string, WorkspacePrint>();
    for (const [id, part] of now.sources) {
      const refusedOutside = this.#refused.sources.get(id)?.outside;
      const outside = new Map<string, string>();
      if (refusedOutside !== undefined) {
        for (const file of refusedOutside.keys()) {
          const digest = part.outside.get(file);
          if (digest !== undefined) {
            outside.set(file, digest);
          }
        }
      }
      sources.set(id, { ...part, outside });
    }
    return (
      fingerprintOf(now.installation, sources).digest === this.#refused.digest
    );
  }

  async #runDebounced(epoch: number): Promise<void> {
    if (
      epoch !== this.#epoch ||
      !this.#canWatch() ||
      this.#reloadsInFlight > 0
    ) {
      return;
    }
    try {
      const against = this.#refused
        ? watching(this.#current, this.#refused)
        : this.#current;
      const watchedSeq = new Map(this.#rootEventSeq);
      const watched = await this.#fingerprintNow(against);
      if (
        this.#stale(epoch, watched) ||
        this.#matchesRefused(watched) ||
        epoch !== this.#epoch
      ) {
        return;
      }
      for (const [id, part] of watched.sources) {
        const before = this.#current.sources.get(id);
        if (
          before !== undefined &&
          fingerprintOf("", new Map([[id, before]])).digest !==
            fingerprintOf("", new Map([[id, part]])).digest
        ) {
          this.#coordinator.announceSourceChanged(id);
        }
      }
      await this.requestReload({
        reason: "a source or the installation changed",
        watched,
        watchedSeq,
      });
    } catch (error) {
      this.#opts.runtime.forwardLine(
        undefined,
        `reload failed: ${errorMessage(error)}`
      );
    }
  }
}
