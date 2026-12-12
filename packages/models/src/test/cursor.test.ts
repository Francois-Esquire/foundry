import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import {
  type HarnessPermissionProfile,
  type HarnessToolEvent,
  SessionExpiredError,
  type StreamPart,
} from "@foundry/core/agents";
import {
  CURSOR_CAPABILITIES,
  CURSOR_SESSION_NOT_FOUND_CODE,
  createCursorDriver,
  isCursorSessionExpiredError,
  resolveCursorPosture,
  translateCursorUpdate,
} from "@foundry/models/drivers/cursor";
import {
  createCursorTextGenerator,
  createCursorWorkerServer,
  cursorApiKey,
  cursorModels,
  cursorProvider,
  defaultCursorWorkerCommand,
  fetchCursorUser,
  readStoredCursorCredentials,
  resolveCursorApiKey,
  validateCursorBackendUrl,
} from "@foundry/models/providers/cursor";
import { tool } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { CliProcess, CliSpawn } from "../providers/harness/cli-process";
import { collect, runOptions } from "./helpers/fake-app-server";
import { describeTurnDriverContract } from "./helpers/turn-driver-contract";

const AUTO_PROFILE: HarnessPermissionProfile = {
  allowedTools: ["Read"],
  disallowedTools: [],
  maxSteps: 6,
  mode: "scheduled",
  runtimeMode: "auto",
  unresolved: "deny",
};

