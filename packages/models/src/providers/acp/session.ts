import {
  RUNTIME_MODES,
  type RuntimeMode,
  SessionExpiredError,
} from "@foundry/core/agents";
import type { CliProcess } from "../harness/cli-process";
import {
  JsonRpcError,
  type JsonRpcId,
  JsonRpcTimeoutError,
} from "../harness/json-rpc";
import { nonEmpty, record } from "../harness/payload";
import {
  AcpConnection,
  isAcpSessionNotFoundError,
  parseAcpCapabilities,
} from "./rpc";
import type {
  AcpClientInfo,
  AcpConfigOptionValue,
  AcpDriverOptions,
  AcpMcpServerDescriptor,
  AcpProtocolCapabilities,
  AcpSessionMetaContext,
} from "./types";

const DEFAULT_PROTOCOL_VERSION = 1;
export const DEFAULT_INITIALIZE_TIMEOUT_MS = 30_000;
const DEFAULT_CLIENT_INFO: AcpClientInfo = {
  name: "foundry",
  title: "Foundry",
  version: "0.1.0",
};

const METHOD_NOT_FOUND_CODE = -32_601;
const MAX_QUIET_WINDOW_MS = 5000;

export interface AcpSelectOption {
  readonly description?: string;
  readonly name: string;
  readonly value: string;
}

export function clampQuietWindowMs(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.min(Math.floor(value), MAX_QUIET_WINDOW_MS)
    : 0;
}

export function flattenAcpSelectOptions(
  rawOptions: unknown
): readonly AcpSelectOption[] {
  if (!Array.isArray(rawOptions)) {
    return [];
  }
  const result: AcpSelectOption[] = [];
  for (const entry of rawOptions) {
    const item = record(entry);
    const value = nonEmpty(item.value);
    if (value !== undefined) {
      const description = nonEmpty(item.description);
      result.push({
        ...(description === undefined ? {} : { description }),
        name: nonEmpty(item.name) ?? value,
        value,
      });
    } else if (Array.isArray(item.options)) {
      result.push(...flattenAcpSelectOptions(item.options));
    }
  }
  return result;
}

export function buildAcpPromptText(
  text: string,
  instructions: string | undefined,
  includeInstructions: boolean,
  schema?: unknown
): string {
  const withInstructions =
    includeInstructions && instructions && instructions.trim().length > 0
      ? `${instructions}\n\n${text}`
      : text;
  return schema === undefined
    ? withInstructions
    : `${withInstructions}\n\nReturn only JSON matching this schema: ${JSON.stringify(schema)}`;
}

export function supportedAcpRuntimeModes(
  options: Pick<
    AcpDriverOptions,
    "capabilities" | "modeConfigOption" | "runtimeModeMap"
  >
): readonly RuntimeMode[] {
  if (options.capabilities?.supportedRuntimeModes !== undefined) {
    return [...options.capabilities.supportedRuntimeModes];
  }
  const hasApproval =
    options.modeConfigOption?.values["approval-required"] !== undefined ||
    options.runtimeModeMap?.["approval-required"] !== undefined;
  return hasApproval
    ? RUNTIME_MODES.filter(
        (mode) =>
          mode === "approval-required" ||
          options.modeConfigOption?.values[mode] !== undefined ||
          options.runtimeModeMap?.[mode] !== undefined
      )
    : ["approval-required"];
}

function extractConfigOptions(
  payload: unknown
): readonly Record<string, unknown>[] {
  const raw = record(payload).configOptions;
  return Array.isArray(raw) ? raw.map((entry) => record(entry)) : [];
}

function resolveAcpSessionMeta(
  sessionMeta: AcpDriverOptions["sessionMeta"],
  context: AcpSessionMetaContext
): Readonly<Record<string, unknown>> | undefined {
  const resolved =
    typeof sessionMeta === "function" ? sessionMeta(context) : sessionMeta;
  return resolved !== undefined && Object.keys(resolved).length > 0
    ? resolved
    : undefined;
}

