import type { CliProcess } from "../../providers/harness/cli-process";

const ignore = (): void => undefined;

export interface FakeAcpPeerOptions {
  readonly authError?: {
    readonly code: number;
    readonly message: string;
  };
  readonly autoCancelOnSessionCancel?: boolean;
  readonly configOptions?: readonly Record<string, unknown>[];
  readonly holdAuthenticate?: Promise<void>;
  readonly holdInitialize?: Promise<void>;
  readonly initError?: {
    readonly code: number;
    readonly message: string;
  };
  readonly initExtra?: Record<string, unknown>;
  readonly loadAsyncReplayUpdates?: readonly {
    readonly delayMs: number;
    readonly update: Record<string, unknown>;
  }[];
  readonly loadError?: {
    readonly code: number;
    readonly data?: unknown;
    readonly message: string;
  };
  readonly loadReplayUpdates?: readonly Record<string, unknown>[];
  readonly loadResultOverride?: unknown;
  readonly loadSession?: boolean;
  readonly mcpAcp?: boolean;
  readonly mcpHttp?: boolean;
  readonly mcpStdio?: boolean;
  readonly models?: Record<string, unknown>;
  readonly modes?: Record<string, unknown>;
  readonly omitProtocolVersion?: boolean;
  readonly onSetConfigOption?: (
    params: Record<string, unknown>
  ) => Record<string, unknown>;
  readonly protocolVersion?: unknown;
  readonly resumeError?: {
    readonly code: number;
    readonly data?: unknown;
    readonly message: string;
  };
  readonly resumeSession?: boolean;
  readonly sessionId?: string;
}

export class FakeAcpPeer implements CliProcess {
  readonly stdin: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<{
    readonly exitCode: number | null;
    readonly signal?: string | null;
  }>;
  readonly messages: Record<string, unknown>[] = [];
  killed: boolean;
  activePromptId: string | number | undefined;
  lastMcpServers: unknown[] = [];
  stallStdinWrites: boolean;
  currentSessionId = "acp-session-1";
  holdNextSetMode: (() => void) | undefined;
  private setModeGate: Promise<void> | undefined;
  private sessionCounter = 0;
  private readonly options: FakeAcpPeerOptions;
  private buffer = "";
  private readonly decoder = new TextDecoder("utf-8");
  private readonly encoder = new TextEncoder();
  private stderrController!: ReadableStreamDefaultController<Uint8Array>;
  private stdoutController!: ReadableStreamDefaultController<Uint8Array>;
  private readonly exitDeferred = Promise.withResolvers<{
    readonly exitCode: number | null;
    readonly signal?: string | null;
  }>();
  private promptWaiters: ((id: string | number) => void)[] = [];
  private readonly replyWaiters = new Map<
    string | number,
    (message: Record<string, unknown>) => void
  >();
  private nextPeerRequestId = 1000;

