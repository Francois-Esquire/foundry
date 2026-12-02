import { globToRegExp } from "@foundry/lib/glob";
import { canonicalizeJson } from "@foundry/lib/json";
import { z } from "zod";
import type { StepFn } from "~/lib/definitions";
import { isLockedNode } from "~/lib/definitions";
import type { HostBindings } from "~/lib/definitions/bindings";
import { activeRunSignal, writeRunLog } from "~/lib/definitions/context";
import { withinDurableContext } from "~/lib/durable";
import type { WorkspaceCatalogue } from "~/lib/managers/workspaces";
import type { Launch } from "~/lib/runs/launch";
import { launchTarget } from "~/lib/runs/launch";
import { current } from "~/lib/runs/scope";
import type {
  FailMonitorOptions,
  MonitorFailureStage,
  MonitorState,
  MonitorTransitionResult,
} from "~/lib/schedule/monitor-state";
import {
  completeMonitorPoll,
  failMonitor,
  isCancellationError,
  recordMonitorObservation,
  storedMonitorState,
} from "~/lib/schedule/monitor-state";
import type { TriggerStore } from "~/lib/schedule/store";
import { sha256HexSync } from "~/lib/shared/hash";
import { isRecord, jsonData, storableJson } from "~/lib/shared/json-data";
import type { Log } from "~/lib/shared/log";

export const monitorSpecSchema = z.discriminatedUnion("kind", [
  z.object({ glob: z.string().min(1), kind: z.literal("files") }),
  z.object({
    kind: z.literal("http"),
    strict: z
      .boolean()
      .optional()
      .describe(
        "When true, non-2xx HTTP statuses (other than 304) fail the poll without launching the target workflow; defaults to false (records the failure and still launches on response change)."
      ),
    url: z.string().url(),
  }),
]);

export type MonitorSpec = Readonly<z.infer<typeof monitorSpecSchema>>;

interface FileEntry {
  readonly checksum: string;
  readonly path: string;
}

export interface FileChange {
  readonly added: readonly FileEntry[];
  readonly kind: "files";
  readonly modified: readonly FileEntry[];
  readonly removed: readonly FileEntry[];
}

export interface HttpChange {
  readonly current: unknown;
  readonly kind: "http";
  readonly previous: unknown;
  readonly status: number;
}

export type Change = FileChange | HttpChange;

export type MonitorInput = Record<string, never>;

export interface MonitorContext {
  readonly change: Change;
  readonly files?: FileChange;
  readonly response?: Response;
}

export type MonitorHandler = (context: MonitorContext) => unknown;

export type MonitorResponse = (
  context: MonitorContext
) => Launch | undefined | Promise<Launch | undefined>;

export interface Detection {
  readonly changed: boolean;
  readonly launch?: Launch;
}

export function describeMonitor(spec: MonitorSpec): string {
  return spec.kind === "files" ? `files ${spec.glob}` : `http ${spec.url}`;
}

