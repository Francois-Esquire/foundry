import { globToRegExp } from "@foundry/lib/glob";
import { canonicalizeJson } from "@foundry/lib/json";
import { isSuspendSignal } from "@foundry/workflows/executable";
import { z } from "zod";
import type { AnyDefinition, BoundDefinition, StepFn } from "~/lib/definitions";
import type { HostBindings } from "~/lib/definitions/bindings";
import { activeRunSignal, writeRunLog } from "~/lib/definitions/context";
import { withinDurableContext } from "~/lib/durable";
import type { WorkspaceCatalogue } from "~/lib/managers/workspaces";
import type { Launch } from "~/lib/runs/launch";
import { isLaunch, isLaunchTarget, launchTarget } from "~/lib/runs/launch";
import { current } from "~/lib/runs/scope";
import type {
  MonitorFailure,
  MonitorFailureStage,
  MonitorState,
  TriggerStore,
} from "~/lib/schedule/store";
import { storedMonitorState } from "~/lib/schedule/store";
import { sha256HexSync } from "~/lib/shared/hash";
import { isRecord, jsonData, storableJson } from "~/lib/shared/json-data";
import type { Log } from "~/lib/shared/log";

export const monitorSpecSchema = z.discriminatedUnion("kind", [
  z.object({ glob: z.string().min(1), kind: z.literal("files") }),
  z.object({ kind: z.literal("http"), url: z.string().url() }),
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

export type MonitorTarget = AnyDefinition | BoundDefinition;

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

const DEFAULT_HANDLER_RETRIES = 3;

export interface DetectorOptions {
  readonly fetch?: Fetch;
  readonly host?: () => MonitorHost;
  readonly log?: Log;
  readonly request?: MonitorRequest;
  readonly retries?: number;
  readonly signal?: AbortSignal;
  readonly strict?: boolean;
}

interface Observation {
  readonly change: Change | undefined;
  readonly failure?: Error;
  readonly response?: () => Response;
  readonly state: Record<string, unknown>;
}

function handlerRetries(retries: number | undefined): number {
  if (retries === undefined) {
    return DEFAULT_HANDLER_RETRIES;
  }
  if (!Number.isInteger(retries) || retries < 0) {
    throw new RangeError("monitor retries must be a non-negative integer");
  }
  return retries;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name;
  }
  return String(error);
}

function nextMonitorFailure(
  previous: MonitorFailure | undefined,
  stage: MonitorFailureStage,
  error: unknown
): MonitorFailure {
  const continuing = previous?.stage === stage ? previous : undefined;
  return {
    count: (continuing?.count ?? 0) + 1,
    error: errorMessage(error),
    since: continuing?.since ?? new Date().toISOString(),
    stage,
  };
}

export async function recordMonitorFailure(
  triggers: TriggerStore,
  key: string,
  stage: MonitorFailureStage,
  error: unknown
): Promise<void> {
  const kept = await triggers.monitorState(key);
  await triggers.saveMonitorFailure(
    key,
    nextMonitorFailure(kept?.failure, stage, error)
  );
}

function hostOf(key: string, options: DetectorOptions): MonitorHost {
  const given = options.host?.();
  if (given) {
    return given;
  }
  const store = current.getStore();
  if (!store) {
    throw new Error(
      `monitor "${key}" needs a host; it is not running in a step`
    );
  }
  return { ...store.scope.host, root: store.scope.cwd };
}

class HandlerLaunchError extends TypeError {
  constructor(key: string) {
    super(
      `monitor "${key}": a handler cannot return or await a step or workflow; pass it to .do(...) directly, or launch it from the handler with run.enqueue(...) (run.invoke(...) runs it inline)`
    );
  }
}

function handle(
  key: string,
  handler: MonitorHandler,
  context: MonitorContext
): Promise<unknown> {
  const store = current.getStore();
  const guarded = async () => await handler(context);
  if (store === undefined) {
    return guarded();
  }
  return current.run(
    {
      ...store,
      get cwd() {
        return store.cwd;
      },
      onAwaitStep: () => {
        throw new HandlerLaunchError(key);
      },
    },
    guarded
  );
}

export function handlerResponse(
  key: string,
  handler: MonitorHandler | MonitorTarget | Launch
): MonitorResponse {
  if (typeof handler !== "function") {
    if (!(isLaunchTarget(handler) || isLaunch(handler))) {
      throw new TypeError(
        `monitor "${key}": expected a step, a workflow, or a handler`
      );
    }
    const launch = isLaunchTarget(handler)
      ? launchTarget(handler, `monitor "${key}"`)
      : handler;
    return () => launch;
  }
  return async (context) => {
    const handled = await withinDurableContext(["monitor", key], () =>
      handle(key, handler, context)
    );
    if (isLaunchTarget(handled)) {
      throw new HandlerLaunchError(key);
    }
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

function pollSignal(options: DetectorOptions): AbortSignal | undefined {
  const runSignal = activeRunSignal();
  if (options.signal && runSignal) {
    return AbortSignal.any([options.signal, runSignal]);
  }
  return options.signal ?? runSignal ?? undefined;
}

/**
 * Failure stage precedence and clearing rules:
 * - `"poll"`: recorded when polling fails, unless an unrecovered `"handler"`
 *   failure is already active (so transient poll errors or repeated non-strict
 *   bad statuses do not mask a failed handler). Cleared by any clean poll.
 * - `"handler"`: recorded when the handler exhausts retries or returns an
 *   unstorable launch. Cleared only when a later change's handler succeeds
 *   (clearing completely on a clean poll, or transitioning to `"poll"` on a
 *   non-strict bad-status poll).
 * - `"launch"`: recorded when starting a pending launch fails. Cleared when a
 *   launch succeeds (`clearMonitorFailure(key, "launch")`) or a later change
 *   completes cleanly.
 */
function nextPollFailure(
  previous: MonitorFailure | undefined,
  error: unknown
): MonitorFailure | undefined {
  if (previous?.stage === "handler") {
    return undefined;
  }
  return nextMonitorFailure(previous, "poll", error);
}

async function failPoll(
  triggers: TriggerStore,
  key: string,
  kept: MonitorState | undefined,
  error: unknown,
  log?: Log
): Promise<never> {
  writeRunLog("info", `[monitor] ${key} poll failed: ${String(error)}`, log);
  const failure = nextPollFailure(kept?.failure, error);
  if (failure !== undefined) {
    await triggers.saveMonitorFailure(key, failure);
  }
  throw error;
}

async function runHandler(
  respond: MonitorResponse,
  observed: Observation,
  signal: AbortSignal | undefined,
  retries: number,
  onError: (error: unknown) => Promise<void>
): Promise<Launch | undefined> {
  const { change, response } = observed;
  if (change === undefined) {
    return undefined;
  }
  const counters = current.getStore()?.frame.counters ?? new Map();
  const claimed = [...counters];
  for (let attempt = 0; ; attempt += 1) {
    counters.clear();
    for (const [kind, count] of claimed) {
      counters.set(kind, count);
    }
    try {
      return await respond({
        change,
        ...(change.kind === "files" ? { files: change } : {}),
        ...(response === undefined ? {} : { response: response() }),
      });
    } catch (error) {
      if (isSuspendSignal(error)) {
        throw error;
      }
      signal?.throwIfAborted();
      if (attempt >= retries || error instanceof HandlerLaunchError) {
        await onError(error);
        throw error;
      }
    }
  }
}

async function persistDetection(
  triggers: TriggerStore,
  key: string,
  kept: MonitorState | undefined,
  seen: Readonly<Record<string, unknown>>,
  launch: Launch | undefined,
  failure: Error | undefined,
  log?: Log
): Promise<Detection> {
  const pollFailure =
    failure === undefined
      ? undefined
      : nextMonitorFailure(kept?.failure, "poll", failure);
  let state: MonitorState;
  try {
    state = storedMonitorState(key, {
      ...(pollFailure === undefined ? {} : { failure: pollFailure }),
      observed: seen,
      ...(launch === undefined ? {} : { pending: launch }),
    });
  } catch (error) {
    await triggers.saveMonitorState(key, {
      failure: nextMonitorFailure(kept?.failure, "handler", error),
      observed: seen,
    });
    throw error;
  }
  await triggers.saveMonitorState(key, state);
  if (failure !== undefined) {
    writeRunLog(
      "info",
      `[monitor] ${key} poll failed: ${String(failure)}`,
      log
    );
    throw failure;
  }
  return state.pending === undefined
    ? { changed: true }
    : { changed: true, launch: state.pending };
}

export function detector(
  key: string,
  spec: MonitorSpec,
  respond: MonitorResponse,
  options: DetectorOptions = {}
): StepFn<MonitorInput, Detection> {
  const retries = handlerRetries(options.retries);
  return async () => {
    const signal = pollSignal(options);
    signal?.throwIfAborted();
    const host = hostOf(key, options);
    const triggers = triggersOf(key, host);
    const kept = await triggers.monitorState(key);
    signal?.throwIfAborted();
    if (kept?.pending) {
      return { changed: true, launch: kept.pending };
    }
    const previous = kept?.observed;
    const observe = observer(key, spec, host, options);
    let observed: Observation;
    try {
      observed = await observe(previous, signal);
    } catch (error) {
      if (isSuspendSignal(error)) {
        throw error;
      }
      signal?.throwIfAborted();
      return await failPoll(triggers, key, kept, error, options.log);
    }
    signal?.throwIfAborted();
    if (observed.change === undefined) {
      if (observed.failure !== undefined) {
        return await failPoll(
          triggers,
          key,
          kept,
          observed.failure,
          options.log
        );
      }
      if (kept?.failure?.stage === "poll") {
        await triggers.clearMonitorFailure(key, "poll");
      }
      return { changed: false };
    }
    const { observed: seen } = storedMonitorState(key, {
      observed: observed.state,
    });
    const launch = await runHandler(
      respond,
      observed,
      signal,
      retries,
      (error) =>
        triggers.saveMonitorState(key, {
          failure: nextMonitorFailure(kept?.failure, "handler", error),
          observed: seen,
        })
    );
    signal?.throwIfAborted();
    return await persistDetection(
      triggers,
      key,
      kept,
      seen,
      launch,
      observed.failure,
      options.log
    );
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

function httpStatusError(response: Response, url: string): Error {
  const status = response.statusText
    ? `${String(response.status)} ${response.statusText}`
    : String(response.status);
  return new Error(`HTTP ${status} from ${url}`);
}

async function observeHttp(
  spec: { readonly url: string },
  previous: unknown,
  options: DetectorOptions,
  signal?: AbortSignal
): Promise<Observation> {
  const { request } = options;
  const init = typeof request === "function" ? await request() : request;
  const response = await (options.fetch ?? fetch)(spec.url, {
    redirect: "follow",
    ...init,
    signal,
  });
  if (response.status === 304) {
    return {
      change: undefined,
      state: isRecord(previous) ? previous : {},
    };
  }
  const failure =
    response.status >= 200 && response.status < 400
      ? undefined
      : httpStatusError(response, spec.url);
  if (failure !== undefined && options.strict) {
    await response.body?.cancel().catch(() => undefined);
    throw failure;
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
    ...(failure === undefined ? {} : { failure }),
    response: () => replay(response, bytes),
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