async function applyAcpRuntimeMode(
  connection: AcpConnection,
  sessionId: string,
  mode: RuntimeMode,
  sessionResponse: Record<string, unknown>,
  options: Pick<
    AcpDriverOptions,
    "modeConfigOption" | "resolveRuntimeModeId" | "runtimeModeMap"
  >,
  previousMode?: RuntimeMode | "unknown"
): Promise<string | undefined> {
  const configOption = options.modeConfigOption;
  const configValue = configOption?.values[mode];
  if (configOption !== undefined && configValue !== undefined) {
    const current = extractConfigOptions(sessionResponse).find(
      (option) => option.id === configOption.configId
    )?.currentValue;
    if (current !== configValue) {
      await connection.request("session/set_config_option", {
        configId: configOption.configId,
        sessionId,
        value: configValue,
      });
    }
    return undefined;
  }
  const modes = record(sessionResponse.modes);
  const mappedModeId =
    options.resolveRuntimeModeId?.(mode, modes) ??
    options.runtimeModeMap?.[mode];
  if (mappedModeId !== undefined) {
    if (modes.currentModeId !== mappedModeId) {
      await connection.request("session/set_mode", {
        modeId: mappedModeId,
        sessionId,
      });
    }
    return mappedModeId;
  }
  if (previousMode !== undefined && previousMode !== mode) {
    throw new Error(
      `Cannot switch ACP session from "${previousMode}" to unmapped runtime mode "${mode}".`
    );
  }
  return undefined;
}

async function applyAcpModelSelection(
  connection: AcpConnection,
  sessionId: string,
  modelId: string | undefined,
  sessionResponse: Record<string, unknown>,
  modelConfigId?: string
): Promise<readonly Record<string, unknown>[]> {
  const configOptions = extractConfigOptions(sessionResponse);
  if (!modelId) {
    return configOptions;
  }
  const matched = configOptions.find((entry) =>
    modelConfigId === undefined
      ? entry.category === "model" || entry.id === "model"
      : entry.id === modelConfigId
  );
  const targetConfigId = nonEmpty(matched?.id) ?? nonEmpty(modelConfigId);
  if (targetConfigId !== undefined) {
    if (matched?.currentValue === modelId) {
      return configOptions;
    }
    const result = await connection.request("session/set_config_option", {
      configId: targetConfigId,
      sessionId,
      value: modelId,
    });
    const refreshed = extractConfigOptions(result);
    return refreshed.length > 0 ? refreshed : configOptions;
  }
  const models = record(sessionResponse.models);
  if (
    typeof models.currentModelId === "string" &&
    models.currentModelId !== modelId
  ) {
    await connection.request("session/set_model", { modelId, sessionId });
  }
  return configOptions;
}

async function applyAcpConfigOptions(
  connection: AcpConnection,
  sessionId: string,
  desired: readonly AcpConfigOptionValue[] | undefined,
  initialOptions: readonly Record<string, unknown>[],
  onAfterRequest?: () => void,
  restrictedModeConfigId?: string
): Promise<readonly Record<string, unknown>[]> {
  if (!desired?.length) {
    return initialOptions;
  }
  const restrictedId = nonEmpty(restrictedModeConfigId);
  let current = initialOptions;
  for (const entry of desired) {
    const explicitId = nonEmpty(entry.configId);
    const category = nonEmpty(entry.category);
    let matched: Record<string, unknown> | undefined;
    if (explicitId !== undefined) {
      matched = current.find((option) => option.id === explicitId);
    } else if (category !== undefined) {
      matched = current.find((option) => option.category === category);
    }
    const targetConfigId = nonEmpty(matched?.id) ?? explicitId;
    if (
      category === "mode" ||
      matched?.category === "mode" ||
      (restrictedId !== undefined &&
        (explicitId === restrictedId || targetConfigId === restrictedId))
    ) {
      throw new Error(
        `ACP configOptions cannot override runtime mode control (${targetConfigId ?? explicitId ?? category}).`
      );
    }
    if (
      targetConfigId === undefined ||
      matched?.currentValue === entry.value ||
      (entry.validateOptions &&
        matched?.type === "select" &&
        !flattenAcpSelectOptions(matched.options).some(
          (option) => option.value === entry.value
        ))
    ) {
      continue;
    }
    const result = await connection.request("session/set_config_option", {
      configId: targetConfigId,
      sessionId,
      value: entry.value,
    });
    onAfterRequest?.();
    const refreshed = extractConfigOptions(result);
    if (refreshed.length > 0) {
      current = refreshed;
    }
  }
  return current;
}

export function sanitizeAcpPromptError(label: string, error: unknown): Error {
  if (error instanceof JsonRpcError) {
    return new Error(`${label} turn failed; raw CLI diagnostics are withheld.`);
  }
  if (error instanceof JsonRpcTimeoutError) {
    return new Error(`${label} request session/prompt timed out.`);
  }
  return error instanceof Error ? error : new Error(`${label} turn failed.`);
}

