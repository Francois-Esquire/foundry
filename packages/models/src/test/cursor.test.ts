import { existsSync, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  createNodeCursorDriver,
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
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { collect, FakeCliProcess, runOptions } from "./helpers/fake-app-server";
import { describeTurnDriverContract } from "./helpers/turn-driver-contract";

type CliSpawn = NonNullable<Parameters<typeof createCursorDriver>[0]["spawn"]>;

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
const FAILED_ERROR = /failed/;

const jsonResp = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

class FakeCursorWorker extends FakeCliProcess {
  readonly requests: {
    readonly id?: string | number;
    readonly method: string;
    readonly params: Record<string, unknown>;
  }[] = [];
  readonly hostResponses = new Map<
    string | number,
    { readonly error?: unknown; readonly result?: unknown }
  >();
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
  private nextHostReqId = 1;
  private readonly hostPending = new Map<
    string,
    {
      readonly reject: (error: Error) => void;
      readonly resolve: (value: unknown) => void;
    }
  >();

  protected override onLine(message: Record<string, unknown>): void {
    super.onLine(message);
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
      const reply = (result: unknown) =>
        this.send({ id, jsonrpc: "2.0", result });
      switch (message.method) {
        case "open": {
          if (this.holdOpen) {
            const hook = this.holdOpen;
            this.holdOpen = undefined;
            hook(id);
            return;
          }
          if (this.nextOpenError) {
            const error = this.nextOpenError;
            this.nextOpenError = undefined;
            this.send({ error, id, jsonrpc: "2.0" });
            return;
          }
          const agentId =
            typeof params.agentId === "string" && params.agentId
              ? params.agentId
              : "cursor-agent-1";
          reply({ agentId, sessionId: "worker-session-1" });
          return;
        }
        case "send": {
          const sendId =
            typeof params.sendId === "string" ? params.sendId : "send-1";
          this.lastSendId = sendId;
          reply({ agentId: "cursor-agent-1", runId: `run-${sendId}`, sendId });
          return;
        }
        case "steer": {
          const outcome = this.nextSteerOutcome;
          this.nextSteerOutcome = "complete_delivered";
          reply({ outcome });
          return;
        }
        case "cancel": {
          const sendId =
            typeof params.sendId === "string"
              ? params.sendId
              : (this.lastSendId ?? "send-1");
          if (this.holdCancel) {
            const hook = this.holdCancel;
            this.holdCancel = undefined;
            hook(id, sendId);
            return;
          }
          reply({ ok: true });
          this.onCancel?.(sendId);
          return;
        }
        case "closeSession":
        case "close":
          reply({ ok: true });
          return;
        case "textGenerate":
          reply(
            this.textGenerateHandler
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
                }
          );
          return;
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
    return new Promise<unknown>((resolve, reject) => {
      this.hostPending.set(id, { reject, resolve });
      this.send({
        id,
        jsonrpc: "2.0",
        method: "host/toolCall",
        params: {
          args: call.args,
          callId: call.callId,
          sendId: "sendId" in call ? call.sendId : this.lastSendId,
          sessionId: "sessionId" in call ? call.sessionId : "worker-session-1",
          toolName: call.toolName,
        },
      });
    });
  }

  failProcess(): void {
    this.emitExit(1, null);
    this.closeStdout();
  }

  override kill(): void {
    super.kill();
    this.emitExit(0, "SIGTERM");
  }
}

const makeCursorDriver = (
  agentId: string,
  spawn: CliSpawn,
  extra: Partial<Parameters<typeof createCursorDriver>[0]> = {}
) =>
  createCursorDriver({
    agentId,
    cwd: "/workspace",
    executable: "/opt/foundry/bin/foundry-cursor-worker",
    modelId: "composer-1",
    spawn,
    ...extra,
  });

function createContractFixture() {
  let latestWorker: FakeCursorWorker | undefined;
  const driver = makeCursorDriver(
    "agent-cursor",
    async () => {
      latestWorker = new FakeCursorWorker();
      return latestWorker;
    },
    { apiKey: "cursor-key-contract" }
  );
  return {
    driver,
    emitLatePartAfterFinish: (text: string) =>
      latestWorker?.emitDelta({ text, type: "text-delta" }),
    emitStderr: (text: string) => latestWorker?.emitStderr(text),
    emitTextAndFinish: (text: string) => {
      latestWorker?.emitDelta({ text, type: "text-delta" });
      latestWorker?.emitRunDone({
        id: "run-contract",
        status: "finished",
        usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16 },
      });
    },
    failProcess: () => latestWorker?.failProcess(),
    finishDeferredTurn: () =>
      latestWorker?.emitRunDone({ id: "run-deferred", status: "cancelled" }),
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
    const sandboxDriver = makeCursorDriver(
      "agent-sandbox",
      async () => {
        const worker = new FakeCursorWorker();
        workers.push(worker);
        return worker;
      },
      {
        apiKey: "scoped-key-123",
        inMicrosandbox: true,
        instructions: "Follow workspace rules.",
        stateRoot: "/var/lib/foundry/sessions/abc/cursor",
      }
    );

    expect(sandboxDriver.id, "driver id").toBe("cursor");
    expect(sandboxDriver.capabilities, "capabilities contract").toEqual(
      CURSOR_CAPABILITIES
    );

    const toolEvents: HarnessToolEvent[] = [];
    const sessionIds: string[] = [];
    const partsPromise = collect(
      await sandboxDriver.run(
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
      )
    );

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
    expect(
      Array.isArray(openReq?.params.settingSources) &&
        openReq.params.settingSources.includes("project"),
      "auto mode omits project settingSources"
    ).toBe(false);
    expect(
      worker?.requests.find((req) => req.method === "send")?.params.message,
      "first turn prepends instructions"
    ).toBe("Follow workspace rules.\n\nShip the feature");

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
    expect(
      await worker?.callHostTool({
        args: { label: "ok" },
        callId: "host-1",
        toolName: "ping",
      }),
      "host tool result returned over stdio"
    ).toEqual({ isError: false, text: "pong:ok" });
    for (const [label, badCall] of [
      [
        "duplicate callId rejected",
        { args: { label: "dup" }, callId: "host-1", toolName: "ping" },
      ],
      [
        "mismatched sessionId rejected",
        {
          args: { label: "wrong-session" },
          callId: "host-wrong-session",
          sessionId: "other-session",
          toolName: "ping",
        },
      ],
      [
        "mismatched sendId rejected",
        {
          args: { label: "wrong-send" },
          callId: "host-wrong-send",
          sendId: "send-999",
          toolName: "ping",
        },
      ],
    ] as const) {
      await expect(worker?.callHostTool(badCall), label).rejects.toThrow();
    }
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

    const fullAccessProfile = {
      ...AUTO_PROFILE,
      runtimeMode: "full-access" as const,
    };
    const fullAccessParts = collect(
      await sandboxDriver.run(
        runOptions({ input: "second turn", profile: fullAccessProfile })
      )
    );
    expect(
      worker?.requests.filter((req) => req.method === "open")[1]?.params,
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
      worker.onCancel = (sendId) =>
        worker.emitRunDone({ id: "run-int", status: "cancelled" }, sendId);
    }
    const interruptedParts = collect(
      await sandboxDriver.run(
        runOptions({ input: "turn to interrupt", profile: fullAccessProfile })
      )
    );
    await sandboxDriver.interrupt?.();
    await interruptedParts;
    expect(worker?.killed, "clean interrupt preserves warm worker").toBe(false);
    expect(workers, "still single worker instance").toHaveLength(1);

    const postInterruptParts = collect(
      await sandboxDriver.run(
        runOptions({ input: "after interrupt", profile: fullAccessProfile })
      )
    );
    worker?.emitDelta({ text: "reused ok", type: "text-delta" });
    worker?.emitRunDone({ id: "run-4", status: "finished" });
    await postInterruptParts;
    expect(workers, "warm worker reused after interrupt").toHaveLength(1);
    await sandboxDriver.close?.();

    const raceWorkers: FakeCursorWorker[] = [];
    const raceDriver = makeCursorDriver("agent-race", async () => {
      const w = new FakeCursorWorker();
      raceWorkers.push(w);
      return w;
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
    const firstParts = collect(await firstTurnPromise);
    raceWorkers[0]?.emitRunDone({ id: "run-race", status: "finished" });
    await firstParts;
    expect(raceWorkers, "only one worker spawned").toHaveLength(1);
    await raceDriver.close?.();

    const spawnStarted = Promise.withResolvers<void>();
    const spawnGate = Promise.withResolvers<FakeCursorWorker>();
    const earlyDriver = makeCursorDriver("agent-early-int", async () => {
      spawnStarted.resolve();
      return await spawnGate.promise;
    });
    const earlyRun = earlyDriver.run(
      runOptions({ input: "never send", profile: AUTO_PROFILE })
    );
    await spawnStarted.promise;
    await earlyDriver.interrupt?.();
    const lateWorker = new FakeCursorWorker();
    spawnGate.resolve(lateWorker);
    expect(
      await collect(await earlyRun),
      "early interrupt emits abort"
    ).toContainEqual({ type: "abort" });
    expect(
      [
        lateWorker.requests.some((req) => req.method === "send"),
        lateWorker.killed,
      ],
      "early interrupt never dispatches send and kills spawned worker"
    ).toEqual([false, true]);

    const openReceived = Promise.withResolvers<void>();
    let openHoldWorker: FakeCursorWorker | undefined;
    const openRun = makeCursorDriver("agent-open-int", async () => {
      openHoldWorker = new FakeCursorWorker();
      openHoldWorker.holdOpen = () => openReceived.resolve();
      return openHoldWorker;
    });
    const openRunPromise = openRun.run(
      runOptions({ input: "interrupt during open", profile: AUTO_PROFILE })
    );
    await openReceived.promise;
    await openRun.interrupt?.();
    expect(
      [await collect(await openRunPromise), openHoldWorker?.killed],
      "interrupt during in-flight open aborts cleanly and kills worker"
    ).toEqual([[{ type: "abort" }], true]);

    const cancelReceived = Promise.withResolvers<{
      readonly id: string | number;
      readonly sendId: string;
    }>();
    let tokenWorker: FakeCursorWorker | undefined;
    const tokenDriver = makeCursorDriver("agent-turn-token", async () => {
      tokenWorker = new FakeCursorWorker();
      tokenWorker.holdCancel = (id, sendId) =>
        cancelReceived.resolve({ id, sendId });
      return tokenWorker;
    });
    const turn1Parts = collect(
      await tokenDriver.run(
        runOptions({ input: "turn 1", profile: AUTO_PROFILE })
      )
    );
    const turn1Interrupt = tokenDriver.interrupt?.();
    const heldCancel = await cancelReceived.promise;
    tokenWorker?.emitRunDone(
      { id: "run-t1", status: "finished" },
      heldCancel.sendId
    );
    await turn1Parts;

    const turn2Parts = collect(
      await tokenDriver.run(
        runOptions({ input: "turn 2", profile: AUTO_PROFILE })
      )
    );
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

    const expiredDriver = makeCursorDriver("agent-expired", async () => {
      const w = new FakeCursorWorker();
      w.nextOpenError = {
        code: CURSOR_SESSION_NOT_FOUND_CODE,
        data: { code: "agent_not_found", name: "AgentNotFoundError" },
        message: "Agent not found",
      };
      return w;
    });
    await expect(
      expiredDriver.run(
        runOptions({ nativeSessionId: "stale-agent-99", profile: AUTO_PROFILE })
      ),
      "expired resume throws SessionExpiredError"
    ).rejects.toThrow(SessionExpiredError);
    expect(
      [
        isCursorSessionExpiredError(new Error("agent_not_found")),
        translateCursorUpdate({ text: "hi", type: "text-delta" }),
      ],
      "helper classification and translation"
    ).toEqual([true, { id: "text", text: "hi", type: "text-delta" }]);
  });

  it("fails closed on unsupported runtime modes, native tool deny restrictions, and caller approvalHook", async () => {
    const rejected: [
      string,
      HarnessPermissionProfile,
      Parameters<typeof resolveCursorPosture>[1],
      RegExp,
    ][] = [
      [
        "rejects approval-required",
        { ...AUTO_PROFILE, runtimeMode: "approval-required" },
        {},
        UNSUPPORTED_MODE_ERROR,
      ],
      [
        "rejects auto-accept-edits",
        { ...AUTO_PROFILE, runtimeMode: "auto-accept-edits" },
        {},
        UNSUPPORTED_MODE_ERROR,
      ],
      [
        "rejects disallowed native Bash tool",
        { ...AUTO_PROFILE, disallowedTools: ["Bash(git push*)"] },
        {},
        DENY_RESTRICTION_ERROR,
      ],
      [
        "rejects disallowed native mcp capability",
        { ...AUTO_PROFILE, disallowedTools: ["mcp"] },
        {},
        DENY_RESTRICTION_ERROR,
      ],
      [
        "conservatively rejects disallowed non-attached tool",
        { ...AUTO_PROFILE, disallowedTools: ["unknown_proto_tool"] },
        {},
        DENY_RESTRICTION_ERROR,
      ],
      [
        "rejects nativeCodingTools: false",
        AUTO_PROFILE,
        { nativeCodingTools: false },
        NATIVE_CODING_TOOLS_ERROR,
      ],
      [
        "rejects caller approvalHook with native coding tools",
        AUTO_PROFILE,
        { hasCallerApprovalHook: true },
        APPROVAL_HOOK_ERROR,
      ],
    ];
    for (const [label, profile, opts, err] of rejected) {
      expect(() => resolveCursorPosture(profile, opts), label).toThrow(err);
    }
    expect(
      resolveCursorPosture(
        { ...AUTO_PROFILE, disallowedTools: ["ping"] },
        { attachedHostTools: ["ping"] }
      ),
      "allows denying an attached Foundry host tool"
    ).toMatchObject({ mode: "auto" });

    for (const [label, profile, opts, expected] of [
      [
        "local auto enables sandbox",
        AUTO_PROFILE,
        { inMicrosandbox: false },
        { autoReview: true, mode: "auto", sandboxOptions: { enabled: true } },
      ],
      [
        "MicroSandbox auto disables inner sandbox",
        AUTO_PROFILE,
        { inMicrosandbox: true },
        { autoReview: true, mode: "auto", sandboxOptions: { enabled: false } },
      ],
      [
        "full-access disables autoReview and sandbox",
        { ...AUTO_PROFILE, runtimeMode: "full-access" as const },
        { inMicrosandbox: false },
        {
          autoReview: false,
          mode: "full-access",
          sandboxOptions: { enabled: false },
        },
      ],
    ] as const) {
      expect(resolveCursorPosture(profile, opts), label).toMatchObject(
        expected
      );
    }

    const policyCursorDriver = createCursorDriver({
      agentId: "cursor-policy",
      apiKey: "test-key",
      cwd: "/workspace",
      executable: "fake-worker",
      modelId: "composer-1",
      spawn: async () => new FakeCursorWorker(),
    });
    await expect(
      policyCursorDriver.assertPolicyEnforceable?.({
        attachedHostTools: ["gh__search"],
        hasCallerApprovalHook: false,
        profile: { ...AUTO_PROFILE, disallowedTools: ["gh__search"] },
        restrictionsAffecting: async () => [
          {
            kind: "deny",
            reason: "Denied by harness profile.",
            scope: {
              action: "tool.call",
              target: { kind: "exact", value: "gh__search" },
            },
          },
          {
            kind: "deny",
            reason: "Denied by harness profile.",
            scope: {
              action: "mcp.tool",
              target: { kind: "exact", value: "gh" },
              tool: "search",
            },
          },
        ],
      }),
      "Cursor preflight allows disallowedTools MCP restriction on attached host tool"
    ).resolves.toBeUndefined();
    await expect(
      policyCursorDriver.assertPolicyEnforceable?.({
        attachedHostTools: ["gh__search"],
        hasCallerApprovalHook: false,
        profile: AUTO_PROFILE,
        restrictionsAffecting: async () => [
          {
            kind: "deny",
            reason: "block other mcp tool",
            scope: {
              action: "mcp.tool",
              target: { kind: "exact", value: "gh" },
              tool: "delete",
            },
          },
        ],
      }),
      "Cursor preflight rejects unattached mcp.tool restriction"
    ).rejects.toThrow("block other mcp tool");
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
          if (Array.isArray(opts.tools) && opts.tools.length === 0) {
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
              )?.customTools ?? local.customTools) as Record<
                string,
                | {
                    execute: (
                      args: Record<string, unknown>,
                      ctx: { toolCallId?: string }
                    ) => Promise<{ content: { text: string }[] }>;
                  }
                | undefined
              >;
              const waitPromise = (async () => {
                const toolOut = await customTools.lookup?.execute(
                  { key: "alpha" },
                  { toolCallId: "sdk-call-1" }
                );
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
              const runHandle = {
                agentId: "live-agent-42",
                cancel: async () => undefined,
                id: "run-live-1",
                steer: async (steerText: string): Promise<unknown> =>
                  steerText === "queue-me"
                    ? { outcome: "queued", run: runHandle }
                    : "complete_delivered",
                wait: () => waitPromise,
              };
              return runHandle;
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
        open: async ({ stateRoot }: { stateRoot?: string }) => ({
          dispose: async () => {
            disposedStores.push(stateRoot ?? "default");
          },
        }),
      },
    };

    const createPairedSpawn =
      (): CliSpawn =>
      async (_argv, { signal }) => {
        const lineHandlers: ((line: string) => void)[] = [];
        const closeHandlers: (() => void)[] = [];
        let closed = false;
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
        class PairedProcess extends FakeCliProcess {
          protected override onLine(message: Record<string, unknown>): void {
            const raw = JSON.stringify(message);
            for (const h of lineHandlers) {
              h(raw);
            }
          }
          override kill(): void {
            super.kill();
            closeAll();
          }
        }
        const proc = new PairedProcess();
        const server = createCursorWorkerServer(
          {
            onClose: (h) => closeHandlers.push(h),
            onLine: (h) => lineHandlers.push(h),
            writeLine: (line) => {
              if (!closed) {
                proc.sendRaw(`${line}\n`);
              }
            },
          },
          { loadSdk: async () => fakeSdk, loadSqlite: async () => fakeSqlite }
        );
        server.done.then(() => {
          try {
            proc.closeStdout();
          } catch {
            closeAll();
          }
          proc.emitExit(0);
        });
        return proc;
      };

    const driver = makeCursorDriver("agent-e2e", createPairedSpawn(), {
      apiKey: "key-e2e",
      cwd: "/repo",
      executable: "fake-worker",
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
    expect(
      (await collect(stream)) as StreamPart[],
      "tunneled custom tool output streamed back"
    ).toContainEqual(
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
    const openFrame = (id: number, apiKey: string) =>
      JSON.stringify({
        id,
        jsonrpc: "2.0",
        method: "open",
        params: {
          apiKey,
          autoReview: true,
          cwd: "/repo",
          model: { id: "composer-1" },
          operation: "create",
          sandboxOptions: { enabled: false },
          settingSources: [],
        },
      });
    secretLineHandler?.(openFrame(1, "bad-key"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sanitizedErrors, "open error sanitized").toHaveLength(1);
    expect(
      secretLines.join("\n"),
      "upstream secret never leaked in worker RPC error"
    ).not.toContain("sk-secret-worker-leak-123");

    secretLineHandler?.(openFrame(2, "slow-open"));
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

    expect(
      existsSync(defaultCursorWorkerCommand().argv[0] ?? ""),
      "default worker command resolves real worker script on disk"
    ).toBe(true);
    expect(
      () => defaultCursorWorkerCommand("file:///nonexistent/dir/entry.js"),
      "fails closed when worker entrypoint cannot be located"
    ).toThrow(MISSING_WORKER_ERROR);

    const structured = await createCursorTextGenerator({
      apiKey: "key-tg",
      executable: "fake-worker",
      modelId: "composer-1",
      spawn: createPairedSpawn(),
    }).generateObject({
      prompt: "Return answer",
      schema: z.object({ answer: z.string() }),
      system: "system guidance",
    });
    expect(
      structured.output,
      "textGenerate structured output with sandbox fallback"
    ).toEqual({ answer: "yes" });
    const tgCalls = createCalls.filter(
      (call) => Array.isArray(call.tools) && call.tools.length === 0
    );
    expect(tgCalls, "retried with sandboxOptions.enabled: false").toHaveLength(
      2
    );
    const [firstLocal, secondLocal] = tgCalls.map(
      (call) => call.local as Record<string, unknown>
    );
    expect(firstLocal?.sandboxOptions).toEqual({ enabled: true });
    expect(secondLocal?.sandboxOptions).toEqual({ enabled: false });
    expect(secondLocal?.settingSources).toEqual([]);
    expect(
      existsSync(String(secondLocal?.cwd)),
      "temp cwd cleaned up in finally"
    ).toBe(false);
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
        return jsonResp({
          items: [
            { displayName: "Composer 1", id: "composer-1" },
            { displayName: "Claude Sonnet", id: "claude-sonnet-4" },
          ],
        });
      }
      if (url.endsWith("/v1/me")) {
        return jsonResp(
          { error: { code: "forbidden", message: "blocked" } },
          403
        );
      }
      return new Response("not found", { status: 404 });
    };

    const models = await cursorModels({ apiKey: "key-cat", fetch: mockFetch });
    expect(
      [models.map((m) => m.id), models[1]?.vendor, requests[0]?.init?.redirect],
      "models discovered with vendor and redirect: error"
    ).toEqual([["composer-1", "claude-sonnet-4"], "anthropic", "error"]);
    expect(
      await fetchCursorUser({ apiKey: "key-cat", fetch: mockFetch }),
      "403 account blocked degrades to undefined"
    ).toBeUndefined();

    for (const [label, url, pattern] of [
      ["non-HTTPS non-loopback", "http://evil.example.com", HTTPS_ERROR],
      ["query string", "https://api.cursor.com?x=1", QUERY_FRAGMENT_ERROR],
      ["fragment", "https://api.cursor.com#frag", QUERY_FRAGMENT_ERROR],
    ] as const) {
      expect(() => validateCursorBackendUrl(url), label).toThrow(pattern);
    }
    expect(
      validateCursorBackendUrl("https://proxy.example.com/cursor/"),
      "preserves pathname prefix"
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
      "refuses ambient CURSOR_API_KEY to custom backend URL"
    ).rejects.toThrow(AMBIENT_ORIGIN_ERROR);
    expect(secretFetchCalled).toBe(false);

    const httpError = await cursorModels({
      apiKey: "key-cat",
      fetch: async () =>
        jsonResp(
          {
            error: {
              code: "invalid_key",
              message: "Invalid bearer sk-http-secret-leak-999",
            },
          },
          401
        ),
    }).catch((err: unknown) => err);
    expect(httpError).toBeInstanceOf(Error);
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
      expect(
        [
          (await readStoredCursorCredentials({ credentialsPath: credsFile }))
            ?.apiKey,
          await resolveCursorApiKey({ credentialsPath: credsFile }),
          cursorApiKey({ CURSOR_API_KEY: "env-k" }),
        ],
        "stored credentials, bound backendUrl, and env key"
      ).toEqual([
        "stored-key-1",
        {
          apiKey: "stored-key-1",
          backendUrl: "https://custom.cursor.example.com",
          source: "stored",
        },
        "env-k",
      ]);

      const boundUrls: string[] = [];
      await cursorModels({
        credentialsPath: credsFile,
        fetch: async (input) => {
          boundUrls.push(String(input));
          return jsonResp({ items: [] });
        },
      });
      expect(boundUrls, "honors stored backendUrl").toEqual([
        "https://custom.cursor.example.com/v1/models",
      ]);
      await expect(
        cursorModels({
          backendUrl: "https://other.example.com",
          credentialsPath: credsFile,
          fetch: async () => new Response("must not run", { status: 500 }),
        }),
        "rejects stored credentials to different backendUrl"
      ).rejects.toThrow(AMBIENT_ORIGIN_ERROR);

      const tgEnvs: Readonly<Record<string, string>>[] = [];
      await createCursorTextGenerator({
        credentialsPath: credsFile,
        executable: "fake-worker",
        modelId: "composer-1",
        spawn: async (_argv, opts) => {
          tgEnvs.push(opts.env);
          return new FakeCursorWorker();
        },
      }).generate({ prompt: "bound backend check" });
      expect(tgEnvs[0]?.CURSOR_BACKEND_URL).toBe(
        "https://custom.cursor.example.com"
      );

      await expect(
        createCursorTextGenerator({
          credentialsPath: credsFile,
          env: { CURSOR_BACKEND_URL: "https://other.example.com" },
          executable: "fake-worker",
          modelId: "composer-1",
          spawn: async () => new FakeCursorWorker(),
        }).generate({ prompt: "mismatch" }),
        "rejects mismatched CURSOR_BACKEND_URL with stored credentials"
      ).rejects.toThrow(AMBIENT_ORIGIN_ERROR);

      const provider = cursorProvider({
        config: { available: true },
        env: { CURSOR_API_KEY: "env-k" },
        models: [...models],
      });
      expect([provider.id, provider.available]).toEqual(["cursor", true]);
    } finally {
      await rm(dir, { force: true, recursive: true });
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
      abortGen.generate({ prompt: "hi", signal: abortDuringAuth.signal }),
      "pre-aborted textGenerate never spawns"
    ).rejects.toThrow();
    expect(spawnedOnAbort).toBe(false);
  });

  it("survives abort during pending spawn, aborts active host tools on interrupt without crashing worker, sets ELECTRON_RUN_AS_NODE, and bounds text-gen kill teardown", async () => {
    // 1. Abort during pending spawn must not leave a dead peer for the next turn
    const spawnGate = Promise.withResolvers<FakeCursorWorker>();
    const spawnStarted = Promise.withResolvers<void>();
    let spawnCount = 0;
    const workers: FakeCursorWorker[] = [];
    const driver = createCursorDriver({
      agentId: "agent-cursor-lifecycle",
      cwd: "/workspace",
      executable: "fake-worker",
      modelId: "composer-1",
      spawn: async () => {
        spawnCount += 1;
        if (spawnCount === 1) {
          spawnStarted.resolve();
          return await spawnGate.promise;
        }
        const worker = new FakeCursorWorker();
        workers.push(worker);
        return worker;
      },
    });

    const spawnAbort = new AbortController();
    const abortedRun = driver.run(
      runOptions({ profile: AUTO_PROFILE, signal: spawnAbort.signal })
    );
    await spawnStarted.promise;
    spawnAbort.abort(new Error("aborted while spawning"));
    const deadWorker = new FakeCursorWorker();
    spawnGate.resolve(deadWorker);
    await expect(
      abortedRun,
      "turn aborted during pending spawn rejects cleanly"
    ).rejects.toThrow();
    expect(deadWorker.killed, "aborted pending child is killed").toBe(true);

    // 2. Subsequent turn spawns a fresh worker; interrupt() aborts in-flight host tool without crashing worker
    const enteredTool = Promise.withResolvers<void>();
    let toolAborted = false;
    const secondStream = await driver.run(
      runOptions({
        permission: async () => ({ behavior: "allow" }),
        profile: AUTO_PROFILE,
        tools: {
          slow_tool: tool({
            execute: async (_input, { abortSignal }) => {
              enteredTool.resolve();
              await new Promise<void>((_resolve, reject) => {
                if (abortSignal?.aborted) {
                  toolAborted = true;
                  reject(new Error("aborted"));
                  return;
                }
                abortSignal?.addEventListener(
                  "abort",
                  () => {
                    toolAborted = true;
                    reject(new Error("aborted"));
                  },
                  { once: true }
                );
              });
              return "unreachable";
            },
            inputSchema: z.object({}),
          }),
        },
      })
    );
    const secondParts = collect(secondStream);
    const liveWorker = workers[0] as FakeCursorWorker;
    const toolCallReply = liveWorker.callHostTool({
      args: {},
      callId: "cursor-call-interrupt",
      toolName: "slow_tool",
    });
    await enteredTool.promise;

    const interruptPromise = driver.interrupt?.();
    const reply = await toolCallReply;
    expect(toolAborted, "interrupt() aborts active host tool signal").toBe(
      true
    );
    expect(
      reply,
      "aborted host tool returns clean error result instead of crashing worker"
    ).toEqual({
      isError: true,
      text: "Cursor host tool call canceled.",
    });
    liveWorker.emitRunDone({ id: "run-1", status: "cancelled" });
    await interruptPromise;
    await secondParts;
    expect(
      liveWorker.killed,
      "worker stays alive after graceful interrupt with active host tool"
    ).toBe(false);

    // 3. Same live worker handles the next turn; early iterator return() cancels turn and aborts active tool
    const thirdEntered = Promise.withResolvers<void>();
    let thirdToolAborted = false;
    const thirdStream = await driver.run(
      runOptions({
        permission: async () => ({ behavior: "allow" }),
        profile: AUTO_PROFILE,
        tools: {
          slow_tool: tool({
            execute: async (_input, { abortSignal }) => {
              thirdEntered.resolve();
              await new Promise<void>((_resolve, reject) => {
                abortSignal?.addEventListener(
                  "abort",
                  () => {
                    thirdToolAborted = true;
                    reject(new Error("aborted"));
                  },
                  { once: true }
                );
              });
              return "unreachable";
            },
            inputSchema: z.object({}),
          }),
        },
      })
    );
    const thirdIter = thirdStream[Symbol.asyncIterator]();
    const thirdReply = liveWorker.callHostTool({
      args: {},
      callId: "cursor-call-early-return",
      toolName: "slow_tool",
    });
    await thirdEntered.promise;
    const returnPromise = thirdIter.return?.();
    await thirdReply;
    liveWorker.emitRunDone({ id: "run-2", status: "cancelled" });
    await returnPromise;
    expect(
      thirdToolAborted,
      "early iterator return() aborts active host tool"
    ).toBe(true);
    expect(spawnCount, "same worker reused across turns").toBe(2);
    await driver.close?.();

    // 4. ELECTRON_RUN_AS_NODE=1 when spawning process.execPath
    const nodeDriverEnvs: Record<string, string>[] = [];
    const nodeDriver = createNodeCursorDriver({
      agentId: "agent-electron-env",
      argv: ["worker.js"],
      cwd: "/workspace",
      executable: process.execPath,
      modelId: "composer-1",
      spawn: async (_argv, opts) => {
        nodeDriverEnvs.push({ ...opts.env });
        return new FakeCursorWorker();
      },
    });
    const nodeStream = await nodeDriver.run(
      runOptions({ profile: AUTO_PROFILE })
    );
    await nodeStream[Symbol.asyncIterator]().return?.();
    await nodeDriver.close?.();
    expect(
      nodeDriverEnvs[0]?.ELECTRON_RUN_AS_NODE,
      "createNodeCursorDriver sets ELECTRON_RUN_AS_NODE=1 for process.execPath"
    ).toBe("1");

    // 5. Text generator sets ELECTRON_RUN_AS_NODE=1 and bounds hanging child.kill()
    const textGenEnvs: Record<string, string>[] = [];
    const killCalled = Promise.withResolvers<void>();
    vi.useFakeTimers();
    try {
      const textGen = createCursorTextGenerator({
        apiKey: "key-teardown",
        argv: ["worker.js"],
        executable: process.execPath,
        modelId: "composer-1",
        spawn: async (_argv, opts) => {
          textGenEnvs.push({ ...opts.env });
          const worker = new FakeCursorWorker();
          worker.kill = () => {
            killCalled.resolve();
            return new Promise<void>(() => undefined);
          };
          return worker;
        },
      });
      const resultPromise = textGen.generate({ prompt: "hello" });
      await killCalled.promise;
      await vi.advanceTimersByTimeAsync(2500);
      const generated = await resultPromise;
      expect(
        generated.text,
        "text generation settles despite hanging kill()"
      ).toBe("generated text");
      expect(
        textGenEnvs[0]?.ELECTRON_RUN_AS_NODE,
        "createCursorTextGenerator sets ELECTRON_RUN_AS_NODE=1 for process.execPath"
      ).toBe("1");
    } finally {
      vi.useRealTimers();
    }

    // 6. Stale host tool settling after turn 2 starts must not leak into turn 2's onToolEvent
    const workerForStale = new FakeCursorWorker();
    const staleDriver = createCursorDriver({
      agentId: "agent-cursor-stale-tool",
      cwd: "/workspace",
      executable: "fake-worker",
      modelId: "composer-1",
      spawn: async () => workerForStale,
    });
    const staleEntered = Promise.withResolvers<void>();
    const releaseStaleTool = Promise.withResolvers<void>();
    const turn1Events: HarnessToolEvent[] = [];
    const turn2Events: HarnessToolEvent[] = [];

    const turn1Stream = await staleDriver.run(
      runOptions({
        onToolEvent: async (event) => {
          turn1Events.push(event);
        },
        permission: async () => ({ behavior: "allow" }),
        profile: AUTO_PROFILE,
        tools: {
          lingering_tool: tool({
            execute: async () => {
              staleEntered.resolve();
              await releaseStaleTool.promise;
              return "late-result";
            },
            inputSchema: z.object({}),
          }),
        },
      })
    );
    const turn1Parts = collect(turn1Stream);
    const staleReply = workerForStale.callHostTool({
      args: {},
      callId: "stale-call-1",
      toolName: "lingering_tool",
    });
    await staleEntered.promise;
    const interruptTurn1 = staleDriver.interrupt?.();
    workerForStale.emitRunDone({ id: "run-stale-1", status: "cancelled" });
    await interruptTurn1;
    await turn1Parts;

    const turn2Stream = await staleDriver.run(
      runOptions({
        onToolEvent: async (event) => {
          turn2Events.push(event);
        },
        permission: async () => ({ behavior: "allow" }),
        profile: AUTO_PROFILE,
      })
    );
    const turn2Parts = collect(turn2Stream);
    releaseStaleTool.resolve();
    await staleReply;
    workerForStale.emitRunDone({ id: "run-stale-2", status: "finished" });
    await turn2Parts;
    await staleDriver.close?.();

    expect(
      turn1Events.map((event) => event.outcome),
      "turn 1 recorded started before turn ended"
    ).toEqual(["started"]);
    expect(
      turn2Events,
      "turn 1 late host tool completion does not leak into turn 2 onToolEvent"
    ).toEqual([]);
  });
});
