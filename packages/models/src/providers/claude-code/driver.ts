import type {
  Options,
  Query,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type HarnessPermissionProfile,
  type HarnessTurnDriver,
  type RuntimeMode,
  resolveRuntimeMode,
  SessionExpiredError,
} from "@foundry/core/agents";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpToolServer } from "../harness/mcp-tool-server";
import { inputText } from "../harness/payload";
import { type ClaudeActivities, createClaudeActivities } from "./activities";
import {
  claudeActivityHooks,
  claudeMessages,
  consume,
  isClaudeSessionExpiredError,
  safeClose,
} from "./events";
import { trackRecordedCliSpawner } from "./spawn";
import { createClaudeTools } from "./tools";

const MAX_STDERR_TAIL_CHARS = 4096;

export type ClaudeCodePromptCacheTtl = "5m" | "1h";

const CLAUDE_CODE_SUPPORTED_RUNTIME_MODES: readonly RuntimeMode[] = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];

export type ClaudeCodeQueryFactory = (params: {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options?: Options;
}) => Query;

export interface ClaudeCodeDriverOptions {
  agentId: string;
  createQuery?: ClaudeCodeQueryFactory;
  cwd: string;
  modelId: string;
  promptCacheTtl?: ClaudeCodePromptCacheTtl;
  settings?: Partial<Options>;
  spawnClaudeCodeProcess: NonNullable<Options["spawnClaudeCodeProcess"]>;
}

interface QueuedSteer {
  readonly content: string;
  readonly reject: (error: Error) => void;
  readonly resolve: () => void;
}

interface PromptQueue {
  close(): void;
  readonly iterable: AsyncIterable<SDKUserMessage>;
  push(content: string): Promise<void>;
}