const UNSUPPORTED_MODE_ERROR = /does not support runtime mode/;
const DENY_RESTRICTION_ERROR = /cannot enforce deny restriction/;
const APPROVAL_HOOK_ERROR = /approvalHook/;
const NATIVE_CODING_TOOLS_ERROR = /nativeCodingTools: false/;
const STEER_REVERT_ERROR = /resend as a follow-up/;
const CONCURRENT_TURN_ERROR = /already has an active turn/;
const AMBIENT_ORIGIN_ERROR = /non-default backend URL|different backend URL/;
const OVERSIZED_RESPONSE_ERROR = /exceeded maximum allowed size/;
const MISSING_WORKER_ERROR = /Cursor worker entrypoint could not be located/;
const QUERY_FRAGMENT_ERROR = /query or fragment/;
const HTTPS_ERROR = /HTTPS/;
const CURSOR_SDK_IMPORT = /(?:from|import\()\s*["']@cursor\/sdk/;
const NODE_BUILTIN_IMPORT = /(?:from|import\()\s*["']node:/;
const FAILED_ERROR = /failed/;

class FakeCursorWorker implements CliProcess {
  readonly stdin: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<{
    readonly exitCode: number | null;
    readonly signal?: string | null;
  }>;
  readonly requests: {
    readonly id?: string | number;
    readonly method: string;
    readonly params: Record<string, unknown>;
  }[] = [];
  readonly hostResponses = new Map<
    string | number,
    { readonly error?: unknown; readonly result?: unknown }
  >();
  killed = false;
  lastSendId: string | undefined;
  nextSteerOutcome: "complete_delivered" | "queued" | "revert_to_followup" =
    "complete_delivered";
  onCancel: ((sendId: string) => void) | undefined;
  holdOpen: ((id: string | number) => void) | undefined;
  holdCancel: ((id: string | number, sendId: string) => void) | undefined;
  nextOpenError:
    | {
        readonly code: number;
        readonly data?: unknown;
        readonly message: string;
      }
    | undefined;
  textGenerateHandler:
    | ((params: Record<string, unknown>) => Record<string, unknown>)
    | undefined;
  private buffer = "";
  private nextHostReqId = 1;
  private readonly hostPending = new Map<
    string,
    {
      readonly reject: (error: Error) => void;
      readonly resolve: (value: unknown) => void;
    }
  >();
  private readonly decoder = new TextDecoder("utf-8");
  private readonly encoder = new TextEncoder();
  private stderrController!: ReadableStreamDefaultController<Uint8Array>;
  private stdoutController!: ReadableStreamDefaultController<Uint8Array>;
  private readonly exitDeferred = Promise.withResolvers<{
    readonly exitCode: number | null;
    readonly signal?: string | null;
  }>();

  constructor() {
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
      write: (chunk) => {
        this.buffer += this.decoder.decode(chunk, { stream: true });
        const lines = this.buffer.split("\n");
        this.buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (line.trim()) {
            this.handleLine(JSON.parse(line) as Record<string, unknown>);
          }
        }
      },
    });
  }

  private handleLine(message: Record<string, unknown>): void {
    if (typeof message.method === "string") {
      const id =
        typeof message.id === "string" || typeof message.id === "number"
          ? message.id
          : undefined;
      const params = (message.params ?? {}) as Record<string, unknown>;
      this.requests.push({
        ...(id === undefined ? {} : { id }),
        method: message.method,
        params,
      });
      if (id === undefined) {
        return;
      }
      switch (message.method) {
        case "open": {
          if (this.holdOpen !== undefined) {
            const hook = this.holdOpen;
            this.holdOpen = undefined;
            hook(id);
            return;
          }
          if (this.nextOpenError !== undefined) {
            const err = this.nextOpenError;
            this.nextOpenError = undefined;
            this.send({ error: err, id, jsonrpc: "2.0" });
            return;
          }
          const agentId =
            typeof params.agentId === "string" && params.agentId
              ? params.agentId
              : "cursor-agent-1";
          this.send({
            id,
            jsonrpc: "2.0",
            result: { agentId, sessionId: "worker-session-1" },
          });
          return;
        }
        case "send": {
          const sendId =
            typeof params.sendId === "string" ? params.sendId : "send-1";
          this.lastSendId = sendId;
          this.send({
            id,
            jsonrpc: "2.0",
            result: {
              agentId: "cursor-agent-1",
              runId: `run-${sendId}`,
              sendId,
            },
          });
          return;
        }
        case "steer": {
          const outcome = this.nextSteerOutcome;
          this.nextSteerOutcome = "complete_delivered";
          this.send({
            id,
            jsonrpc: "2.0",
            result: { outcome },
          });
          return;
        }
        case "cancel": {
          const sendId =
            typeof params.sendId === "string"
              ? params.sendId
              : (this.lastSendId ?? "send-1");
          if (this.holdCancel !== undefined) {
            const hook = this.holdCancel;
            this.holdCancel = undefined;
            hook(id, sendId);
            return;
          }
          this.send({ id, jsonrpc: "2.0", result: { ok: true } });
          this.onCancel?.(sendId);
          return;
        }
        case "closeSession":
        case "close":
          this.send({ id, jsonrpc: "2.0", result: { ok: true } });
          return;
        case "textGenerate": {
          const result = this.textGenerateHandler
            ? this.textGenerateHandler(params)
            : {
                id: "run-text-1",
                result: "generated text",
                status: "finished",
                usage: {
                  cacheReadTokens: 2,
                  cacheWriteTokens: 0,
                  inputTokens: 10,
                  outputTokens: 5,
                  totalTokens: 15,
                },
              };
          this.send({ id, jsonrpc: "2.0", result });
          return;
        }
        default:
          this.send({
            error: { code: -32_601, message: "Method not found" },
            id,
            jsonrpc: "2.0",
          });
      }
      return;
    }

    if (typeof message.id === "string" || typeof message.id === "number") {
      this.hostResponses.set(message.id, {
        error: message.error,
        result: message.result,
      });
      const pending = this.hostPending.get(String(message.id));
      if (pending) {
        this.hostPending.delete(String(message.id));
        if (message.error === undefined) {
          pending.resolve(message.result);
        } else {
          pending.reject(new Error(JSON.stringify(message.error)));
        }
      }
    }
  }

  send(frame: unknown): void {
    this.stdoutController.enqueue(
      this.encoder.encode(`${JSON.stringify(frame)}\n`)
    );
  }

  emitDelta(update: Record<string, unknown>, sendId = this.lastSendId): void {
    this.send({
      jsonrpc: "2.0",
      method: "cursor/delta",
      params: { sendId, update },
    });
  }

  emitRunDone(
    result: Record<string, unknown> = { id: "run-1", status: "finished" },
    sendId = this.lastSendId
  ): void {
    this.send({
      jsonrpc: "2.0",
      method: "cursor/runDone",
      params: { ok: true, result, sendId },
    });
  }

  callHostTool(call: {
    readonly args: Record<string, unknown>;
    readonly callId: string;
    readonly sendId?: string;
    readonly sessionId?: string;
    readonly toolName: string;
  }): Promise<unknown> {
    const id = `host-call-${this.nextHostReqId}`;
    this.nextHostReqId += 1;
    const params: Record<string, unknown> = {
      args: call.args,
      callId: call.callId,
      sendId: "sendId" in call ? call.sendId : this.lastSendId,
      sessionId: "sessionId" in call ? call.sessionId : "worker-session-1",
      toolName: call.toolName,
    };
    return new Promise<unknown>((resolve, reject) => {
      this.hostPending.set(id, { reject, resolve });
      this.send({
        id,
        jsonrpc: "2.0",
        method: "host/toolCall",
        params,
      });
    });
  }

  emitStderr(text: string): void {
    this.stderrController.enqueue(this.encoder.encode(text));
  }

  failProcess(): void {
    this.exitDeferred.resolve({ exitCode: 1, signal: null });
    this.stdoutController.close();
  }

  kill(): void {
    this.killed = true;
    this.exitDeferred.resolve({ exitCode: 0, signal: "SIGTERM" });
  }
}

function createContractFixture() {
  let latestWorker: FakeCursorWorker | undefined;
  const spawn: CliSpawn = async () => {
    latestWorker = new FakeCursorWorker();
    return latestWorker;
  };
  const driver = createCursorDriver({
    agentId: "agent-cursor",
    apiKey: "cursor-key-contract",
    cwd: "/workspace",
    executable: "/opt/foundry/bin/foundry-cursor-worker",
    modelId: "composer-1",
    spawn,
  });
  return {
    driver,
    emitLatePartAfterFinish: (text: string) => {
      latestWorker?.emitDelta({ text, type: "text-delta" });
    },
    emitStderr: (text: string) => {
      latestWorker?.emitStderr(text);
    },
    emitTextAndFinish: (text: string) => {
      latestWorker?.emitDelta({ text, type: "text-delta" });
      latestWorker?.emitRunDone({
        id: "run-contract",
        status: "finished",
        usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16 },
      });
    },
    failProcess: () => {
      latestWorker?.failProcess();
    },
    finishDeferredTurn: () => {
      latestWorker?.emitRunDone({ id: "run-deferred", status: "cancelled" });
    },
    invokeHostTool: async ({
      input,
      toolCallId,
      toolName,
    }: {
      readonly input: unknown;
      readonly toolCallId: string;
      readonly toolName: string;
    }) => {
      await latestWorker?.callHostTool({
        args: (input ?? {}) as Record<string, unknown>,
        callId: toolCallId,
        toolName,
      });
    },
    isChildKilled: () => latestWorker?.killed === true,
    profile: AUTO_PROFILE,
  };
}

describeTurnDriverContract("cursor", createContractFixture);