  constructor(options: FakeAcpPeerOptions = {}) {
    this.options = options;
    this.killed = false;
    this.stallStdinWrites = false;
    this.exited = this.exitDeferred.promise;
    this.stdout = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.stdoutController = controller;
      },
    });
    this.stderr = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.stderrController = controller;
      },
    });
    this.stdin = new WritableStream<Uint8Array>({
      write: async (chunk) => {
        if (this.stallStdinWrites) {
          await new Promise<void>(() => undefined);
        }
        this.buffer += this.decoder.decode(chunk, { stream: true });
        const lines = this.buffer.split("\n");
        this.buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (line.trim()) {
            this.handleMessage(JSON.parse(line) as Record<string, unknown>);
          }
        }
      },
    });
  }

  private sessionStatePayload(): Record<string, unknown> {
    return {
      ...(this.options.configOptions
        ? { configOptions: this.options.configOptions }
        : {}),
      ...(this.options.models ? { models: this.options.models } : {}),
      ...(this.options.modes ? { modes: this.options.modes } : {}),
    };
  }

  private handleInitialize(id: string | number): void {
    const finishInit = () => {
      if (this.killed) {
        return;
      }
      if (this.options.initError) {
        this.send({ error: this.options.initError, id, jsonrpc: "2.0" });
        return;
      }
      this.send({
        id,
        jsonrpc: "2.0",
        result: {
          agentCapabilities: {
            loadSession: this.options.loadSession ?? true,
            mcpCapabilities: {
              ...(this.options.mcpAcp ? { acp: true } : {}),
              ...(this.options.mcpHttp ? { http: true } : {}),
              ...(this.options.mcpStdio ? { stdio: true } : {}),
            },
            sessionCapabilities: {
              ...(this.options.resumeSession ? { resume: {} } : {}),
            },
          },
          ...this.options.initExtra,
          ...(this.options.omitProtocolVersion
            ? {}
            : { protocolVersion: this.options.protocolVersion ?? 1 }),
        },
      });
    };
    if (this.options.holdInitialize) {
      this.options.holdInitialize.then(finishInit, () => undefined);
      return;
    }
    finishInit();
  }

  private handleAuthenticate(id: string | number): void {
    const finishAuth = () => {
      if (this.killed) {
        return;
      }
      if (this.options.authError) {
        this.send({ error: this.options.authError, id, jsonrpc: "2.0" });
        return;
      }
      this.send({ id, jsonrpc: "2.0", result: {} });
    };
    if (this.options.holdAuthenticate) {
      this.options.holdAuthenticate.then(finishAuth, () => undefined);
      return;
    }
    finishAuth();
  }

  private handleSessionOpen(
    id: string | number,
    params: Record<string, unknown>,
    error?: {
      readonly code: number;
      readonly data?: unknown;
      readonly message: string;
    },
    includeSessionId = false
  ): void {
    this.lastMcpServers = Array.isArray(params.mcpServers)
      ? params.mcpServers
      : [];
    if (error) {
      this.send({ error, id, jsonrpc: "2.0" });
      return;
    }
    if (includeSessionId) {
      this.sessionCounter += 1;
      this.currentSessionId =
        this.options.sessionId ?? `acp-session-${this.sessionCounter}`;
    } else if (typeof params.sessionId === "string") {
      this.currentSessionId = params.sessionId;
    }
    this.send({
      id,
      jsonrpc: "2.0",
      result: {
        ...this.sessionStatePayload(),
        ...(includeSessionId ? { sessionId: this.currentSessionId } : {}),
      },
    });
  }

  private handlePrompt(id: string | number): void {
    this.activePromptId = id;
    const waiters = this.promptWaiters;
    this.promptWaiters = [];
    for (const resolve of waiters) {
      resolve(id);
    }
  }

  private handleSessionLoad(
    id: string | number,
    params: Record<string, unknown>
  ): void {
    const replaySessionId =
      typeof params.sessionId === "string"
        ? params.sessionId
        : (this.options.sessionId ?? "acp-session-1");
    for (const update of this.options.loadReplayUpdates ?? []) {
      this.emitUpdate(update, replaySessionId);
    }
    if (Object.hasOwn(this.options, "loadResultOverride")) {
      this.send({
        id,
        jsonrpc: "2.0",
        result: this.options.loadResultOverride,
      });
      return;
    }
    this.handleSessionOpen(id, params, this.options.loadError);
    for (const entry of this.options.loadAsyncReplayUpdates ?? []) {
      setTimeout(() => {
        if (!this.killed) {
          this.emitUpdate(entry.update, replaySessionId);
        }
      }, entry.delayMs);
    }
  }

  armSetModeHold(): Promise<() => void> {
    const gate = Promise.withResolvers<void>();
    this.setModeGate = gate.promise;
    const arrived = Promise.withResolvers<() => void>();
    this.holdNextSetMode = () => {
      arrived.resolve(() => gate.resolve());
    };
    return arrived.promise;
  }

  private replySetMode(id: string | number): void {
    const gate = this.setModeGate;
    const notifyArrived = this.holdNextSetMode;
    if (gate !== undefined) {
      this.setModeGate = undefined;
      this.holdNextSetMode = undefined;
      notifyArrived?.();
      gate.then(
        () => this.send({ id, jsonrpc: "2.0", result: {} }),
        () => undefined
      );
      return;
    }
    this.send({ id, jsonrpc: "2.0", result: {} });
  }

  private handleMessage(message: Record<string, unknown>): void {
    this.messages.push(message);
    if (
      !("method" in message) &&
      (typeof message.id === "string" || typeof message.id === "number")
    ) {
      const waiter = this.replyWaiters.get(message.id);
      if (waiter) {
        this.replyWaiters.delete(message.id);
        waiter(message);
      }
      return;
    }

    const id = message.id as string | number | undefined;
    const params = (message.params ?? {}) as Record<string, unknown>;
    if (message.method === "session/cancel") {
      if (
        this.options.autoCancelOnSessionCancel !== false &&
        this.activePromptId !== undefined
      ) {
        this.finishPrompt("cancelled");
      }
      return;
    }
    if (id === undefined) {
      return;
    }
    switch (message.method) {
      case "initialize":
        this.handleInitialize(id);
        return;
      case "authenticate":
        this.handleAuthenticate(id);
        return;
      case "session/new":
        this.handleSessionOpen(id, params, undefined, true);
        return;
      case "session/load":
        this.handleSessionLoad(id, params);
        return;
      case "session/resume":
        this.handleSessionOpen(id, params, this.options.resumeError);
        return;
      case "session/set_mode":
        this.replySetMode(id);
        return;
      case "session/set_config_option":
        this.send({
          id,
          jsonrpc: "2.0",
          result: this.options.onSetConfigOption
            ? this.options.onSetConfigOption(params)
            : {},
        });
        return;
      case "session/set_model":
        this.send({ id, jsonrpc: "2.0", result: {} });
        return;
      case "session/prompt":
        this.handlePrompt(id);
        return;
      default:
        return;
    }
  }

  waitForPrompt(): Promise<string | number> {
    if (this.activePromptId !== undefined) {
      return Promise.resolve(this.activePromptId);
    }
    return new Promise<string | number>((resolve) => {
      this.promptWaiters.push(resolve);
    });
  }

  emitUpdate(
    update: Record<string, unknown>,
    sessionId = this.currentSessionId
  ): void {
    this.send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update },
    });
  }

  finishPrompt(
    stopReason = "end_turn",
    extra: Record<string, unknown> = {}
  ): void {
    const id = this.activePromptId;
    if (id === undefined) {
      return;
    }
    this.activePromptId = undefined;
    this.send({
      id,
      jsonrpc: "2.0",
      result: { stopReason, ...extra },
    });
  }

  failPrompt(code: number, message: string, data?: unknown): void {
    const id = this.activePromptId;
    if (id === undefined) {
      return;
    }
    this.activePromptId = undefined;
    this.send({
      error: {
        code,
        ...(data === undefined ? {} : { data }),
        message,
      },
      id,
      jsonrpc: "2.0",
    });
  }

  requestClient(
    method: string,
    params: Record<string, unknown>,
    explicitId?: string | number
  ): Promise<Record<string, unknown>> {
    const id = explicitId ?? this.nextPeerRequestId;
    if (explicitId === undefined) {
      this.nextPeerRequestId += 1;
    }
    const reply = new Promise<Record<string, unknown>>((resolve) => {
      this.replyWaiters.set(id, resolve);
    });
    this.send({
      id,
      jsonrpc: "2.0",
      method,
      params,
    });
    return reply;
  }

  notifyClient(method: string, params: Record<string, unknown>): void {
    this.send({
      jsonrpc: "2.0",
      method,
      params,
    });
  }

  emitStderr(text: string): void {
    this.stderrController.enqueue(this.encoder.encode(text));
  }

  emitExit(exitCode: number | null = 0, signal: string | null = null): void {
    this.exitDeferred.resolve({ exitCode, signal });
    try {
      this.stdoutController.close();
    } catch {
      ignore();
    }
  }

  send(message: unknown): void {
    this.sendRaw(`${JSON.stringify(message)}\n`);
  }

  sendRaw(text: string): void {
    this.stdoutController.enqueue(this.encoder.encode(text));
  }

  kill(): void {
    this.killed = true;
    this.exitDeferred.resolve({ exitCode: null, signal: "SIGTERM" });
  }
}