function sessionLoadMethods(
  capabilities: AcpProtocolCapabilities,
  preferResume?: boolean,
  allowResume?: boolean
): readonly ("session/load" | "session/resume")[] {
  const canResume = allowResume !== false && capabilities.resumeSession;
  if (preferResume && canResume) {
    return capabilities.loadSession
      ? ["session/resume", "session/load"]
      : ["session/resume"];
  }
  if (capabilities.loadSession) {
    return canResume ? ["session/load", "session/resume"] : ["session/load"];
  }
  return canResume ? ["session/resume"] : [];
}

export interface AcpSessionConnectOptions {
  readonly acceptedProtocolVersions?: readonly number[] | undefined;
  readonly assertActive?: (() => void) | undefined;
  readonly authenticateEagerly?: boolean | undefined;
  readonly authMethodId?: string | undefined;
  readonly clientInfo?: AcpClientInfo | undefined;
  readonly initializeTimeoutMs?: number | undefined;
  readonly label: string;
  readonly onClose?: ((error: Error, session: AcpSession) => void) | undefined;
  readonly onMessage: (
    session: AcpSession,
    method: string,
    params: Record<string, unknown>,
    id?: JsonRpcId,
    seq?: number
  ) => void | Promise<void>;
  readonly onSessionCreated?: ((session: AcpSession) => void) | undefined;
  readonly protocolVersion?: number | undefined;
  readonly settleOnFailure?: boolean | undefined;
  readonly signal: AbortSignal;
}

export interface AcpOpenedSession {
  readonly loaded: boolean;
  readonly metaApplied: boolean;
  readonly response: Record<string, unknown>;
  readonly sessionId: string;
}

export class AcpSession {
  readonly connection: AcpConnection;
  readonly label: string;
  private readonly initState: {
    capabilities?: AcpProtocolCapabilities;
    payload: Record<string, unknown>;
  } = { payload: {} };
  private activeQuiet:
    | {
        readonly bump: () => void;
        readonly cancel: () => void;
        readonly sessionId: string | undefined;
      }
    | undefined;
  private readonly cancelWaiters = new Set<() => void>();

  private constructor(child: CliProcess, options: AcpSessionConnectOptions) {
    this.label = options.label;
    let closedDuringConstruction: Error | undefined;
    this.connection = new AcpConnection(child, {
      label: options.label,
      onClose: (error) => {
        this.cancelQuietWindow();
        this.clearCancelTimers();
        if (this.connection === undefined) {
          closedDuringConstruction = error;
          return;
        }
        options.onClose?.(error, this);
      },
      onMessage: (method, params, id, seq) =>
        options.onMessage(this, method, params, id, seq),
      signal: options.signal,
    });
    if (closedDuringConstruction !== undefined) {
      options.onClose?.(closedDuringConstruction, this);
    }
  }

  static async connect(
    child: CliProcess,
    options: AcpSessionConnectOptions
  ): Promise<AcpSession> {
    const session = new AcpSession(child, options);
    options.onSessionCreated?.(session);
    const assertActive =
      options.assertActive ?? (() => options.signal.throwIfAborted());
    const requestedVersion =
      options.protocolVersion ?? DEFAULT_PROTOCOL_VERSION;
    const timeoutMs =
      options.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS;
    try {
      const initResponse = await session.connection.request(
        "initialize",
        {
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: options.clientInfo ?? DEFAULT_CLIENT_INFO,
          protocolVersion: requestedVersion,
        },
        { timeoutMs }
      );
      session.initState.capabilities = parseAcpCapabilities(
        initResponse,
        requestedVersion,
        options.acceptedProtocolVersions
      );
      session.initState.payload = record(initResponse);
      assertActive();
      const authMethodId = nonEmpty(options.authMethodId);
      if (authMethodId !== undefined && options.authenticateEagerly !== false) {
        await session.connection.request(
          "authenticate",
          { methodId: authMethodId },
          { timeoutMs }
        );
        assertActive();
      }
      return session;
    } catch (error) {
      session.close(new Error(`${options.label} initialization failed.`));
      if (options.settleOnFailure !== false) {
        await session.settled.catch(() => undefined);
      }
      throw error;
    }
  }

  get capabilities(): AcpProtocolCapabilities {
    if (this.initState.capabilities === undefined) {
      throw new Error(`${this.label} session is not initialized.`);
    }
    return this.initState.capabilities;
  }

