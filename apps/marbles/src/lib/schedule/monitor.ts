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
  MonitorFailureStage,
  MonitorState,
  TriggerStore,
} from "~/lib/schedule/store";
import { nextMonitorFailure, storedMonitorState } from "~/lib/schedule/store";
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
  readonly runOnHttpError?: boolean;
  readonly signal?: AbortSignal;
}

interface Observation {
  readonly change: Change | undefined;
  readonly httpError?: Error;
  readonly response?: Response;
  readonly state: Record<string, unknown>;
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

export async function recordMonitorFailure(
  triggers: TriggerStore,
  key: string,
  stage: MonitorFailureStage,
  error: unknown,
  at?: string
): Promise<void> {
  const kept = await triggers.monitorState(key);
  await triggers.saveMonitorState(key, {
    failure: nextMonitorFailure(kept?.failure, stage, error, at),
    observed: kept?.observed ?? {},
    ...(kept?.pending === undefined ? {} : { pending: kept.pending }),
  });
}

async function keepFailure(
  triggers: TriggerStore,
  key: string,
  kept: MonitorState | undefined,
  stage: MonitorFailureStage,
  error: unknown,
  log?: Log
): Promise<void> {
  try {
    await triggers.saveMonitorState(key, {
      failure: nextMonitorFailure(kept?.failure, stage, error),
      observed: kept?.observed ?? {},
      ...(kept?.pending === undefined ? {} : { pending: kept.pending }),
    });
  } catch (saving) {
    writeRunLog(
      "warn",
      `[monitor] ${key} failure was not kept: ${String(saving)}`,
      log
    );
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
  key: string,
  spec: MonitorSpec,
  host: MonitorHost,
  triggers: TriggerStore,
  kept: MonitorState | undefined,
  options: DetectorOptions,
  signal: AbortSignal | undefined
): Promise<Observation> {
  try {
    const observe = observer(key, spec, host, options);
    return await observe(kept?.observed, signal);
  } catch (error) {
    signal?.throwIfAborted();
    await keepFailure(triggers, key, kept, "poll", error, options.log);
    throw error;
  }
}

async function settleUnchanged(
  triggers: TriggerStore,
  key: string,
  kept: MonitorState | undefined,
  httpError: Error | undefined,
  log: Log | undefined
): Promise<Detection> {
  if (httpError !== undefined) {
    await keepFailure(triggers, key, kept, "poll", httpError, log);
    throw httpError;
  }
  if (kept?.failure !== undefined) {
    await triggers.saveMonitorState(key, { observed: kept.observed });
  }
  return { changed: false };
}

async function invokeHandler(
  respond: MonitorResponse,
  observed: Observation & { readonly change: Change },
  triggers: TriggerStore,
  key: string,
  kept: MonitorState | undefined,
  options: DetectorOptions,
  signal: AbortSignal | undefined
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
    signal?.throwIfAborted();
    await keepFailure(triggers, key, kept, "handler", error, options.log);
    throw error;
  }
}

async function saveDetection(
  triggers: TriggerStore,
  key: string,
  kept: MonitorState | undefined,
  seen: MonitorState["observed"],
  launch: Launch | undefined,
  httpError: Error | undefined
): Promise<Detection> {
  const failure =
    httpError === undefined
      ? undefined
      : nextMonitorFailure(kept?.failure, "poll", httpError);
  let state: MonitorState;
  try {
    state = storedMonitorState(key, {
      ...(failure === undefined ? {} : { failure }),
      observed: seen,
      ...(launch === undefined ? {} : { pending: launch }),
    });
  } catch (error) {
    await triggers.saveMonitorState(key, {
      failure: nextMonitorFailure(kept?.failure, "launch", error),
      observed: seen,
    });
    throw error;
  }
  await triggers.saveMonitorState(key, state);
  if (httpError !== undefined) {
    throw httpError;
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
  return async () => {
    const signal = pollSignal(options.signal);
    signal?.throwIfAborted();
    const host = hostOf(key, options);
    const triggers = triggersOf(key, host);
    const kept = await triggers.monitorState(key);
    signal?.throwIfAborted();
    if (kept?.pending) {
      return { changed: true, launch: kept.pending };
    }
    const observed = await pollObservation(
      key,
      spec,
      host,
      triggers,
      kept,
      options,
      signal
    );
    signal?.throwIfAborted();
    if (observed.change === undefined) {
      return await settleUnchanged(
        triggers,
        key,
        kept,
        observed.httpError,
        options.log
      );
    }
    let seen: MonitorState["observed"];
    try {
      seen = storedMonitorState(key, { observed: observed.state }).observed;
    } catch (error) {
      await keepFailure(triggers, key, kept, "poll", error, options.log);
      throw error;
    }
    const launch = await invokeHandler(
      respond,
      { ...observed, change: observed.change },
      triggers,
      key,
      kept,
      options,
      signal
    );
    signal?.throwIfAborted();
    return await saveDetection(
      triggers,
      key,
      kept,
      seen,
      launch,
      observed.httpError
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
  spec: { readonly url: string },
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
  const httpError = response.ok ? undefined : httpErrorOf(spec.url, response);
  if (httpError !== undefined && !options.runOnHttpError) {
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
