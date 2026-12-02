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
import type { MonitorState } from "~/lib/schedule/monitor-state";
import {
  completeMonitorPoll,
  failMonitor,
  isCancellationError,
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

function storageWarning(key: string, log?: Log): (saving: unknown) => void {
  return (saving) => {
    writeRunLog(
      "warn",
      `[monitor] ${key} failure was not kept: ${String(saving)}`,
      log
    );
  };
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
    await failMonitor(triggers, key, "poll", error, {
      onStorageError: storageWarning(key, options.log),
      signal,
    });
    throw error;
  }
}

async function settleUnchanged(
  triggers: TriggerStore,
  key: string,
  kept: MonitorState | undefined,
  httpError: Error | undefined,
  log: Log | undefined,
  signal: AbortSignal | undefined
): Promise<Detection> {
  if (httpError !== undefined) {
    await failMonitor(triggers, key, "poll", httpError, {
      onStorageError: storageWarning(key, log),
      signal,
    });
    throw httpError;
  }
  await completeMonitorPoll(triggers, key, {
    expectedObserved: kept?.observed ?? {},
  });
  return { changed: false };
}

async function invokeHandler(
  respond: MonitorResponse,
  observed: Observation & { readonly change: Change },
  triggers: TriggerStore,
  key: string,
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
    await failMonitor(triggers, key, "handler", error, {
      onStorageError: storageWarning(key, options.log),
      signal,
    });
    throw error;
  }
}

async function acceptPendingIfHosted(
  host: MonitorHost,
  key: string,
  launch: Launch,
  signal: AbortSignal | undefined
): Promise<void> {
  if (host.acceptLaunch !== undefined) {
    await host.acceptLaunch(key, launch, signal);
  }
}

async function saveDetection(
  host: MonitorHost,
  triggers: TriggerStore,
  key: string,
  kept: MonitorState | undefined,
  seen: MonitorState["observed"],
  launch: Launch | undefined,
  httpError: Error | undefined,
  signal: AbortSignal | undefined
): Promise<Detection> {
  const expectedObserved = kept?.observed ?? {};
  let storedLaunch: Launch | undefined;
  if (launch !== undefined) {
    try {
      storedLaunch = storedMonitorState(key, {
        observed: seen,
        pending: launch,
      }).pending;
    } catch (error) {
      await failMonitor(triggers, key, "launch", error, {
        expectedObserved,
        observed: seen,
        signal,
      });
      throw error;
    }
  }
  if (httpError !== undefined) {
    const saved = await failMonitor(triggers, key, "poll", httpError, {
      expectedObserved,
      observed: seen,
      ...(storedLaunch === undefined ? {} : { pending: storedLaunch }),
      signal,
    });
    if (saved?.applied && storedLaunch !== undefined) {
      try {
        await acceptPendingIfHosted(host, key, storedLaunch, signal);
      } catch (launchError) {
        if (isCancellationError(launchError, signal)) {
          throw launchError;
        }
      }
    }
    throw httpError;
  }
  const saved = await completeMonitorPoll(triggers, key, {
    expectedObserved,
    observed: seen,
    ...(storedLaunch === undefined ? {} : { pending: storedLaunch }),
  });
  if (!saved.applied) {
    return { changed: false };
  }
  if (storedLaunch !== undefined) {
    await acceptPendingIfHosted(host, key, storedLaunch, signal);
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
    signal?.throwIfAborted();
    if (kept?.pending) {
      await acceptPendingIfHosted(host, key, kept.pending, signal);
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
        options.log,
        signal
      );
    }
    let seen: MonitorState["observed"];
    try {
      seen = storedMonitorState(key, { observed: observed.state }).observed;
    } catch (error) {
      await failMonitor(triggers, key, "poll", error, {
        onStorageError: storageWarning(key, options.log),
        signal,
      });
      throw error;
    }
    const launch = await invokeHandler(
      respond,
      { ...observed, change: observed.change },
      triggers,
      key,
      options,
      signal
    );
    signal?.throwIfAborted();
    return await saveDetection(
      host,
      triggers,
      key,
      kept,
      seen,
      launch,
      observed.httpError,
      signal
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