  get closed(): boolean {
    return this.connection.closed;
  }

  get settled(): Promise<void> {
    return this.connection.settled;
  }

  async openOrLoad(options: {
    readonly allowResumeSession?: boolean | undefined;
    readonly assertActive?: (() => void) | undefined;
    readonly cwd: string;
    readonly instructions?: string | undefined;
    readonly mcpServers?: readonly AcpMcpServerDescriptor[] | undefined;
    readonly preferResumeSession?: boolean | undefined;
    readonly requireSessionId?: boolean | undefined;
    readonly sessionId?: string | undefined;
    readonly sessionMeta?: AcpDriverOptions["sessionMeta"] | undefined;
    readonly timeoutMs?: number | undefined;
  }): Promise<AcpOpenedSession> {
    const resolvedMeta = resolveAcpSessionMeta(options.sessionMeta, {
      initResult: this.initState.payload,
      ...(options.instructions === undefined
        ? {}
        : { instructions: options.instructions }),
    });
    const meta = resolvedMeta === undefined ? {} : { _meta: resolvedMeta };
    const mcpServers = options.mcpServers ?? [];

    if (options.sessionId === undefined) {
      const response = record(
        await this.connection.request(
          "session/new",
          { cwd: options.cwd, mcpServers, ...meta },
          options.timeoutMs === undefined
            ? undefined
            : { timeoutMs: options.timeoutMs }
        )
      );
      const sessionId = nonEmpty(response.sessionId);
      if (sessionId === undefined && options.requireSessionId !== false) {
        throw new Error(`${this.label} did not return a session id.`);
      }
      options.assertActive?.();
      return {
        loaded: false,
        metaApplied: resolvedMeta !== undefined,
        response,
        sessionId: sessionId ?? "",
      };
    }

    const targetId = options.sessionId;
    const methods = sessionLoadMethods(
      this.capabilities,
      options.preferResumeSession,
      options.allowResumeSession
    );
    for (let index = 0; index < methods.length; index += 1) {
      const method = methods[index];
      if (!method) {
        continue;
      }
      const attempt = await this.loadSessionAttempt(
        method,
        { cwd: options.cwd, mcpServers, sessionId: targetId, ...meta },
        targetId,
        index + 1 < methods.length
      );
      if (!attempt.fallback) {
        options.assertActive?.();
        return {
          loaded: true,
          metaApplied: resolvedMeta !== undefined,
          response: attempt.response,
          sessionId: attempt.sessionId,
        };
      }
    }
    throw new SessionExpiredError(targetId);
  }

  private loadSessionAttempt(
    method: "session/load" | "session/resume",
    params: Record<string, unknown>,
    targetId: string,
    canFallback: boolean
  ): Promise<
    | {
        readonly fallback: false;
        readonly response: Record<string, unknown>;
        readonly sessionId: string;
      }
    | { readonly fallback: true }
  > {
    return this.connection.requestRaw(method, params).then(
      (raw) => {
        if (raw === null || raw === undefined) {
          throw new SessionExpiredError(targetId);
        }
        const response = record(raw);
        const returnedId = nonEmpty(response.sessionId);
        if (returnedId !== undefined && returnedId !== targetId) {
          throw new SessionExpiredError(targetId);
        }
        return {
          fallback: false as const,
          response,
          sessionId: returnedId ?? targetId,
        };
      },
      (error: unknown) => {
        if (isAcpSessionNotFoundError(error)) {
          throw new SessionExpiredError(targetId);
        }
        if (
          error instanceof JsonRpcError &&
          error.code === METHOD_NOT_FOUND_CODE
        ) {
          if (canFallback) {
            return { fallback: true as const };
          }
          throw new SessionExpiredError(targetId);
        }
        if (error instanceof JsonRpcError) {
          throw new Error(`${this.label} request ${method} failed.`);
        }
        throw error;
      }
    );
  }