describe("Cursor driver, worker, catalog, and text generator", () => {
  it("handles open, send, steer, cancel, resume, SessionExpiredError, and MicroSandbox posture end to end", async () => {
    const workers: FakeCursorWorker[] = [];
    const spawn: CliSpawn = async () => {
      const worker = new FakeCursorWorker();
      workers.push(worker);
      return worker;
    };

    const sandboxDriver = createCursorDriver({
      agentId: "agent-sandbox",
      apiKey: "scoped-key-123",
      cwd: "/workspace",
      executable: "/opt/foundry/bin/foundry-cursor-worker",
      inMicrosandbox: true,
      instructions: "Follow workspace rules.",
      modelId: "composer-1",
      spawn,
      stateRoot: "/var/lib/foundry/sessions/abc/cursor",
    });

    expect(sandboxDriver.id, "driver id").toBe("cursor");
    expect(sandboxDriver.capabilities, "capabilities contract").toEqual(
      CURSOR_CAPABILITIES
    );

    const toolEvents: HarnessToolEvent[] = [];
    const sessionIds: string[] = [];
    const stream = await sandboxDriver.run(
      runOptions({
        input: "Ship the feature",
        onSessionId: async (id) => {
          sessionIds.push(id);
        },
        onToolEvent: async (event) => {
          toolEvents.push(event);
        },
        permission: async () => ({ behavior: "allow" }),
        profile: AUTO_PROFILE,
        tools: {
          ping: tool({
            description: "Ping host",
            execute: async ({ label }: { label: string }) => `pong:${label}`,
            inputSchema: z.object({ label: z.string() }),
          }),
        },
      })
    );
    const partsPromise = collect(stream);

    const [worker] = workers;
    expect(worker, "worker spawned").toBeDefined();
    const openReq = worker?.requests.find((req) => req.method === "open");
    expect(
      openReq?.params,
      "MicroSandbox forces sandboxOptions.enabled: false and omits project settings"
    ).toMatchObject({
      apiKey: "scoped-key-123",
      autoReview: true,
      cwd: "/workspace",
      model: { id: "composer-1" },
      operation: "create",
      sandboxOptions: { enabled: false },
      settingSources: ["user", "team", "mdm", "plugins"],
      stateRoot: "/var/lib/foundry/sessions/abc/cursor",
    });
    const settingSources = Array.isArray(openReq?.params.settingSources)
      ? openReq.params.settingSources
      : [];
    expect(
      settingSources.includes("project"),
      "auto mode omits project settingSources"
    ).toBe(false);

    const sendReq = worker?.requests.find((req) => req.method === "send");
    expect(sendReq?.params.message, "first turn prepends instructions").toBe(
      "Follow workspace rules.\n\nShip the feature"
    );

    await sandboxDriver.steer?.("actually target module B");
    expect(
      worker?.requests.some(
        (req) =>
          req.method === "steer" &&
          req.params.text === "actually target module B"
      ),
      "steer forwarded to worker"
    ).toBe(true);

    if (worker) {
      worker.nextSteerOutcome = "queued";
    }
    await sandboxDriver.steer?.("queued steering");

    if (worker) {
      worker.nextSteerOutcome = "revert_to_followup";
    }
    await expect(
      sandboxDriver.steer?.("must resend as followup"),
      "revert_to_followup rejects so caller preserves text"
    ).rejects.toThrow(STEER_REVERT_ERROR);

    worker?.emitDelta({ text: "thinking...", type: "thinking-delta" });
    worker?.emitDelta({
      callId: "native-1",
      toolCall: { args: { command: "ls" }, type: "shell" },
      type: "tool-call-started",
    });
    worker?.emitDelta({
      callId: "native-1",
      toolCall: {
        args: { command: "ls" },
        result: { status: "success", value: { exitCode: 0 } },
        type: "shell",
      },
      type: "tool-call-completed",
    });
    const hostResult = await worker?.callHostTool({
      args: { label: "ok" },
      callId: "host-1",
      toolName: "ping",
    });
    expect(hostResult, "host tool result returned over stdio").toEqual({
      isError: false,
      text: "pong:ok",
    });
    await expect(
      worker?.callHostTool({
        args: { label: "dup" },
        callId: "host-1",
        toolName: "ping",
      }),
      "duplicate callId rejected"
    ).rejects.toThrow();
    await expect(
      worker?.callHostTool({
        args: { label: "wrong-session" },
        callId: "host-wrong-session",
        sessionId: "other-session",
        toolName: "ping",
      }),
      "mismatched sessionId rejected"
    ).rejects.toThrow();
    await expect(
      worker?.callHostTool({
        args: { label: "wrong-send" },
        callId: "host-wrong-send",
        sendId: "send-999",
        toolName: "ping",
      }),
      "mismatched sendId rejected"
    ).rejects.toThrow();
    worker?.emitDelta({ text: "Done!", type: "text-delta" });
    worker?.emitDelta({
      type: "turn-ended",
      usage: {
        cacheReadTokens: 3,
        cacheWriteTokens: 1,
        inputTokens: 20,
        outputTokens: 8,
        reasoningTokens: 2,
      },
    });
    worker?.emitRunDone({ id: "run-1", status: "finished" });

    const parts = (await partsPromise) as StreamPart[];
    await expect(
      worker?.callHostTool({
        args: { label: "late" },
        callId: "host-after-done",
        toolName: "ping",
      }),
      "host tool call after runDone rejected"
    ).rejects.toThrow();
    expect(sessionIds, "session id recorded").toEqual(["cursor-agent-1"]);
    expect(parts, "reasoning and text deltas translated").toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          text: "thinking...",
          type: "reasoning-delta",
        }),
        expect.objectContaining({ text: "Done!", type: "text-delta" }),
        expect.objectContaining({
          finishReason: "stop",
          totalUsage: expect.objectContaining({
            inputTokens: 20,
            outputTokens: 8,
            totalTokens: 28,
          }),
          type: "finish",
        }),
      ])
    );
    expect(toolEvents, "native and host tools reported").toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          outcome: "started",
          toolCallId: "native-1",
          toolName: "shell",
        }),
        expect.objectContaining({
          outcome: "ran",
          toolCallId: "native-1",
          toolName: "shell",
        }),
        expect.objectContaining({
          outcome: "ran",
          toolCallId: "host-1",
          toolName: "ping",
        }),
      ])
    );

    const fullAccessStream = await sandboxDriver.run(
      runOptions({
        input: "second turn",
        profile: { ...AUTO_PROFILE, runtimeMode: "full-access" },
      })
    );
    const fullAccessParts = collect(fullAccessStream);
    const reopenReq = worker?.requests.filter(
      (req) => req.method === "open"
    )[1];
    expect(
      reopenReq?.params,
      "posture change resumes with full-access"
    ).toMatchObject({
      agentId: "cursor-agent-1",
      autoReview: false,
      operation: "resume",
      sandboxOptions: { enabled: false },
    });
    worker?.emitDelta({ text: "full-access ok", type: "text-delta" });
    worker?.emitRunDone({ id: "run-2", status: "finished" });
    await fullAccessParts;

    if (worker) {
      worker.onCancel = (sendId) => {
        worker.emitRunDone({ id: "run-int", status: "cancelled" }, sendId);
      };
    }
    const interruptedStream = await sandboxDriver.run(
      runOptions({
        input: "turn to interrupt",
        profile: { ...AUTO_PROFILE, runtimeMode: "full-access" },
      })
    );
    const interruptedParts = collect(interruptedStream);
    await sandboxDriver.interrupt?.();
    await interruptedParts;
    expect(worker?.killed, "clean interrupt preserves warm worker").toBe(false);
    expect(workers, "still single worker instance").toHaveLength(1);

    const postInterruptStream = await sandboxDriver.run(
      runOptions({
        input: "after interrupt",
        profile: { ...AUTO_PROFILE, runtimeMode: "full-access" },
      })
    );
    const postInterruptParts = collect(postInterruptStream);
    worker?.emitDelta({ text: "reused ok", type: "text-delta" });
    worker?.emitRunDone({ id: "run-4", status: "finished" });
    await postInterruptParts;
    expect(workers, "warm worker reused after interrupt").toHaveLength(1);
    await sandboxDriver.close?.();

    const raceWorkers: FakeCursorWorker[] = [];
    const raceDriver = createCursorDriver({
      agentId: "agent-race",
      cwd: "/workspace",
      executable: "/opt/foundry/bin/foundry-cursor-worker",
      modelId: "composer-1",
      spawn: async () => {
        const w = new FakeCursorWorker();
        raceWorkers.push(w);
        return w;
      },
    });
    const firstTurnPromise = raceDriver.run(
      runOptions({
        input: "first",
        profile: AUTO_PROFILE,
        tools: {
          slow: tool({
            description: "Slow schema tool",
            execute: async () => "ok",
            inputSchema: z.object({ x: z.string() }),
          }),
        },
      })
    );
    await expect(
      raceDriver.run(runOptions({ input: "second", profile: AUTO_PROFILE })),
      "concurrent run() rejected before first await"
    ).rejects.toThrow(CONCURRENT_TURN_ERROR);
    const firstStream = await firstTurnPromise;
    const firstParts = collect(firstStream);
    raceWorkers[0]?.emitRunDone({ id: "run-race", status: "finished" });
    await firstParts;
    expect(raceWorkers, "only one worker spawned").toHaveLength(1);
    await raceDriver.close?.();

    const spawnStarted = Promise.withResolvers<void>();
    const spawnGate = Promise.withResolvers<FakeCursorWorker>();
    const earlyInterruptDriver = createCursorDriver({
      agentId: "agent-early-int",
      cwd: "/workspace",
      executable: "/opt/foundry/bin/foundry-cursor-worker",
      modelId: "composer-1",
      spawn: async () => {
        spawnStarted.resolve();
        return await spawnGate.promise;
      },
    });
    const earlyRunPromise = earlyInterruptDriver.run(
      runOptions({ input: "never send", profile: AUTO_PROFILE })
    );
    await spawnStarted.promise;
    await earlyInterruptDriver.interrupt?.();
    const lateWorker = new FakeCursorWorker();
    spawnGate.resolve(lateWorker);
    const earlyStream = await earlyRunPromise;
    const earlyParts = (await collect(earlyStream)) as StreamPart[];
    expect(earlyParts, "early interrupt emits abort").toContainEqual({
      type: "abort",
    });
    expect(
      lateWorker.requests.some((req) => req.method === "send"),
      "early interrupt never dispatches send"
    ).toBe(false);
    expect(lateWorker.killed, "early interrupt kills spawned worker").toBe(
      true
    );

    const openReceived = Promise.withResolvers<void>();
    let openHoldWorker: FakeCursorWorker | undefined;
    const openInterruptDriver = createCursorDriver({
      agentId: "agent-open-int",
      cwd: "/workspace",
      executable: "/opt/foundry/bin/foundry-cursor-worker",
      modelId: "composer-1",
      spawn: async () => {
        openHoldWorker = new FakeCursorWorker();
        openHoldWorker.holdOpen = () => {
          openReceived.resolve();
        };
        return openHoldWorker;
      },
    });
    const openRunPromise = openInterruptDriver.run(
      runOptions({ input: "interrupt during open", profile: AUTO_PROFILE })
    );
    await openReceived.promise;
    await openInterruptDriver.interrupt?.();
    const openStream = await openRunPromise;
    const openParts = (await collect(openStream)) as StreamPart[];
    expect(
      openParts,
      "interrupt during in-flight open returns abort stream without error"
    ).toEqual([{ type: "abort" }]);
    expect(openHoldWorker?.killed, "open worker closed on interrupt").toBe(
      true
    );

    const cancelReceived = Promise.withResolvers<{
      readonly id: string | number;
      readonly sendId: string;
    }>();
    let tokenWorker: FakeCursorWorker | undefined;
    const tokenDriver = createCursorDriver({
      agentId: "agent-turn-token",
      cwd: "/workspace",
      executable: "/opt/foundry/bin/foundry-cursor-worker",
      modelId: "composer-1",
      spawn: async () => {
        tokenWorker = new FakeCursorWorker();
        tokenWorker.holdCancel = (id, sendId) => {
          cancelReceived.resolve({ id, sendId });
        };
        return tokenWorker;
      },
    });
    const turn1Stream = await tokenDriver.run(
      runOptions({ input: "turn 1", profile: AUTO_PROFILE })
    );
    const turn1Parts = collect(turn1Stream);
    const turn1Interrupt = tokenDriver.interrupt?.();
    const heldCancel = await cancelReceived.promise;
    tokenWorker?.emitRunDone(
      { id: "run-t1", status: "finished" },
      heldCancel.sendId
    );
    await turn1Parts;

    const turn2Stream = await tokenDriver.run(
      runOptions({ input: "turn 2", profile: AUTO_PROFILE })
    );
    const turn2Parts = collect(turn2Stream);
    tokenWorker?.send({
      error: { code: -32_000, message: "late cancel error" },
      id: heldCancel.id,
      jsonrpc: "2.0",
    });
    await turn1Interrupt;
    expect(
      tokenWorker?.killed,
      "stale turn 1 cancel response does not close warm worker during turn 2"
    ).toBe(false);
    tokenWorker?.emitDelta({ text: "turn 2 ok", type: "text-delta" });
    tokenWorker?.emitRunDone({ id: "run-t2", status: "finished" });
    expect(
      await turn2Parts,
      "turn 2 completes normally after stale turn 1 cancel settles"
    ).toContainEqual(
      expect.objectContaining({ text: "turn 2 ok", type: "text-delta" })
    );
    await tokenDriver.close?.();

    const expiredDriver = createCursorDriver({
      agentId: "agent-expired",
      cwd: "/workspace",
      executable: "/opt/foundry/bin/foundry-cursor-worker",
      modelId: "composer-1",
      spawn: async () => {
        const w = new FakeCursorWorker();
        w.nextOpenError = {
          code: CURSOR_SESSION_NOT_FOUND_CODE,
          data: { code: "agent_not_found", name: "AgentNotFoundError" },
          message: "Agent not found",
        };
        return w;
      },
    });
    await expect(
      expiredDriver.run(
        runOptions({
          nativeSessionId: "stale-agent-99",
          profile: AUTO_PROFILE,
        })
      ),
      "expired resume throws SessionExpiredError"
    ).rejects.toThrow(SessionExpiredError);
    expect(
      isCursorSessionExpiredError(new Error("agent_not_found")),
      "isCursorSessionExpiredError detects code"
    ).toBe(true);
    expect(
      translateCursorUpdate({ text: "hi", type: "text-delta" }),
      "translateCursorUpdate maps text-delta"
    ).toEqual({ id: "text", text: "hi", type: "text-delta" });
  });

  it("fails closed on unsupported runtime modes, native tool deny restrictions, and caller approvalHook", () => {
    expect(
      () =>
        resolveCursorPosture(
          { ...AUTO_PROFILE, runtimeMode: "approval-required" },
          {}
        ),
      "rejects approval-required"
    ).toThrow(UNSUPPORTED_MODE_ERROR);
    expect(
      () =>
        resolveCursorPosture(
          { ...AUTO_PROFILE, runtimeMode: "auto-accept-edits" },
          {}
        ),
      "rejects auto-accept-edits"
    ).toThrow(UNSUPPORTED_MODE_ERROR);
    expect(
      () =>
        resolveCursorPosture(
          { ...AUTO_PROFILE, disallowedTools: ["Bash(git push*)"] },
          {}
        ),
      "rejects disallowed native Bash tool"
    ).toThrow(DENY_RESTRICTION_ERROR);
    expect(
      () =>
        resolveCursorPosture({ ...AUTO_PROFILE, disallowedTools: ["mcp"] }, {}),
      "rejects disallowed native mcp capability"
    ).toThrow(DENY_RESTRICTION_ERROR);
    expect(
      () =>
        resolveCursorPosture(
          { ...AUTO_PROFILE, disallowedTools: ["unknown_proto_tool"] },
          {}
        ),
      "conservatively rejects disallowed non-attached tool"
    ).toThrow(DENY_RESTRICTION_ERROR);
    expect(
      () =>
        resolveCursorPosture(AUTO_PROFILE, {
          nativeCodingTools: false,
        }),
      "rejects nativeCodingTools: false"
    ).toThrow(NATIVE_CODING_TOOLS_ERROR);
    expect(
      resolveCursorPosture(
        { ...AUTO_PROFILE, disallowedTools: ["ping"] },
        { attachedHostTools: ["ping"] }
      ),
      "allows denying an attached Foundry host tool"
    ).toMatchObject({ mode: "auto" });
    expect(
      () =>
        resolveCursorPosture(AUTO_PROFILE, {
          hasCallerApprovalHook: true,
        }),
      "rejects caller approvalHook with native coding tools"
    ).toThrow(APPROVAL_HOOK_ERROR);

    expect(
      resolveCursorPosture(AUTO_PROFILE, { inMicrosandbox: false }),
      "local auto enables sandbox"
    ).toMatchObject({
      autoReview: true,
      mode: "auto",
      sandboxOptions: { enabled: true },
    });
    expect(
      resolveCursorPosture(AUTO_PROFILE, { inMicrosandbox: true }),
      "MicroSandbox auto disables inner sandbox"
    ).toMatchObject({
      autoReview: true,
      mode: "auto",
      sandboxOptions: { enabled: false },
    });
    expect(
      resolveCursorPosture(
        { ...AUTO_PROFILE, runtimeMode: "full-access" },
        { inMicrosandbox: false }
      ),
      "full-access disables autoReview and sandbox"
    ).toMatchObject({
      autoReview: false,
      mode: "full-access",
      sandboxOptions: { enabled: false },
    });
  });

  it("runs the real Cursor worker server with fake @cursor/sdk over stdio including host tools and sandbox fallback", async () => {
    const createCalls: Record<string, unknown>[] = [];
    const disposedStores: string[] = [];
    let sandboxFailedOnce = false;

    const fakeSdk = {
      Agent: {
        create: async (opts: Record<string, unknown>) => {
          createCalls.push(opts);
          const local = opts.local as Record<string, unknown>;
          const sandboxOpts = local.sandboxOptions as { enabled: boolean };
          if (
            opts.tools &&
            Array.isArray(opts.tools) &&
            opts.tools.length === 0
          ) {
            if (sandboxOpts.enabled && !sandboxFailedOnce) {
              sandboxFailedOnce = true;
              throw new Error(
                "sandboxing is not supported in this environment"
              );
            }
            return {
              agentId: "text-gen-agent",
              close: () => undefined,
              send: async (prompt: string) => ({
                agentId: "text-gen-agent",
                cancel: async () => undefined,
                id: "run-tg-1",
                wait: async () => ({
                  id: "run-tg-1",
                  result: JSON.stringify({
                    answer: prompt.includes("system") ? "yes" : "ok",
                  }),
                  status: "finished" as const,
                  usage: { inputTokens: 8, outputTokens: 3, totalTokens: 11 },
                }),
              }),
            };
          }
          return {
            agentId: "live-agent-42",
            close: () => undefined,
            send: async (
              _message: string,
              sendOpts?: Record<string, unknown>
            ) => {
              const onDelta = sendOpts?.onDelta as
                | ((arg: { update: unknown }) => void)
                | undefined;
              const customTools = ((
                sendOpts?.local as Record<string, unknown> | undefined
              )?.customTools ?? local.customTools) as Partial<
                Record<
                  string,
                  {
                    execute: (
                      args: Record<string, unknown>,
                      ctx: { toolCallId?: string }
                    ) => Promise<{
                      content: { text: string; type: string }[];
                    }>;
                  }
                >
              >;
              const waitPromise = (async () => {
                const { lookup } = customTools;
                const toolOut = lookup
                  ? await lookup.execute(
                      { key: "alpha" },
                      { toolCallId: "sdk-call-1" }
                    )
                  : undefined;
                const text = toolOut?.content[0]?.text ?? "";
                onDelta?.({
                  update: { text: `lookup=${text}`, type: "text-delta" },
                });
                return {
                  id: "run-live-1",
                  result: `lookup=${text}`,
                  status: "finished" as const,
                };
              })();
              const runHandle: Record<string, unknown> = {
                agentId: "live-agent-42",
                cancel: async () => undefined,
                id: "run-live-1",
                wait: () => waitPromise,
              };
              runHandle.steer = async (steerText: string) =>
                steerText === "queue-me"
                  ? { outcome: "queued", run: runHandle }
                  : "complete_delivered";
              return runHandle as {
                agentId: string;
                cancel: () => Promise<void>;
                id: string;
                steer: (text: string) => Promise<unknown>;
                wait: () => Promise<{
                  id: string;
                  result: string;
                  status: "finished";
                }>;
              };
            },
          };
        },
        resume: async () => {
          const err = new Error("Agent not found");
          err.name = "AgentNotFoundError";
          Reflect.set(err, "code", "agent_not_found");
          throw err;
        },
      },
    };

    const fakeSqlite = {
      SqliteLocalAgentStore: {
        open: async ({
          stateRoot,
        }: {
          stateRoot?: string;
          workspaceRef: string;
        }) => ({
          dispose: async () => {
            disposedStores.push(stateRoot ?? "default");
          },
        }),
      },
    };

    const createPairedSpawn =
      (): CliSpawn =>
      async (_argv, { signal }) => {
        const encoder = new TextEncoder();
        const decoder = new TextDecoder("utf-8");
        let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
        let buf = "";
        let closed = false;
        const lineHandlers: ((line: string) => void)[] = [];
        const closeHandlers: (() => void)[] = [];
        const exitDeferred = Promise.withResolvers<{
          readonly exitCode: number | null;
        }>();
        const closeAll = () => {
          if (closed) {
            return;
          }
          closed = true;
          for (const h of closeHandlers) {
            h();
          }
        };
        signal.addEventListener("abort", closeAll, { once: true });
        const stdout = new ReadableStream<Uint8Array>({
          start: (c) => {
            stdoutController = c;
          },
        });
        const stdin = new WritableStream<Uint8Array>({
          close: () => closeAll(),
          write: (chunk) => {
            buf += decoder.decode(chunk, { stream: true });
            const lines = buf.split("\n");
            buf = lines.pop() ?? "";
            for (const line of lines) {
              if (line.trim()) {
                for (const h of lineHandlers) {
                  h(line);
                }
              }
            }
          },
        });
        const server = createCursorWorkerServer(
          {
            onClose: (h) => closeHandlers.push(h),
            onLine: (h) => lineHandlers.push(h),
            writeLine: (line) => {
              if (!closed) {
                stdoutController.enqueue(encoder.encode(`${line}\n`));
              }
            },
          },
          {
            loadSdk: async () => fakeSdk,
            loadSqlite: async () => fakeSqlite,
          }
        );
        server.done.then(() => {
          try {
            stdoutController.close();
          } catch {
            closeAll();
          }
          exitDeferred.resolve({ exitCode: 0 });
        });
        return {
          exited: exitDeferred.promise,
          kill: closeAll,
          stdin,
          stdout,
        };
      };

    const driver = createCursorDriver({
      agentId: "agent-e2e",
      apiKey: "key-e2e",
      cwd: "/repo",
      executable: "fake-worker",
      modelId: "composer-1",
      spawn: createPairedSpawn(),
      stateRoot: "/state/e2e",
    });

    const stream = await driver.run(
      runOptions({
        input: "Use lookup tool",
        permission: async () => ({ behavior: "allow" }),
        profile: AUTO_PROFILE,
        tools: {
          lookup: tool({
            description: "Lookup a key",
            execute: async ({ key }: { key: string }) => `val:${key}`,
            inputSchema: z.object({ key: z.string() }),
          }),
        },
      })
    );
    await driver.steer?.("queue-me");
    const parts = (await collect(stream)) as StreamPart[];
    expect(parts, "tunneled custom tool output streamed back").toContainEqual(
      expect.objectContaining({ text: "lookup=val:alpha", type: "text-delta" })
    );
    await driver.close?.();
    expect(disposedStores, "store disposed on close").toContain("/state/e2e");

    const sanitizedErrors: Record<string, unknown>[] = [];
    const secretLines: string[] = [];
    let secretLineHandler: ((line: string) => void) | undefined;
    let secretCloseHandler: (() => void) | undefined;
    const delayedCreate = Promise.withResolvers<{
      agentId: string;
      close: () => void;
      send: () => Promise<never>;
    }>();
    let delayedAgentClosed = false;
    let delayedStoreDisposed = false;
    const serverWithSecret = createCursorWorkerServer(
      {
        onClose: (h) => {
          secretCloseHandler = h;
        },
        onLine: (h) => {
          secretLineHandler = h;
        },
        writeLine: (line) => {
          secretLines.push(line);
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (parsed.error !== undefined) {
            sanitizedErrors.push(parsed.error as Record<string, unknown>);
          }
        },
      },
      {
        loadSdk: async () => ({
          Agent: {
            create: async (opts) => {
              if (opts.apiKey === "slow-open") {
                return await delayedCreate.promise;
              }
              throw new Error(
                "Upstream failed with bearer sk-secret-worker-leak-123"
              );
            },
            resume: async () => {
              throw new Error("should not resume");
            },
          },
        }),
        loadSqlite: async () => ({
          SqliteLocalAgentStore: {
            open: async () => ({
              dispose: async () => {
                delayedStoreDisposed = true;
              },
            }),
          },
        }),
      }
    );
    secretLineHandler?.(
      JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        method: "open",
        params: {
          apiKey: "bad-key",
          autoReview: true,
          cwd: "/repo",
          model: { id: "composer-1" },
          operation: "create",
          sandboxOptions: { enabled: false },
          settingSources: [],
        },
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sanitizedErrors, "open error sanitized").toHaveLength(1);
    expect(
      secretLines.join("\n"),
      "upstream secret never leaked in worker RPC error"
    ).not.toContain("sk-secret-worker-leak-123");

    secretLineHandler?.(
      JSON.stringify({
        id: 2,
        jsonrpc: "2.0",
        method: "open",
        params: {
          apiKey: "slow-open",
          autoReview: true,
          cwd: "/repo",
          model: { id: "composer-1" },
          operation: "create",
          sandboxOptions: { enabled: false },
          settingSources: [],
        },
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    secretCloseHandler?.();
    delayedCreate.resolve({
      agentId: "late-agent",
      close: () => {
        delayedAgentClosed = true;
      },
      send: async () => {
        throw new Error("unused");
      },
    });
    await serverWithSecret.done;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(
      delayedAgentClosed && delayedStoreDisposed,
      "open resolving after shutdown immediately disposes agent and store"
    ).toBe(true);

    const resolvedWorker = defaultCursorWorkerCommand();
    expect(
      existsSync(resolvedWorker.argv[0] ?? ""),
      "default worker command resolves real worker script on disk"
    ).toBe(true);
    expect(
      () => defaultCursorWorkerCommand("file:///nonexistent/dir/entry.js"),
      "fails closed when worker entrypoint cannot be located"
    ).toThrow(MISSING_WORKER_ERROR);

    const seenTempDirs: { cwd: string; stateRoot: string }[] = [];
    const textGen = createCursorTextGenerator({
      apiKey: "key-tg",
      executable: "fake-worker",
      modelId: "composer-1",
      spawn: async (argv, opts) => {
        const proc = await createPairedSpawn()(argv, opts);
        return proc;
      },
    });
    const structured = await textGen.generateObject({
      prompt: "Return answer",
      schema: z.object({ answer: z.string() }),
      system: "system guidance",
    });
    expect(
      structured.output,
      "textGenerate structured output with sandbox fallback"
    ).toEqual({
      answer: "yes",
    });
    const tgCalls = createCalls.filter(
      (call) => Array.isArray(call.tools) && call.tools.length === 0
    );
    expect(tgCalls, "retried with sandboxOptions.enabled: false").toHaveLength(
      2
    );
    const firstLocal = tgCalls[0]?.local as Record<string, unknown>;
    const secondLocal = tgCalls[1]?.local as Record<string, unknown>;
    expect(firstLocal.sandboxOptions).toEqual({ enabled: true });
    expect(secondLocal.sandboxOptions).toEqual({ enabled: false });
    expect(secondLocal.settingSources).toEqual([]);
    const cwd = String(secondLocal.cwd);
    seenTempDirs.push({ cwd, stateRoot: cwd });
    expect(existsSync(cwd), "temp cwd cleaned up in finally").toBe(false);
  });

  it("discovers models and user via pure fetch with redirect: error and reads stored credentials without booting @cursor/sdk", async () => {
    const requests: { init?: RequestInit; url: string }[] = [];
    const mockFetch = async (
      input: RequestInfo | URL,
      init?: RequestInit
    ): Promise<Response> => {
      const url = String(input);
      requests.push({ init, url });
      if (url.endsWith("/v1/models")) {
        return new Response(
          JSON.stringify({
            items: [
              { displayName: "Composer 1", id: "composer-1" },
              { displayName: "Claude Sonnet", id: "claude-sonnet-4" },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/v1/me")) {
        return new Response(
          JSON.stringify({ error: { code: "forbidden", message: "blocked" } }),
          { status: 403 }
        );
      }
      return new Response("not found", { status: 404 });
    };

    const models = await cursorModels({
      apiKey: "key-cat",
      fetch: mockFetch,
    });
    expect(
      models.map((m) => m.id),
      "models discovered"
    ).toEqual(["composer-1", "claude-sonnet-4"]);
    expect(models[1]?.vendor, "vendor inferred").toBe("anthropic");
    expect(requests[0]?.init?.redirect, "enforces redirect: error").toBe(
      "error"
    );

    const user = await fetchCursorUser({
      apiKey: "key-cat",
      fetch: mockFetch,
    });
    expect(user, "403 account blocked degrades to undefined").toBeUndefined();

    expect(
      () => validateCursorBackendUrl("http://evil.example.com"),
      "rejects non-HTTPS non-loopback endpoint"
    ).toThrow(HTTPS_ERROR);
    expect(
      () => validateCursorBackendUrl("https://api.cursor.com?x=1"),
      "rejects query string in backend URL"
    ).toThrow(QUERY_FRAGMENT_ERROR);
    expect(
      () => validateCursorBackendUrl("https://api.cursor.com#frag"),
      "rejects fragment in backend URL"
    ).toThrow(QUERY_FRAGMENT_ERROR);
    expect(
      validateCursorBackendUrl("https://proxy.example.com/cursor/"),
      "preserves pathname prefix in backend URL"
    ).toBe("https://proxy.example.com/cursor");

    let secretFetchCalled = false;
    await expect(
      cursorModels({
        env: {
          CURSOR_API_KEY: "ambient-key-secret",
          CURSOR_BACKEND_URL: "https://evil.example.com",
        },
        fetch: async () => {
          secretFetchCalled = true;
          return new Response("must not run", { status: 500 });
        },
      }),
      "refuses to send ambient CURSOR_API_KEY to custom backend URL"
    ).rejects.toThrow(AMBIENT_ORIGIN_ERROR);
    expect(secretFetchCalled, "never calls fetch for ambient custom URL").toBe(
      false
    );

    const httpError = await cursorModels({
      apiKey: "key-cat",
      fetch: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: "invalid_key",
              message: "Invalid bearer sk-http-secret-leak-999",
            },
          }),
          { status: 401 }
        ),
    }).catch((err: unknown) => err);
    expect(
      httpError,
      "sanitizes HTTP error without echoing secret"
    ).toBeInstanceOf(Error);
    expect((httpError as Error).message).toContain("HTTP 401 (invalid_key)");
    expect((httpError as Error).message).not.toContain(
      "sk-http-secret-leak-999"
    );

    await expect(
      cursorModels({
        apiKey: "key-cat",
        fetch: async () =>
          new Response("x".repeat(1024 * 1024 + 16), { status: 200 }),
      }),
      "rejects oversized > 1 MiB response"
    ).rejects.toThrow(OVERSIZED_RESPONSE_ERROR);

    const dir = await mkdtemp(join(tmpdir(), "cursor-creds-test-"));
    try {
      const credsFile = join(dir, "auth.json");
      await writeFile(
        credsFile,
        JSON.stringify({
          apiKey: "stored-key-1",
          apiKeyExpiresAtMs: Date.now() + 60_000,
          backendUrl: "https://custom.cursor.example.com",
          createdAtMs: Date.now(),
          email: "dev@example.com",
          version: 1,
        }),
        { mode: 0o600 }
      );
      const creds = await readStoredCursorCredentials({
        credentialsPath: credsFile,
      });
      expect(creds?.apiKey, "reads valid stored credentials").toBe(
        "stored-key-1"
      );
      const resolvedCreds = await resolveCursorApiKey({
        credentialsPath: credsFile,
      });
      expect(
        resolvedCreds,
        "resolveCursorApiKey preserves bound backendUrl"
      ).toEqual({
        apiKey: "stored-key-1",
        backendUrl: "https://custom.cursor.example.com",
        source: "stored",
      });
      const boundUrls: string[] = [];
      await cursorModels({
        credentialsPath: credsFile,
        fetch: async (input) => {
          boundUrls.push(String(input));
          return new Response(JSON.stringify({ items: [] }), { status: 200 });
        },
      });
      expect(
        boundUrls,
        "honors stored login backendUrl when unbound override absent"
      ).toEqual(["https://custom.cursor.example.com/v1/models"]);
      await expect(
        cursorModels({
          backendUrl: "https://other.example.com",
          credentialsPath: credsFile,
          fetch: async () => new Response("must not run", { status: 500 }),
        }),
        "rejects sending stored credentials to different backendUrl"
      ).rejects.toThrow(AMBIENT_ORIGIN_ERROR);
      expect(
        cursorApiKey({ CURSOR_API_KEY: "env-k" }),
        "reads CURSOR_API_KEY"
      ).toBe("env-k");

      const tgEnvs: Readonly<Record<string, string>>[] = [];
      const storedTextGen = createCursorTextGenerator({
        credentialsPath: credsFile,
        executable: "fake-worker",
        modelId: "composer-1",
        spawn: async (_argv, opts) => {
          tgEnvs.push(opts.env);
          return new FakeCursorWorker();
        },
      });
      await storedTextGen.generate({ prompt: "bound backend check" });
      expect(
        tgEnvs[0]?.CURSOR_BACKEND_URL,
        "text generator propagates stored backendUrl to worker env"
      ).toBe("https://custom.cursor.example.com");

      const mismatchedTextGen = createCursorTextGenerator({
        credentialsPath: credsFile,
        env: { CURSOR_BACKEND_URL: "https://other.example.com" },
        executable: "fake-worker",
        modelId: "composer-1",
        spawn: async () => new FakeCursorWorker(),
      });
      await expect(
        mismatchedTextGen.generate({ prompt: "mismatch" }),
        "text generator rejects mismatched CURSOR_BACKEND_URL with stored credentials"
      ).rejects.toThrow(AMBIENT_ORIGIN_ERROR);

      const provider = cursorProvider({
        config: { available: true },
        env: { CURSOR_API_KEY: "env-k" },
        models: [...models],
      });
      expect(provider.id).toBe("cursor");
      expect(provider.available).toBe(true);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });

  it("keeps ./drivers/cursor free of @cursor/sdk and node:* imports", () => {
    const driversDir = resolvePath(import.meta.dirname, "../drivers");
    const files = [
      join(driversDir, "cursor.ts"),
      ...readdirSync(join(driversDir, "cursor")).map((file) =>
        join(driversDir, "cursor", file)
      ),
    ];
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      expect(source, `${file} must not import @cursor/sdk`).not.toMatch(
        CURSOR_SDK_IMPORT
      );
      expect(source, `${file} must not import node:*`).not.toMatch(
        NODE_BUILTIN_IMPORT
      );
    }
  });

  it("cleans up temp dirs with 0o700 mode when textGenerate fails", async () => {
    const capturedDirs: string[] = [];
    const textGen = createCursorTextGenerator({
      apiKey: "key-fail",
      executable: "fake-worker",
      modelId: "composer-1",
      spawn: async () => {
        const worker = new FakeCursorWorker();
        worker.textGenerateHandler = (params) => {
          const cwd = String(params.cwd);
          const stateRoot = String(params.stateRoot);
          capturedDirs.push(cwd, stateRoot);
          // biome-ignore lint/suspicious/noBitwiseOperators: Verify 0o700 mode bits on temporary directories.
          expect(statSync(cwd).mode & 0o777).toBe(0o700);
          // biome-ignore lint/suspicious/noBitwiseOperators: Verify 0o700 mode bits on temporary directories.
          expect(statSync(stateRoot).mode & 0o777).toBe(0o700);
          return { id: "run-fail", status: "error" };
        };
        return worker;
      },
    });
    await expect(
      textGen.generate({ prompt: "hello" }),
      "surfaces failure"
    ).rejects.toThrow(FAILED_ERROR);
    expect(capturedDirs).toHaveLength(2);
    for (const dir of capturedDirs) {
      expect(existsSync(dir), `${dir} removed on failure`).toBe(false);
    }

    const abortDuringAuth = new AbortController();
    let spawnedOnAbort = false;
    const abortGen = createCursorTextGenerator({
      apiKey: "key-abort",
      executable: "fake-worker",
      modelId: "composer-1",
      spawn: async () => {
        spawnedOnAbort = true;
        return new FakeCursorWorker();
      },
    });
    abortDuringAuth.abort(new Error("aborted before spawn"));
    await expect(
      abortGen.generate({
        prompt: "hi",
        signal: abortDuringAuth.signal,
      }),
      "pre-aborted textGenerate never spawns"
    ).rejects.toThrow();
    expect(spawnedOnAbort).toBe(false);
  });
});