function sha256(text: string | Uint8Array): string {
  return sha256HexSync(text);
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface MonitorHost extends HostBindings {
  readonly root: string;
}

type MonitorRequestInit = Omit<RequestInit, "signal">;

export type MonitorRequest =
  | MonitorRequestInit
  | (() => MonitorRequestInit | Promise<MonitorRequestInit>);

export interface DetectorOptions {
  readonly fetch?: Fetch;
  readonly host?: () => MonitorHost;
  readonly log?: Log;
  readonly request?: MonitorRequest;
  readonly signal?: AbortSignal;
  readonly strict?: boolean;
}

interface Observation {
  readonly change: Change | undefined;
  readonly httpError?: Error;
  readonly response?: Response;
  readonly state: Record<string, unknown>;
}

class MonitorTick {
  readonly expectedObserved: MonitorState["observed"];
  readonly host: MonitorHost;
  readonly kept: MonitorState | undefined;
  readonly key: string;
  readonly log: Log | undefined;
  readonly signal: AbortSignal | undefined;
  readonly triggers: TriggerStore;

  constructor(
    key: string,
    host: MonitorHost,
    triggers: TriggerStore,
    kept: MonitorState | undefined,
    signal: AbortSignal | undefined,
    log: Log | undefined
  ) {
    this.key = key;
    this.host = host;
    this.triggers = triggers;
    this.kept = kept;
    this.expectedObserved = kept?.observed ?? {};
    this.signal = signal;
    this.log = log;
  }

  checkAborted(): void {
    this.signal?.throwIfAborted();
  }

  warnStorage(saving: unknown): void {
    writeRunLog(
      "warn",
      `[monitor] ${this.key} failure was not kept: ${String(saving)}`,
      this.log
    );
  }

  fail(
    stage: MonitorFailureStage,
    error: unknown,
    options: Omit<FailMonitorOptions, "onStorageError" | "signal"> = {}
  ): Promise<MonitorTransitionResult | undefined> {
    return failMonitor(this.triggers, this.key, stage, error, {
      ...options,
      onStorageError: (saving) => this.warnStorage(saving),
      signal: this.signal,
    });
  }

  async failAndThrow(
    stage: MonitorFailureStage,
    error: unknown,
    options: Omit<FailMonitorOptions, "onStorageError" | "signal"> = {}
  ): Promise<never> {
    this.checkAborted();
    await this.fail(stage, error, options);
    throw error;
  }
}

function hostOf(key: string, options: DetectorOptions): MonitorHost {
  const given = options.host?.();
  if (given) {
    return given;
  }
  const store = current.getStore();
  if (!store?.scope.host) {
    throw new Error(
      `monitor "${key}" needs a host; it is not running in a step`
    );
  }
  return { ...store.scope.host, root: store.scope.cwd };
}

export function handlerResponse(
  key: string,
  handler: MonitorHandler
): MonitorResponse {
  return async (context) => {
    const handled = await withinDurableContext(["monitor", key], () =>
      handler(context)
    );
    return isLockedNode(handled)
      ? launchTarget(handled, `monitor "${key}"`)
      : undefined;
  };
}

function triggersOf(key: string, host: MonitorHost): TriggerStore {
  if (!host.triggers) {
    throw new Error(`monitor "${key}" needs a host with a trigger store`);
  }
  return host.triggers;
}

function observer(
  key: string,
  spec: MonitorSpec,
  host: MonitorHost,
  options: DetectorOptions
): (previous: unknown, signal?: AbortSignal) => Promise<Observation> {
  switch (spec.kind) {
    case "files": {
      const { catalogue } = host;
      if (!catalogue) {
        throw new Error(
          `monitor "${key}" needs a host with a workspace catalogue`
        );
      }
      return (previous) => observeFiles(catalogue, host.root, spec, previous);
    }
    case "http":
      return (previous, signal) => observeHttp(spec, previous, options, signal);
    default:
      throw new Error(`unknown monitor ${String(spec satisfies never)}`);
  }
}

function pollSignal(
  explicit: AbortSignal | undefined
): AbortSignal | undefined {
  const runSignal = activeRunSignal();
  if (explicit && runSignal) {
    return AbortSignal.any([explicit, runSignal]);
  }
  return explicit ?? runSignal ?? undefined;
}

async function pollObservation(
  tick: MonitorTick,
  spec: MonitorSpec,
  options: DetectorOptions
): Promise<Observation> {
  try {
    const observe = observer(tick.key, spec, tick.host, options);
    return await observe(tick.kept?.observed, tick.signal);
  } catch (error) {
    return await tick.failAndThrow("poll", error);
  }
}

async function storableObserved(
  tick: MonitorTick,
  raw: Record<string, unknown>
): Promise<MonitorState["observed"]> {
  try {
    return storedMonitorState(tick.key, { observed: raw }).observed;
  } catch (error) {
    return await tick.failAndThrow("poll", error);
  }
}

async function invokeHandler(
  tick: MonitorTick,
  respond: MonitorResponse,
  observed: Observation & { readonly change: Change }
): Promise<Launch | undefined> {
  try {
    return await respond({
      change: observed.change,
      ...(observed.change.kind === "files" ? { files: observed.change } : {}),
      ...(observed.response === undefined
        ? {}
        : { response: observed.response }),
    });
  } catch (error) {
    return await tick.failAndThrow("handler", error);
  }
}

async function storableLaunch(
  tick: MonitorTick,
  seen: MonitorState["observed"],
  launch: Launch | undefined
): Promise<Launch | undefined> {
  if (launch === undefined) {
    return undefined;
  }
  try {
    return storedMonitorState(tick.key, {
      observed: seen,
      pending: launch,
    }).pending;
  } catch (error) {
    return await tick.failAndThrow("launch", error, {
      expectedObserved: tick.expectedObserved,
      observed: seen,
    });
  }
}

async function saveFailedHttpObservation(
  tick: MonitorTick,
  seen: MonitorState["observed"],
  storedLaunch: Launch | undefined,
  httpError: Error
): Promise<never> {
  let saved: MonitorTransitionResult | undefined;
  try {
    saved = await recordMonitorObservation(tick.triggers, tick.key, {
      expectedObserved: tick.expectedObserved,
      observed: seen,
      ...(storedLaunch === undefined ? {} : { pending: storedLaunch }),
    });
  } catch (saving) {
    tick.warnStorage(saving);
  }
  if (saved?.applied && storedLaunch !== undefined) {
    try {
      await tick.host.acceptLaunch(tick.key, storedLaunch, tick.signal);
    } catch (launchError) {
      if (isCancellationError(launchError, tick.signal)) {
        throw launchError;
      }
    }
  }
  throw httpError;
}

async function saveDetection(
  tick: MonitorTick,
  seen: MonitorState["observed"],
  launch: Launch | undefined,
  httpError: Error | undefined
): Promise<Detection> {
  const storedLaunch = await storableLaunch(tick, seen, launch);
  if (httpError !== undefined) {
    return await saveFailedHttpObservation(tick, seen, storedLaunch, httpError);
  }
  const saved = await completeMonitorPoll(tick.triggers, tick.key, {
    expectedObserved: tick.expectedObserved,
    observed: seen,
    ...(storedLaunch === undefined ? {} : { pending: storedLaunch }),
  });
  if (!saved.applied) {
    return { changed: false };
  }
  if (storedLaunch !== undefined) {
    await tick.host.acceptLaunch(tick.key, storedLaunch, tick.signal);
    return { changed: true, launch: storedLaunch };
  }
  return { changed: true };
}

export function detector(
  key: string,
  spec: MonitorSpec,
  respond: MonitorResponse,
  options: DetectorOptions = {}
): StepFn<MonitorInput, Detection> {
  return async () => {
    const signal = pollSignal(options.signal);
    signal?.throwIfAborted();
    const host = hostOf(key, options);
    const triggers = triggersOf(key, host);
    const kept = await triggers.monitorState(key);
    const tick = new MonitorTick(
      key,
      host,
      triggers,
      kept,
      signal,
      options.log
    );
    tick.checkAborted();
    if (kept?.pending) {
      await host.acceptLaunch(key, kept.pending, signal);
      return { changed: true, launch: kept.pending };
    }
    const observed = await pollObservation(tick, spec, options);
    tick.checkAborted();
    if (observed.httpError !== undefined) {
      await tick.fail("poll", observed.httpError);
    }
    if (observed.change === undefined) {
      if (observed.httpError !== undefined) {
        throw observed.httpError;
      }
      await completeMonitorPoll(triggers, key, {
        expectedObserved: tick.expectedObserved,
      });
      return { changed: false };
    }
    const seen = await storableObserved(tick, observed.state);
    const launch = await invokeHandler(tick, respond, {
      ...observed,
      change: observed.change,
    });
    tick.checkAborted();
    return await saveDetection(tick, seen, launch, observed.httpError);
  };
}

function storedFiles(state: unknown): Map<string, string> {
  const files = isRecord(state) && isRecord(state.files) ? state.files : {};
  return new Map(
    Object.entries(files).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string"
    )
  );
}