function createPromptQueue(
  initialText: string,
  sessionId: string
): PromptQueue {
  const pending: QueuedSteer[] = [];
  let closed = false;
  let wake: (() => void) | undefined;

  const userMessage = (text: string): SDKUserMessage => ({
    message: {
      content: [{ text, type: "text" }],
      role: "user",
    },
    parent_tool_use_id: null,
    session_id: sessionId,
    type: "user",
  });

  const drainRejected = () => {
    const error = new Error(
      "Claude Code turn ended before steering was delivered."
    );
    while (pending.length > 0) {
      pending.shift()?.reject(error);
    }
  };

  const close = () => {
    if (closed) {
      return;
    }
    closed = true;
    const notify = wake;
    wake = undefined;
    notify?.();
    drainRejected();
  };

  const iterable: AsyncIterable<SDKUserMessage> = {
    async *[Symbol.asyncIterator]() {
      try {
        yield userMessage(initialText);
        for (;;) {
          const next = pending.shift();
          if (next !== undefined) {
            next.resolve();
            yield userMessage(next.content);
            continue;
          }
          if (closed) {
            return;
          }
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      } finally {
        closed = true;
        drainRejected();
      }
    },
  };

  return {
    close,
    iterable,
    push(content) {
      if (closed) {
        return Promise.reject(
          new Error("Claude Code turn ended before steering was delivered.")
        );
      }
      return new Promise<void>((resolve, reject) => {
        pending.push({ content, reject, resolve });
        const notify = wake;
        wake = undefined;
        notify?.();
      });
    },
  };
}

function resolveClaudeEnv(options: {
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly blockMcpConnect: boolean;
  readonly promptCacheTtl?: ClaudeCodePromptCacheTtl;
}): Record<string, string | undefined> | undefined {
  const effective = options.baseEnv ?? process.env;
  const addNonblocking =
    options.blockMcpConnect &&
    effective.MCP_CONNECTION_NONBLOCKING === undefined;
  const addPromptCacheTtl =
    options.promptCacheTtl !== undefined &&
    effective.CLAUDE_CODE_PROMPT_CACHE_TTL === undefined;
  if (!(addNonblocking || addPromptCacheTtl)) {
    return options.baseEnv;
  }
  return {
    ...effective,
    ...(addNonblocking ? { MCP_CONNECTION_NONBLOCKING: "0" } : {}),
    ...(addPromptCacheTtl
      ? { CLAUDE_CODE_PROMPT_CACHE_TTL: options.promptCacheTtl }
      : {}),
  };
}

function hasConfiguredMcpServers(
  settings: Partial<Options> | undefined
): boolean {
  return (
    settings?.mcpServers !== undefined &&
    Object.keys(settings.mcpServers).length > 0
  );
}

function resumesNothing(settings: Partial<Options> | undefined): boolean {
  if (!settings) {
    return true;
  }
  return (
    settings.resume === undefined &&
    settings.continue !== true &&
    settings.sessionId === undefined &&
    settings.extraArgs === undefined
  );
}

function claudePermissionSettings(
  profile: HarnessPermissionProfile
): Pick<Options, "allowDangerouslySkipPermissions" | "permissionMode"> {
  if (profile.runtimeMode === undefined) {
    return {
      allowDangerouslySkipPermissions: undefined,
      permissionMode:
        profile.unresolved === "ask" && profile.mode === "attended"
          ? "default"
          : "dontAsk",
    };
  }
  const mode = resolveRuntimeMode({
    requested: profile.runtimeMode,
    supported: CLAUDE_CODE_SUPPORTED_RUNTIME_MODES,
  });
  switch (mode) {
    case "approval-required":
      return {
        allowDangerouslySkipPermissions: undefined,
        permissionMode: profile.unresolved === "deny" ? "dontAsk" : "default",
      };
    case "auto-accept-edits":
      return {
        allowDangerouslySkipPermissions: undefined,
        permissionMode: "acceptEdits",
      };
    case "auto":
      return {
        allowDangerouslySkipPermissions: undefined,
        permissionMode: "auto",
      };
    case "full-access":
      return {
        allowDangerouslySkipPermissions: true,
        permissionMode: "bypassPermissions",
      };
    default:
      throw new RangeError(
        `Unknown Claude Code runtime mode "${String(mode)}".`
      );
  }
}

function decodeStderrChunk(chunk: unknown): string {
  if (typeof chunk === "string") {
    return chunk;
  }
  if (Buffer.isBuffer(chunk)) {
    return chunk.toString("utf8");
  }
  return String(chunk);
}

function tapSpawnedStderr(
  spawn: NonNullable<Options["spawnClaudeCodeProcess"]>,
  onStderr: (data: string) => void
): NonNullable<Options["spawnClaudeCodeProcess"]> {
  return (request) => {
    const child = spawn(request);
    const { stderr } = child as {
      readonly stderr?: NodeJS.ReadableStream | null;
    };
    if (stderr && typeof stderr.on === "function") {
      stderr.on("data", (chunk: unknown) => {
        onStderr(decodeStderrChunk(chunk));
      });
    }
    return child;
  };
}

function createResumedStderrCapture(options: {
  readonly resumed: boolean;
  readonly spawn: NonNullable<Options["spawnClaudeCodeProcess"]>;
  readonly upstreamStderr?: (data: string) => void;
}): {
  readonly getTail: () => string;
  readonly onStderr?: (data: string) => void;
  readonly spawnClaudeCodeProcess: NonNullable<
    Options["spawnClaudeCodeProcess"]
  >;
} {
  let tail = "";
  if (!options.resumed) {
    return {
      getTail: () => tail,
      onStderr: options.upstreamStderr,
      spawnClaudeCodeProcess: options.spawn,
    };
  }
  const append = (data: string) => {
    tail = (tail + data).slice(-MAX_STDERR_TAIL_CHARS);
  };
  return {
    getTail: () => tail,
    onStderr: (data: string) => {
      append(data);
      options.upstreamStderr?.(data);
    },
    spawnClaudeCodeProcess: tapSpawnedStderr(options.spawn, append),
  };
}

function buildClaudeSdkOptions(params: {
  readonly abort: AbortController;
  readonly mcpServer?: ReturnType<typeof createMcpToolServer>;
  readonly onStderr?: (data: string) => void;
  readonly options: ClaudeCodeDriverOptions;
  readonly permissionSettings: Pick<
    Options,
    "allowDangerouslySkipPermissions" | "permissionMode"
  >;
  readonly resolvedEnv?: Record<string, string | undefined>;
  readonly run: Parameters<HarnessTurnDriver["run"]>[0];
  readonly runActivities: ClaudeActivities;
  readonly spawnClaudeCodeProcess: NonNullable<
    Options["spawnClaudeCodeProcess"]
  >;
  readonly tools: ReturnType<typeof createClaudeTools>;
}): Options {
  const {
    abort,
    mcpServer,
    onStderr,
    options,
    permissionSettings,
    resolvedEnv,
    run,
    runActivities,
    spawnClaudeCodeProcess,
    tools,
  } = params;
  return {
    ...options.settings,
    abortController: abort,
    allowedTools: [...run.profile.allowedTools],
    canUseTool: tools.canUseTool,
    continue: false,
    cwd: options.cwd,
    disallowedTools: [...run.profile.disallowedTools],
    ...(resolvedEnv === undefined ? {} : { env: resolvedEnv }),
    hooks: { ...tools.hooks, ...claudeActivityHooks(runActivities) },
    includePartialMessages: true,
    maxTurns: run.profile.maxSteps,
    model: options.modelId,
    ...permissionSettings,
    ...(run.responseFormat?.schema
      ? {
          outputFormat: {
            schema: run.responseFormat.schema as Record<string, unknown>,
            type: "json_schema" as const,
          },
        }
      : {}),
    ...(run.nativeSessionId === undefined
      ? {}
      : { resume: run.nativeSessionId }),
    sessionId: undefined,
    settingSources: [],
    spawnClaudeCodeProcess,
    ...(onStderr === undefined ? {} : { stderr: onStderr }),
    ...(mcpServer
      ? {
          mcpServers: {
            ...options.settings?.mcpServers,
            foundry: {
              instance: mcpServer as unknown as McpServer,
              name: "foundry",
              type: "sdk",
            },
          },
        }
      : {}),
  };
}

export function createClaudeCodeDriver(
  options: ClaudeCodeDriverOptions
): HarnessTurnDriver {
  const recordedSpawner = trackRecordedCliSpawner(
    options.spawnClaudeCodeProcess
  );
  let activeQuery: Query | undefined;
  let promptQueue: PromptQueue | undefined;
  let active: AbortController | undefined;
  let activeFinish: (() => Promise<void>) | undefined;
  let activities: ClaudeActivities | undefined;
  let activitiesSessionId: string | undefined;
  let started = false;
  return {
    capabilities: {
      deferredApprovals: true,
      enforcesApprovalHook: true,
      interruption: true,
      nativeAutoReview: true,
      nativeCodingTools: true,
      nativeQuestions: true,
      resume: true,
      steering: true,
      structuredOutput: true,
      supportedRuntimeModes: CLAUDE_CODE_SUPPORTED_RUNTIME_MODES,
    },
    async close() {
      const liveFinish = activeFinish;
      promptQueue?.close();
      active?.abort();
      if (activeQuery) {
        safeClose(activeQuery);
      }
      try {
        await liveFinish?.();
        await activities?.close();
      } finally {
        await recordedSpawner.stopAll();
      }
    },
    id: "claude-code",
    async interrupt() {
      promptQueue?.close();
      const liveQuery = activeQuery;
      const liveAbort = active;
      await liveQuery?.interrupt().catch(() => undefined);
      liveAbort?.abort();
    },
    async run(run) {
      if (active) {
        throw new Error("Claude Code driver already has an active turn.");
      }
      const abort = new AbortController();
      active = abort;
      const forwardAbort = () => {
        promptQueue?.close();
        abort.abort(run.signal.reason);
      };
      if (run.signal.aborted) {
        forwardAbort();
      }
      run.signal.addEventListener("abort", forwardAbort, { once: true });
      if (activities === undefined || activitiesSessionId !== run.sessionId) {
        activities = createClaudeActivities(run);
        activitiesSessionId = run.sessionId;
      } else {
        activities.setRun(run);
      }
      const runActivities = activities;
      const tools = createClaudeTools({
        activities: runActivities,
        agentId: options.agentId,
        onBuiltinPermitAbort: () => {
          activeQuery?.interrupt().catch(() => undefined);
        },
        run,
        signal: abort.signal,
      });
      let mcpServer: ReturnType<typeof createMcpToolServer> | undefined;
      let turnQueue: PromptQueue | undefined;
      let turnQuery: Query | undefined;
      let finishTask: Promise<void> | undefined;
      let streamReturned = false;
      const stderrCapture = createResumedStderrCapture({
        resumed: run.nativeSessionId !== undefined,
        spawn: recordedSpawner.spawn,
        upstreamStderr: options.settings?.stderr,
      });
      const finish = (): Promise<void> => {
        finishTask ??= (async () => {
          turnQueue?.close();
          if (turnQuery) {
            safeClose(turnQuery);
          }
          tools.cleanup();
          try {
            await mcpServer?.close().catch(() => undefined);
            await runActivities.endTurn();
          } finally {
            await recordedSpawner.stopAll();
            run.signal.removeEventListener("abort", forwardAbort);
            if (active === abort) {
              active = undefined;
              activeQuery = undefined;
              activeFinish = undefined;
              promptQueue = undefined;
            }
          }
        })();
        return finishTask;
      };
      activeFinish = finish;
      abort.signal.addEventListener(
        "abort",
        () => {
          if (streamReturned) {
            finish().catch(() => undefined);
          }
        },
        { once: true }
      );
      try {
        abort.signal.throwIfAborted();
        const text = inputText(run.input);
        const permissionSettings = claudePermissionSettings(run.profile);
        mcpServer = run.tools
          ? createMcpToolServer({
              agentId: options.agentId,
              claimPermit: tools.claimPermit,
              onDeferredInterrupt: () => {
                tools.markDeferredInterrupt();
                activeQuery?.interrupt().catch(() => undefined);
              },
              report: tools.report,
              run: { ...run, signal: abort.signal },
              serverName: "foundry",
              streamingUnsupportedMessage:
                "Streaming host tools are not supported by Claude Code.",
            })
          : undefined;
        const queue = createPromptQueue(text, run.nativeSessionId ?? "");
        turnQueue = queue;
        promptQueue = queue;
        const resolvedEnv = resolveClaudeEnv({
          baseEnv: options.settings?.env,
          blockMcpConnect:
            mcpServer !== undefined ||
            hasConfiguredMcpServers(options.settings) ||
            run.nativeSessionId !== undefined,
          promptCacheTtl: options.promptCacheTtl,
        });
        const sdkOptions = buildClaudeSdkOptions({
          abort,
          mcpServer,
          onStderr: stderrCapture.onStderr,
          options,
          permissionSettings,
          resolvedEnv,
          run,
          runActivities,
          spawnClaudeCodeProcess: stderrCapture.spawnClaudeCodeProcess,
          tools,
        });
        const runQuery =
          options.createQuery ??
          (await import("@anthropic-ai/claude-agent-sdk")).query;
        const freshTurn =
          !started &&
          run.nativeSessionId === undefined &&
          resumesNothing(options.settings);
        started = true;
        const liveQuery = runQuery({
          options: sdkOptions,
          prompt: queue.iterable,
        });
        turnQuery = liveQuery;
        activeQuery = liveQuery;
        const onMessage = claudeMessages(run, runActivities, tools.report, {
          isDeferredToolCall: tools.isDeferredToolCall,
          normalizeToolName: tools.normalizeToolName,
        });
        streamReturned = true;
        if (abort.signal.aborted) {
          finish().catch(() => undefined);
        }
        return consume(liveQuery, {
          cancel: () => {
            if (active === abort) {
              abort.abort(new Error("Claude Code turn canceled."));
            }
          },
          closePrompt: () => queue.close(),
          finish,
          freshTurn,
          ...(run.nativeSessionId === undefined
            ? {}
            : {
                getStderrTail: stderrCapture.getTail,
                resumedSessionId: run.nativeSessionId,
              }),
          isDeferredInterrupt: tools.isDeferredInterrupt,
          onMessage,
          ...(run.responseFormat === undefined
            ? {}
            : { responseFormat: run.responseFormat }),
          signal: abort.signal,
        });
      } catch (error) {
        await finish();
        if (
          run.nativeSessionId !== undefined &&
          isClaudeSessionExpiredError(
            error,
            stderrCapture.getTail(),
            run.nativeSessionId
          )
        ) {
          // biome-ignore lint/style/useErrorCause: Raw SDK/CLI error diagnostics are withheld to avoid leaking secrets.
          throw new SessionExpiredError(run.nativeSessionId);
        }
        throw error;
      }
    },
    steer(input) {
      if (!promptQueue) {
        throw new Error("Claude Code has no active turn to steer.");
      }
      return promptQueue.push(input);
    },
    async stopActivity(id) {
      const taskId = activities?.taskId(id);
      if (!(taskId && activeQuery)) {
        throw new Error("Claude Code task is no longer controllable.");
      }
      await activeQuery.stopTask(taskId);
    },
  };
}