  async configure(options: {
    readonly assertActive?: (() => void) | undefined;
    readonly configOptions?: readonly AcpConfigOptionValue[] | undefined;
    readonly modelConfigId?: string | undefined;
    readonly modelId?: string | undefined;
    readonly runtimeMode?: {
      readonly mode: RuntimeMode;
      readonly modeOptions: Pick<
        AcpDriverOptions,
        "modeConfigOption" | "resolveRuntimeModeId" | "runtimeModeMap"
      >;
      readonly modeResponse?: Record<string, unknown> | undefined;
      readonly previousMode?: RuntimeMode | "unknown" | undefined;
    };
    readonly sessionId: string;
    readonly sessionResponse: Record<string, unknown>;
  }): Promise<{
    readonly configOptions: readonly Record<string, unknown>[];
    readonly modeId: string | undefined;
  }> {
    let configOptions: readonly Record<string, unknown>[] = [];
    if (options.modelId !== undefined || options.configOptions?.length) {
      const afterModel = await applyAcpModelSelection(
        this.connection,
        options.sessionId,
        options.modelId,
        options.sessionResponse,
        options.modelConfigId
      );
      options.assertActive?.();
      configOptions = await applyAcpConfigOptions(
        this.connection,
        options.sessionId,
        options.configOptions,
        afterModel,
        options.assertActive,
        options.runtimeMode?.modeOptions.modeConfigOption?.configId
      );
    }
    let modeId: string | undefined;
    if (options.runtimeMode !== undefined) {
      const base = options.runtimeMode.modeResponse ?? options.sessionResponse;
      modeId = await applyAcpRuntimeMode(
        this.connection,
        options.sessionId,
        options.runtimeMode.mode,
        configOptions.length > 0 ? { ...base, configOptions } : base,
        options.runtimeMode.modeOptions,
        options.runtimeMode.previousMode
      );
      options.assertActive?.();
    }
    return { configOptions, modeId };
  }

  prompt(
    sessionId: string,
    text: string,
    options?: { readonly onResponseDecoded?: (watermark: number) => void }
  ): Promise<unknown> {
    return this.connection.requestRaw(
      "session/prompt",
      { prompt: [{ text, type: "text" }], sessionId },
      options
    );
  }

  async cancel(
    sessionId: string | undefined,
    gracefulTimeoutMs: number,
    options: {
      readonly reason: string;
      readonly shouldClose: () => boolean;
      readonly waitForSettlement?: Promise<void> | undefined;
    }
  ): Promise<void> {
    if (sessionId !== undefined) {
      this.connection.notify("session/cancel", { sessionId });
    }
    const deadline = Promise.withResolvers<void>();
    const timer = setTimeout(deadline.resolve, gracefulTimeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      this.cancelWaiters.delete(cleanup);
      deadline.resolve();
    };
    this.cancelWaiters.add(cleanup);
    try {
      await (options.waitForSettlement === undefined
        ? deadline.promise
        : Promise.race([options.waitForSettlement, deadline.promise]));
    } finally {
      cleanup();
    }
    if (options.shouldClose()) {
      this.close(new Error(options.reason));
    }
  }

  clearCancelTimers(): void {
    for (const cleanup of [...this.cancelWaiters]) {
      cleanup();
    }
  }

  async waitQuietWindow(
    quietMs: number,
    signal: AbortSignal,
    sessionId?: string,
    shouldContinue?: () => boolean
  ): Promise<void> {
    if (
      quietMs <= 0 ||
      signal.aborted ||
      this.connection.closed ||
      shouldContinue?.() === false
    ) {
      return;
    }
    this.cancelQuietWindow();
    let finished = false;
    const { promise, resolve } = Promise.withResolvers<void>();
    const finish = () => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(quietTimer);
      clearTimeout(capTimer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    let quietTimer = setTimeout(finish, quietMs);
    const capTimer = setTimeout(finish, MAX_QUIET_WINDOW_MS);
    signal.addEventListener("abort", finish, { once: true });
    const entry = {
      bump: () => {
        if (!finished) {
          clearTimeout(quietTimer);
          quietTimer = setTimeout(finish, quietMs);
        }
      },
      cancel: finish,
      sessionId,
    };
    this.activeQuiet = entry;
    try {
      await promise;
    } finally {
      if (this.activeQuiet === entry) {
        this.activeQuiet = undefined;
      }
    }
  }

  bumpQuietWindow(sessionId?: string): void {
    if (
      this.activeQuiet !== undefined &&
      (this.activeQuiet.sessionId === undefined ||
        this.activeQuiet.sessionId === sessionId)
    ) {
      this.activeQuiet.bump();
    }
  }

  cancelQuietWindow(): void {
    this.activeQuiet?.cancel();
    this.activeQuiet = undefined;
  }

  close(error?: Error): void {
    this.cancelQuietWindow();
    this.clearCancelTimers();
    this.connection.close(error);
  }
}