async function observeFiles(
  catalogue: WorkspaceCatalogue,
  root: string,
  spec: { readonly glob: string },
  previous: unknown
): Promise<Observation> {
  const workspace = await catalogue.load({ path: root });
  const { entries } = await workspace.refresh();
  const pattern = globToRegExp(spec.glob);
  const found = new Map(
    entries
      .filter((entry) => entry.type === "file")
      .filter((entry) => pattern.test(entry.path))
      .map((entry) => [entry.path, entry.digest])
  );
  const last = storedFiles(previous);

  const added: FileEntry[] = [];
  const modified: FileEntry[] = [];
  for (const [path, checksum] of found) {
    const seen = last.get(path);
    if (seen === undefined) {
      added.push({ checksum, path });
    } else if (seen !== checksum) {
      modified.push({ checksum, path });
    }
  }
  const removed = [...last]
    .filter(([path]) => !found.has(path))
    .map(([path, checksum]) => ({ checksum, path }));

  const moved = added.length + modified.length + removed.length > 0;
  return {
    change: moved ? { added, kind: "files", modified, removed } : undefined,
    state: { files: Object.fromEntries(found) },
  };
}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const TEXTUAL =
  /^(text\/|application\/(json|xml|javascript)|[^;]*\+(json|xml))/i;

function isTextual(contentType: string | null): boolean {
  return contentType === null || TEXTUAL.test(contentType);
}

function bodyOf(bytes: Uint8Array, contentType: string | null): unknown {
  if (!isTextual(contentType)) {
    return { bytes: bytes.byteLength, contentType };
  }
  const text = new TextDecoder().decode(bytes);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function httpErrorOf(url: string, response: Response): Error {
  if (response.status === 401 || response.status === 403) {
    return new Error(
      `HTTP ${String(response.status)} from ${url}; check the credentials its request sends`
    );
  }
  const reason = response.statusText ? ` ${response.statusText}` : "";
  return new Error(`HTTP ${String(response.status)}${reason} from ${url}`);
}

async function observeHttp(
  spec: { readonly strict?: boolean; readonly url: string },
  previous: unknown,
  options: DetectorOptions,
  signal?: AbortSignal
): Promise<Observation> {
  const { request } = options;
  const init = typeof request === "function" ? await request() : request;
  const response = await (options.fetch ?? fetch)(spec.url, {
    ...init,
    signal,
  });
  if (response.status === 304) {
    await response.body?.cancel().catch(() => undefined);
    return {
      change: undefined,
      state: isRecord(previous) ? previous : {},
    };
  }
  const httpError = response.ok ? undefined : httpErrorOf(spec.url, response);
  const strict = options.strict ?? spec.strict ?? false;
  if (httpError !== undefined && strict) {
    await response.body?.cancel().catch(() => undefined);
    throw httpError;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const contentType = response.headers.get("content-type");
  const body = storableJson(
    "the response body",
    jsonData(bodyOf(bytes, contentType))
  );
  const digest = isTextual(contentType)
    ? sha256(canonicalizeJson(jsonData(body)))
    : sha256(bytes);
  const hash = response.ok
    ? digest
    : sha256(`${String(response.status)}\0${digest}`);
  const last = isRecord(previous) ? previous : undefined;
  return {
    change:
      last?.hash === hash
        ? undefined
        : {
            current: body,
            kind: "http",
            previous: last?.current,
            status: response.status,
          },
    ...(httpError === undefined ? {} : { httpError }),
    response: replay(response, bytes),
    state: { current: body, hash },
  };
}

function replay(response: Response, bytes: Uint8Array): Response {
  const copy = new Response(
    NULL_BODY_STATUSES.has(response.status) ? null : bytes,
    {
      headers: response.headers,
      status: response.status,
      statusText: response.statusText,
    }
  );
  Object.defineProperties(copy, {
    redirected: { value: response.redirected },
    url: { value: response.url },
  });
  return copy;
}
