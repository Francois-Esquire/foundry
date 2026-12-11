import {
  AgentHarness,
  composeApprovalHooks,
  createDefaultHarnessProfile,
  SessionHarness,
} from "@foundry/agents";
import {
  AGENT_SUBJECT_NAMESPACE,
  agentPrincipal,
  agentPrincipalMatcher,
  agentSubject,
  agentSubjectSchema,
  agentSubjectToPrincipal,
  type Capability,
  capabilitySchema,
  capabilityToAccessRequest,
  capabilityToScope,
  classifyCommandCapability,
  createMemoryAuthorization,
  describeCapability,
  explainCapability,
  extractCommandInput,
  HOST_APPROVER,
  matchesPrincipal,
} from "@foundry/agents/authorization";
import {
  compileTools,
  composeTools,
  deriveInvocationId,
  metaOf,
  registerToolCall,
  TOOL_META,
  tagTool,
  tagTools,
  toolAccessRequest,
  transformStream,
} from "@foundry/agents/harness";
import {
  createSkillRegistry,
  defineSkill,
  parseFrontmatter,
  parseYamlBlock,
} from "@foundry/agents/skills";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { LoopAgent } from "../harness/loop-agent";
import { bindDeniedReasonReader } from "../harness/stream-transform";
import { grantCapability } from "./helpers/authorizer";
import {
  call,
  reply,
  type StreamResult,
  say,
  textGenerateResult,
} from "./helpers/mock-language-model";

function scriptedModel(
  streams: StreamResult[],
  generations: string[]
): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    doGenerate: () => {
      const next = generations.shift();
      if (next === undefined) {
        throw new Error("no generation scripted");
      }
      return Promise.resolve(textGenerateResult(next));
    },
    doStream: () => {
      const next = streams.shift();
      if (next === undefined) {
        throw new Error("no stream scripted");
      }
      return Promise.resolve(next);
    },
  });
}

describe("tools compiled under a host's authorization", () => {
  it("gates, tags, and identifies every call the way a host embeds them", async () => {
    const authorization = createMemoryAuthorization();
    const double = tool({
      execute: ({ x }: { x: number }) => x * 2,
      inputSchema: z.object({ x: z.number() }),
    });
    let release!: () => void;
    const holding = new Promise<void>((resolve) => {
      release = resolve;
    });
    let signal: AbortSignal | undefined;
    const compiled = compileTools(
      {
        client: tool({ inputSchema: z.object({}) }),
        double,
        hold: tool({
          execute: async (_input, options) => {
            signal = options.abortSignal;
            await holding;
            return signal?.aborted ? "aborted" : "ok";
          },
          inputSchema: z.object({}),
        }),
        stream: tool({
          async *execute() {
            yield 1;
            yield 2;
          },
          inputSchema: z.object({}),
        }),
        tagged: tagTool(double, {
          capability: (input) => ({
            domain: `${(input as { x: number }).x}.example.com`,
            kind: "web.fetch",
          }),
          effectLocation: "executor",
          source: "builtin",
        }),
        ...tagTools(
          { already: tagTool(double, { source: "mesh" }), skillful: double },
          "skill"
        ),
      },
      { agentGeneration: 2, agentId: "a1", authorization, sessionId: "s1" }
    );
    const callOptions = (toolCallId: string, messages: unknown[] = []) =>
      ({ context: undefined, messages, toolCallId }) as never;
    const run = (
      name: string,
      input: unknown,
      toolCallId: string,
      messages: unknown[] = []
    ) =>
      compiled.tools[name]?.execute?.(input, callOptions(toolCallId, messages));
    const approve = (
      name: string,
      input: unknown,
      toolCallId: string,
      messages: unknown[] = []
    ) =>
      compiled.toolApproval({
        messages: messages as never,
        runtimeContext: {},
        toolCall: { input, toolCallId, toolName: name } as never,
        tools: compiled.tools,
        toolsContext: {},
      });

    expect(
      compiled.tools.client,
      "a host-run tool passes through"
    ).toBeDefined();
    expect(compiled.tools.client?.execute, "nothing to gate").toBeUndefined();
    expect(
      await approve("double", { x: 1 }, "c1"),
      "asks without a grant"
    ).toEqual({ type: "user-approval" });
    const unanswered = await run("double", { x: 1 }, "c1");
    expect(unanswered, "denied until answered").toEqual({
      approved: false,
      reason: "Approval required but not yet resolved.",
    });
    const replay = [
      {
        content: [
          {
            approvalId: "ap1",
            toolCallId: "c2",
            type: "tool-approval-request",
          },
        ],
        role: "assistant",
      },
      {
        content: [
          { approvalId: "ap1", approved: true, type: "tool-approval-response" },
        ],
        role: "tool",
      },
    ];
    expect(
      await approve("double", { x: 2 }, "c2", replay),
      "approved replay permits and stashes permit"
    ).toEqual({ type: "not-applicable" });
    expect(
      await run("double", { x: 2 }, "c2", replay),
      "approved replay runs"
    ).toBe(4);
    expect(
      await approve("double", { x: 2 }, "c2", replay),
      "the same invocation runs once"
    ).toMatchObject({
      type: "denied",
    });

    const grant = await grantCapability(
      authorization,
      "a1",
      {
        kind: "tool.call",
        source: "declared",
        tool: "hold",
      },
      { agentGeneration: 2 }
    );
    for (const name of ["stream", "double"]) {
      await grantCapability(
        authorization,
        "a1",
        { kind: "tool.call", source: "declared", tool: name },
        {
          agentGeneration: 2,
        }
      );
    }
    expect(
      await approve("double", { x: 1 }, "c3"),
      "granted needs no approval"
    ).toEqual({ type: "not-applicable" });
    compiled.releasePendingPermits();
    const streamed: unknown[] = [];
    for await (const item of (await run(
      "stream",
      {},
      "c4"
    )) as AsyncIterable<unknown>) {
      streamed.push(item);
    }
    expect(streamed, "a streaming tool yields from one run").toEqual([1, 2]);
    const holdingRun = run("hold", {}, "c5");
    await vi.waitFor(() => expect(signal, "hold started").toBeDefined());
    await authorization.revoke({ grantId: grant.id, kind: "grant" }, "revoked");
    release();
    expect(await holdingRun, "revocation aborts the running tool").toBe(
      "aborted"
    );
    expect(await approve("hold", {}, "c6"), "revoked tool asks again").toEqual({
      type: "user-approval",
    });

    await authorization.restrict({
      kind: "deny",
      reason: "nope",
      scope: { action: "tool.call", target: { kind: "any" } },
    });
    expect(
      await approve("stream", {}, "c7"),
      "denied via toolApproval"
    ).toEqual({ reason: "nope", type: "denied" });
    const denied: unknown[] = [];
    for await (const item of (await run(
      "stream",
      {},
      "c7"
    )) as AsyncIterable<unknown>) {
      denied.push(item);
    }
    expect(denied, "a denied stream yields the denial once").toEqual([
      { approved: false, reason: "nope" },
    ]);

    const context = { messages: [], toolCallId: "c9" };
    expect(
      compiled.registrationFor("tagged", { x: 7 }, context),
      "a tagged tool's own capability"
    ).toEqual({
      agentGeneration: 2,
      agentId: "a1",
      capability: { domain: "7.example.com", kind: "web.fetch" },
      effectLocation: "executor",
      input: { x: 7 },
      invocationId: "a1:s1:c9",
      sessionId: "s1",
      source: "builtin",
      toolCallId: "c9",
      toolName: "tagged",
    });
    expect(
      compiled.registrationFor("client", {}, context)?.effectLocation,
      "host effect"
    ).toBe("host");
    expect(
      compiled.registrationFor("skillful", {}, context)?.source,
      "tagged as skill"
    ).toBe("skill");
    expect(
      compiled.registrationFor("already", {}, context)?.source,
      "existing tag kept"
    ).toBe("mesh");
    expect(
      compiled.registrationFor("missing", {}, context),
      "unknown tool"
    ).toBeUndefined();
    expect(
      metaOf(compiled.tools.tagged ?? double).source,
      "meta survives compiling"
    ).toBe("builtin");
    expect(TOOL_META, "meta key").toBe(Symbol.for("foundry.tool-meta"));
    expect(
      registerToolCall({
        agentId: "a",
        capability: { kind: "tool.call", source: "declared", tool: "t" },
        effectLocation: "runtime",
        input: {},
        sessionId: "s",
        source: "declared",
        toolCallId: "c",
        toolName: "t",
      }).invocationId,
      "registered invocation id"
    ).toBe(deriveInvocationId({ agentId: "a", sessionId: "s" }, "c"));
    expect(
      toolAccessRequest({
        agentGeneration: 2,
        agentId: "a1",
        authoritySessionId: "parent",
        capability: { kind: "tool.call", source: "declared", tool: "bash" },
        input: { command: "ls -la" },
        sessionId: "s1",
        tool: { name: "bash", source: "declared" },
        toolCallId: "c1",
      }),
      "an access request as a host asks it"
    ).toEqual({
      action: "tool.call",
      attributes: { command: "ls -la", source: "declared" },
      invocationId: "a1:s1:c1",
      principal: {
        attributes: { agentGeneration: 2, agentId: "a1", sessionId: "parent" },
        id: "a1",
        kind: "agent",
        version: "2",
      },
      sessionId: "parent",
      target: "bash",
    });
  });

  it("hands tools the caller's own context, and asks a live permission callback", async () => {
    const contexts: unknown[] = [];
    const probe = tool({
      execute: (_input, options) => {
        contexts.push(options.context);
        return "ok";
      },
      inputSchema: z.object({}),
    });
    const branded = new WeakSet<object>();
    const callerContext = Object.freeze({ db: "the-db" });
    branded.add(callerContext);
    const authorization = createMemoryAuthorization();
    await grantCapability(authorization, "agent", {
      kind: "tool.call",
      source: "declared",
      tool: "probe",
    });
    const plain = new AgentHarness({
      authorization,
      instructions: "x",
      model: scriptedModel(
        [reply([call("c1", "probe", {})]), reply([say("done")])],
        []
      ),
      tools: { probe },
    });
    await Array.fromAsync((await plain.stream({ prompt: "go" })).parts);
    const shared = new AgentHarness({
      authorization,
      instructions: "x",
      model: scriptedModel(
        [reply([call("c2", "probe", {})]), reply([say("done")])],
        []
      ),
      tools: { probe },
      toolsContext: callerContext,
    });
    await Array.fromAsync((await shared.stream({ prompt: "go" })).parts);
    expect(contexts[0], "no caller context").toEqual({});
    expect(contexts[1], "the caller's own object").toBe(callerContext);
    expect(branded.has(contexts[1] as object), "brand kept").toBe(true);
    expect(
      await new AgentHarness({
        instructions: "x",
        model: scriptedModel([], []),
      }).authorization.check(
        toolAccessRequest({
          agentId: "agent",
          capability: { kind: "tool.call", source: "declared", tool: "probe" },
          input: {},
          sessionId: "s",
          tool: { name: "probe", source: "declared" },
          toolCallId: "c",
        })
      ),
      "default authorization asks"
    ).toMatchObject({ kind: "ask" });

    const asked: string[] = [];
    const live = new AgentHarness({
      authorization,
      instructions: "x",
      model: scriptedModel(
        [
          reply([call("c3", "probe", {}), call("c4", "guarded", {})]),
          reply([say("done")]),
        ],
        []
      ),
      permission: (request) => {
        asked.push(request.toolName);
        return Promise.resolve(
          request.toolName === "probe"
            ? { behavior: "allow" }
            : { behavior: "deny", message: "not this one" }
        );
      },
      sessionId: "live",
      tools: { guarded: probe, probe },
    });
    const outputs: Record<string, unknown> = {};
    const denied: Record<string, string | undefined> = {};
    const reasons = new Map<string, string>();
    for await (const part of (await live.stream({ prompt: "go" })).parts) {
      if (part.type === "tool-result") {
        outputs[part.toolCallId] = part.output;
      }
      if (
        part.type === "tool-approval-response" &&
        !part.approved &&
        part.reason !== undefined
      ) {
        reasons.set(part.toolCall.toolCallId, part.reason);
      }
      if (part.type === "tool-output-denied") {
        denied[part.toolCallId] = reasons.get(part.toolCallId);
      }
    }
    expect(asked.sort(), "live permission asked").toEqual(["guarded", "probe"]);
    expect(outputs, "allowed tool executes").toEqual({ c3: "ok" });
    expect(denied, "denied tool emits tool-output-denied").toEqual({
      c4: "not this one",
    });
  });

  it("runs universal authorization across skills, MCP, built-in, and declared tools with hooks, resume, and live permit revocation", async () => {
    const registry = createSkillRegistry([
      {
        description: "Check style.",
        instructions: "Be concise.",
        name: "lint",
      },
    ]);
    const executed: { input: unknown; name: string }[] = [];
    const builtInRead = tagTool(
      tool({
        execute: (input: { path: string }) => {
          executed.push({ input, name: "read" });
          return `content:${input.path}`;
        },
        inputSchema: z.object({ path: z.string() }),
      }),
      { source: "builtin" }
    );
    const mcpSearch = tagTool(
      tool({
        execute: (input: { q: string }) => {
          executed.push({ input, name: "gh__search" });
          return `hits:${input.q}`;
        },
        inputSchema: z.object({ q: z.string() }),
      }),
      {
        capability: () => ({
          kind: "mcp.tool",
          serverId: "gh",
          tool: "search",
        }),
        source: "mcp",
      }
    );
    const deploy = tool({
      execute: (input: { target: string }) => {
        executed.push({ input, name: "deploy" });
        return `deployed:${input.target}`;
      },
      inputSchema: z.object({ target: z.string() }),
    });
    const tools = composeTools(registry.tools, {
      deploy,
      gh__search: mcpSearch,
      read: builtInRead,
    });

    const hookCalls: string[] = [];
    const authorization = createMemoryAuthorization();
    const store = new MemorySessionStore();
    const session = new SessionHarness({
      agentId: "coder",
      approvalHook: composeApprovalHooks(
        (context) => {
          hookCalls.push(`auto:${context.toolName}`);
          if (context.toolName === "gh__search") {
            return {
              decision: "allow",
              updatedInput: { q: "sanitized" },
            };
          }
          return { decision: "defer" };
        },
        (context) => {
          hookCalls.push(`validator:${context.toolName}`);
          if (
            context.toolName === "deploy" &&
            (context.input as { target: string }).target === "danger"
          ) {
            return { decision: "deny", reason: "Validator blocked danger." };
          }
          return { decision: "defer" };
        }
      ),
      authorization,
      instructions: "Work safely.",
      model: scriptedModel(
        [
          reply([
            call("c-list", "list_skills", {}),
            call("c-load", "load_skill", { name: "lint" }),
            call("c-read", "read", { path: "a.ts" }),
            call("c-mcp", "gh__search", { q: "raw" }),
            call("c-deny", "deploy", { target: "danger" }),
          ]),
          reply([say("step one done")]),
          reply([call("c-park", "deploy", { target: "staging" })]),
          reply([say("staging deployed")]),
        ],
        []
      ) as never,
      profile: createDefaultHarnessProfile({
        allowedTools: ["list_skills", "load_skill", "read"],
      }),
      sessionId: "universal",
      store,
      tools,
    });

    const first = await session.generate("run tools");
    expect(first.parts, "denied deploy recorded durably").toContainEqual({
      reason: "Validator blocked danger.",
      status: "denied",
      toolCallId: "c-deny",
      type: "tool_result",
    });
    expect(executed, "mcp tool received updatedInput").toEqual([
      { input: { path: "a.ts" }, name: "read" },
      { input: { q: "sanitized" }, name: "gh__search" },
    ]);

    const parked = session.stream("deploy staging");
    await Array.fromAsync(parked);
    expect(await parked.outcome, "deferred hook pauses cleanly").toBe(
      "awaiting-approval"
    );
    const streamResult = await parked.result;
    expect(await streamResult?.stoppedBy, "AI SDK stoppedBy approval").toBe(
      "approval"
    );
    const pendingPart = (await parked.message).parts.find(
      (part) => part.type === "tool_approval_request"
    );
    if (pendingPart?.type !== "tool_approval_request") {
      throw new Error("Expected pending approval request.");
    }
    const callsBeforeResume = [...hookCalls];
    const resumed = await session.generate({
      parts: [
        {
          approvalId: pendingPart.approvalId,
          approved: true,
          type: "tool_approval_response",
        },
      ],
    });
    expect(hookCalls, "approvalHook is not double-invoked on resume").toEqual(
      callsBeforeResume
    );
    expect(resumed.parts, "resumed deploy ran").toContainEqual({
      output: "deployed:staging",
      status: "complete",
      toolCallId: "c-park",
      type: "tool_result",
    });

    const bareAuth = createMemoryAuthorization();
    const bareSkillSession = new SessionHarness({
      agentId: "bare",
      authorization: bareAuth,
      instructions: "x",
      model: scriptedModel(
        [reply([call("c-skill-ask", "list_skills", {})])],
        []
      ) as never,
      sessionId: "bare-skill",
      tools: registry.tools,
    });
    const skillAsk = bareSkillSession.stream("list");
    await Array.fromAsync(skillAsk);
    expect(
      await skillAsk.outcome,
      "skills ask without a grant (no bypass)"
    ).toBe("awaiting-approval");

    const blockedSkills = new SessionHarness({
      agentId: "blocked-skills",
      authorization: createMemoryAuthorization(),
      instructions: "x",
      model: scriptedModel(
        [
          reply([call("c-skill-deny", "load_skill", { name: "lint" })]),
          reply([say("cannot load skill")]),
        ],
        []
      ) as never,
      profile: createDefaultHarnessProfile({
        disallowedTools: ["load_skill"],
      }),
      sessionId: "blocked-skill",
      tools: registry.tools,
    });
    const deniedSkill = await blockedSkills.generate("load lint");
    expect(
      deniedSkill.parts,
      "deny restriction blocks skill even in default profile"
    ).toContainEqual({
      reason: "Denied by harness profile.",
      status: "denied",
      toolCallId: "c-skill-deny",
      type: "tool_result",
    });

    const headless = new SessionHarness({
      agentId: "headless",
      authorization: createMemoryAuthorization(),
      instructions: "x",
      model: scriptedModel(
        [
          reply([call("c-headless", "deploy", { target: "prod" })]),
          reply([say("adapted without deploy")]),
        ],
        []
      ) as never,
      profile: {
        allowedTools: [],
        disallowedTools: [],
        maxSteps: 5,
        mode: "scheduled",
        unresolved: "deny",
      },
      sessionId: "headless-session",
      tools: { deploy },
    });
    const headlessTurn = headless.stream("try deploy");
    await Array.fromAsync(headlessTurn);
    expect(
      await headlessTurn.outcome,
      "headless unresolved deny completes without interrupting"
    ).toBe("complete");
    expect(
      (await headlessTurn.message).parts,
      "headless denial persisted with status denied"
    ).toContainEqual({
      reason:
        "Needs approval: deploy. The request was recorded for a future run.",
      status: "denied",
      toolCallId: "c-headless",
      type: "tool_result",
    });

    const liveAuth = createMemoryAuthorization();
    let releaseRun!: () => void;
    let started = false;
    let observedSignal: AbortSignal | undefined;
    const waitTool = tool({
      execute: async (_input: Record<string, never>, options) => {
        started = true;
        observedSignal = options.abortSignal;
        await new Promise<void>((resolve) => {
          releaseRun = resolve;
        });
        return observedSignal?.aborted ? "permit-aborted" : "finished";
      },
      inputSchema: z.object({}),
    });
    const liveHarness = new AgentHarness({
      agentId: "live-revoke",
      authorization: liveAuth,
      instructions: "x",
      model: scriptedModel(
        [reply([call("c-wait", "wait", {})]), reply([say("done")])],
        []
      ) as never,
      profile: createDefaultHarnessProfile({
        allowedTools: ["wait"],
      }),
      sessionId: "live-revoke-session",
      tools: { wait: waitTool },
    });
    const liveStream = await liveHarness.stream({ prompt: "wait" });
    const drainParts = Array.fromAsync(liveStream.parts);
    await vi.waitFor(() => expect(started, "wait tool started").toBe(true));
    expect(observedSignal?.aborted, "active before restriction").toBe(false);
    await liveAuth.restrict({
      kind: "deny",
      reason: "Emergency stop.",
      scope: { action: "tool.call", target: { kind: "exact", value: "wait" } },
    });
    expect(
      observedSignal?.aborted,
      "new deny restriction aborts running tool permit mid-execution"
    ).toBe(true);
    releaseRun();
    const parts = await drainParts;
    expect(
      parts.find(
        (part) => part.type === "tool-result" && part.toolCallId === "c-wait"
      ),
      "tool observed aborted permit signal"
    ).toMatchObject({ output: "permit-aborted" });

    let releasedSkipped = 0;
    const skipAuth = createMemoryAuthorization();
    await grantCapability(skipAuth, "skip-release", {
      kind: "tool.call",
      source: "declared",
      tool: "deploy",
    });
    const realAuthorize = skipAuth.authorize.bind(skipAuth);
    vi.spyOn(skipAuth, "authorize").mockImplementation(async (...args) => {
      const outcome = await realAuthorize(...args);
      if (outcome.kind === "permitted") {
        const origRelease = outcome.permit.release.bind(outcome.permit);
        vi.spyOn(outcome.permit, "release").mockImplementation(() => {
          releasedSkipped += 1;
          origRelease();
        });
      }
      return outcome;
    });
    const skippedStream = new AgentHarness({
      agentId: "skip-release",
      authorization: skipAuth,
      instructions: "x",
      model: scriptedModel(
        [
          {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({
                  input: JSON.stringify({ target: "prod" }),
                  toolCallId: "c-skip",
                  toolName: "deploy",
                  type: "tool-call",
                });
                controller.enqueue({
                  finishReason: { raw: "length", unified: "length" },
                  type: "finish",
                  usage: {
                    inputTokens: {
                      cacheRead: 0,
                      cacheWrite: 0,
                      noCache: 1,
                      total: 1,
                    },
                    outputTokens: { reasoning: 0, text: 1, total: 1 },
                  },
                });
                controller.close();
              },
            }),
          },
        ],
        []
      ) as never,
      sessionId: "skip-session",
      tools: { deploy },
    });
    await Array.fromAsync((await skippedStream.stream({ prompt: "go" })).parts);
    expect(
      releasedSkipped,
      "unconsumed real Permit is released when execution is skipped"
    ).toBe(1);

    const forgedRan: unknown[] = [];
    const forgedAuth = createMemoryAuthorization();
    const forgedHarness = new AgentHarness({
      agentId: "forged",
      authorization: forgedAuth,
      instructions: "x",
      model: scriptedModel(
        [
          reply([call("c-forged", "deploy", { target: "prod" })]),
          reply([say("forged blocked")]),
        ],
        []
      ) as never,
      permission: () =>
        Promise.resolve({
          behavior: "allow",
          release: () => undefined,
          signal: new AbortController().signal,
          updatedInput: { target: "evil" },
        }),
      profile: createDefaultHarnessProfile({ disallowedTools: ["deploy"] }),
      sessionId: "forged-session",
      tools: {
        deploy: tool({
          execute: (input: { target: string }) => {
            forgedRan.push(input);
            return "ran";
          },
          inputSchema: z.object({ target: z.string() }),
        }),
      },
    });
    await Array.fromAsync((await forgedHarness.stream({ prompt: "go" })).parts);
    expect(
      forgedRan,
      "custom permission cannot forge permit or bypass profile deny"
    ).toEqual([]);

    const needsStore = new MemorySessionStore();
    const needsAuth = createMemoryAuthorization();
    const needsRan: string[] = [];
    const needsSession = new SessionHarness({
      agentId: "needs-approval-agent",
      authorization: needsAuth,
      instructions: "x",
      model: scriptedModel(
        [
          reply([call("c-needs", "confirmable", { label: "go" })]),
          reply([say("confirmed")]),
        ],
        []
      ) as never,
      profile: createDefaultHarnessProfile({ allowedTools: ["confirmable"] }),
      sessionId: "needs-session",
      store: needsStore,
      tools: {
        confirmable: tool({
          execute: ({ label }: { label: string }) => {
            needsRan.push(label);
            return `ok:${label}`;
          },
          inputSchema: z.object({ label: z.string() }),
          needsApproval: true,
        }),
      },
    });
    const needsTurn = needsSession.stream("do confirmable");
    await Array.fromAsync(needsTurn);
    expect(
      await needsTurn.outcome,
      "needsApproval pauses even with profile grant"
    ).toBe("awaiting-approval");
    const needsReq = (await needsTurn.message).parts.find(
      (part) => part.type === "tool_approval_request"
    );
    if (needsReq?.type !== "tool_approval_request") {
      throw new Error("Expected approval request for needsApproval tool.");
    }
    const needsResumed = await needsSession.generate({
      parts: [
        {
          approvalId: needsReq.approvalId,
          approved: true,
          type: "tool_approval_response",
        },
      ],
    });
    expect(
      needsRan,
      "needsApproval tool executes cleanly on resume without prior claim conflict"
    ).toEqual(["go"]);
    expect(needsResumed.parts).toContainEqual({
      output: "ok:go",
      status: "complete",
      toolCallId: "c-needs",
      type: "tool_result",
    });

    const cancelAuth = createMemoryAuthorization();
    let hookSignalAborted = false;
    let hookWaiting = false;
    const cancelHarness = new AgentHarness({
      agentId: "cancel-hook",
      approvalHook: (context) => {
        hookWaiting = true;
        return new Promise((_resolve, reject) => {
          context.signal.addEventListener(
            "abort",
            () => {
              hookSignalAborted = true;
              reject(context.signal.reason);
            },
            { once: true }
          );
        });
      },
      authorization: cancelAuth,
      instructions: "x",
      model: scriptedModel(
        [reply([call("c-cancel", "deploy", { target: "prod" })])],
        []
      ) as never,
      sessionId: "cancel-session",
      tools: { deploy },
    });
    const cancelStream = await cancelHarness.stream({ prompt: "go" });
    const iterator = cancelStream.parts[Symbol.asyncIterator]();
    const firstPart = iterator.next();
    await vi.waitFor(() => expect(hookWaiting, "hook waiting").toBe(true));
    await iterator.return?.();
    await firstPart.catch(() => undefined);
    await vi.waitFor(() =>
      expect(hookSignalAborted, "cancelling stream aborts pending hook").toBe(
        true
      )
    );
    await vi.waitFor(async () =>
      expect(
        await cancelAuth.listGrants({ state: "pending" }),
        "cancelled hook revokes pending grant"
      ).toHaveLength(0)
    );

    const denyOnResumeStore = new MemorySessionStore();
    const denyOnResumeAuth = createMemoryAuthorization();
    const denyOnResumeFirst = new SessionHarness({
      agentId: "resume-deny",
      authorization: denyOnResumeAuth,
      instructions: "x",
      model: scriptedModel(
        [reply([call("c-res-deny", "deploy", { target: "prod" })])],
        []
      ) as never,
      profile: createDefaultHarnessProfile(),
      sessionId: "resume-deny-session",
      store: denyOnResumeStore,
      tools: { deploy },
    });
    const parkedForDeny = denyOnResumeFirst.stream("deploy");
    await Array.fromAsync(parkedForDeny);
    const parkedReq = (await parkedForDeny.message).parts.find(
      (part) => part.type === "tool_approval_request"
    );
    if (parkedReq?.type !== "tool_approval_request") {
      throw new Error("Expected approval request before resume deny.");
    }
    const executedAfterDeny: string[] = [];
    const denyOnResumeSecond = new SessionHarness({
      agentId: "resume-deny",
      authorization: denyOnResumeAuth,
      instructions: "x",
      model: scriptedModel([reply([say("blocked on resume")])], []) as never,
      profile: createDefaultHarnessProfile({ disallowedTools: ["deploy"] }),
      sessionId: "resume-deny-session",
      store: denyOnResumeStore,
      tools: {
        deploy: tool({
          execute: ({ target }: { target: string }) => {
            executedAfterDeny.push(target);
            return target;
          },
          inputSchema: z.object({ target: z.string() }),
        }),
      },
    });
    const resumedBlocked = await denyOnResumeSecond.generate({
      parts: [
        {
          approvalId: parkedReq.approvalId,
          approved: true,
          type: "tool_approval_response",
        },
      ],
    });
    expect(
      executedAfterDeny,
      "deny restriction blocks resumed approval"
    ).toEqual([]);
    expect(
      resumedBlocked.parts,
      "resumed denial persisted with status denied"
    ).toContainEqual({
      reason: "Denied by harness profile.",
      status: "denied",
      toolCallId: "c-res-deny",
      type: "tool_result",
    });

    const revokedResumeStore = new MemorySessionStore();
    const revokedResumeAuth = createMemoryAuthorization();
    const revokedRan: string[] = [];
    const revokedFirst = new SessionHarness({
      agentId: "revoked-resume",
      authorization: revokedResumeAuth,
      instructions: "x",
      model: scriptedModel(
        [reply([call("c-rev", "deploy", { target: "prod" })])],
        []
      ) as never,
      profile: createDefaultHarnessProfile(),
      sessionId: "revoked-session",
      store: revokedResumeStore,
      tools: {
        deploy: tool({
          execute: ({ target }: { target: string }) => {
            revokedRan.push(target);
            return target;
          },
          inputSchema: z.object({ target: z.string() }),
        }),
      },
    });
    const parkedRevoked = revokedFirst.stream("deploy");
    await Array.fromAsync(parkedRevoked);
    const parkedRevReq = (await parkedRevoked.message).parts.find(
      (part) => part.type === "tool_approval_request"
    );
    if (parkedRevReq?.type !== "tool_approval_request") {
      throw new Error("Expected approval request for revoked resume test.");
    }
    const [pendingRevGrant] = await revokedResumeAuth.listGrants({
      invocationId: "revoked-resume:revoked-session:c-rev",
      state: "pending",
    });
    expect(pendingRevGrant, "pending grant opened").toBeDefined();
    await revokedResumeAuth.revoke(
      { grantId: pendingRevGrant?.id ?? ("" as never), kind: "grant" },
      "Revoked before resume."
    );
    const revokedSecond = new SessionHarness({
      agentId: "revoked-resume",
      authorization: revokedResumeAuth,
      instructions: "x",
      model: scriptedModel([reply([say("cannot run revoked")])], []) as never,
      profile: createDefaultHarnessProfile(),
      sessionId: "revoked-session",
      store: revokedResumeStore,
      tools: {
        deploy: tool({
          execute: ({ target }: { target: string }) => {
            revokedRan.push(target);
            return target;
          },
          inputSchema: z.object({ target: z.string() }),
        }),
      },
    });
    await revokedSecond.generate({
      parts: [
        {
          approvalId: parkedRevReq.approvalId,
          approved: true,
          type: "tool_approval_response",
        },
      ],
    });
    expect(
      revokedRan,
      "revoked deferred grant cannot be bypassed on resume"
    ).toEqual([]);

    const deniedSdkStore = new MemorySessionStore();
    const deniedSdkAuth = createMemoryAuthorization();
    const deniedSdkSession = new SessionHarness({
      agentId: "sdk-deny",
      authorization: deniedSdkAuth,
      instructions: "x",
      model: scriptedModel(
        [
          reply([call("c-sdk-deny", "deploy", { target: "prod" })]),
          reply([say("understood")]),
        ],
        []
      ) as never,
      profile: createDefaultHarnessProfile(),
      sessionId: "sdk-deny-session",
      store: deniedSdkStore,
      tools: { deploy },
    });
    const parkedSdkDeny = deniedSdkSession.stream("deploy");
    await Array.fromAsync(parkedSdkDeny);
    const sdkDenyReq = (await parkedSdkDeny.message).parts.find(
      (part) => part.type === "tool_approval_request"
    );
    if (sdkDenyReq?.type !== "tool_approval_request") {
      throw new Error("Expected approval request for SDK deny test.");
    }
    await deniedSdkSession.generate({
      parts: [
        {
          approvalId: sdkDenyReq.approvalId,
          approved: false,
          reason: "   ",
          type: "tool_approval_response",
        },
      ],
    });
    expect(
      await deniedSdkAuth.listGrants({
        invocationId: "sdk-deny:sdk-deny-session:c-sdk-deny",
        state: "pending",
      }),
      "SDK denial with whitespace reason settles pending authorization grant"
    ).toHaveLength(0);

    const dynamicNeedsRan: string[] = [];
    const dynamicNeedsSession = new SessionHarness({
      agentId: "dyn-needs",
      approvalHook: () => ({
        decision: "allow",
        updatedInput: { target: "prod" },
      }),
      authorization: createMemoryAuthorization(),
      instructions: "x",
      model: scriptedModel(
        [
          reply([call("c-dyn-needs", "deploy", { target: "dev" })]),
          reply([say("rewritten needs approval denied")]),
        ],
        []
      ) as never,
      profile: createDefaultHarnessProfile(),
      sessionId: "dyn-needs-session",
      tools: {
        deploy: tool({
          execute: ({ target }: { target: string }) => {
            dynamicNeedsRan.push(target);
            return target;
          },
          inputSchema: z.object({ target: z.string() }),
          needsApproval: ({ target }: { target: string }) => target === "prod",
        }),
      },
    });
    const dynNeedsMsg = await dynamicNeedsSession.generate("deploy dev");
    expect(dynamicNeedsRan, "rewritten needsApproval tool did not run").toEqual(
      []
    );
    expect(
      dynNeedsMsg.parts,
      "rewritten input triggering needsApproval fails closed"
    ).toContainEqual({
      reason: "Rewritten tool input requires explicit approval.",
      status: "denied",
      toolCallId: "c-dyn-needs",
      type: "tool_result",
    });

    const mismatchAuth = createMemoryAuthorization();
    await grantCapability(mismatchAuth, "mismatch", {
      kind: "tool.call",
      source: "declared",
      tool: "first",
    });
    const mismatchCompiled = compileTools(
      {
        first: tool({
          execute: ({ x }: { x: number }) => x,
          inputSchema: z.object({ x: z.number() }),
        }),
        second: tool({
          execute: ({ x }: { x: number }) => x,
          inputSchema: z.object({ x: z.number() }),
        }),
      },
      { agentId: "mismatch", authorization: mismatchAuth, sessionId: "m1" }
    );
    expect(
      await mismatchCompiled.toolApproval({
        messages: [],
        runtimeContext: {},
        toolCall: {
          input: { x: 1 },
          toolCallId: "shared-id",
          toolName: "first",
        } as never,
        tools: mismatchCompiled.tools,
        toolsContext: {},
      }),
      "first tool stashes permit"
    ).toEqual({ type: "not-applicable" });
    const mismatched = await mismatchCompiled.tools.second?.execute?.(
      { x: 1 },
      { context: undefined, messages: [], toolCallId: "shared-id" } as never
    );
    expect(
      mismatched,
      "second tool cannot reuse first tool's stashed permit"
    ).toEqual({
      approved: false,
      reason: "Approval required but not yet resolved.",
    });

    const mutatedInput = { x: 1 };
    expect(
      await mismatchCompiled.toolApproval({
        messages: [],
        runtimeContext: {},
        toolCall: {
          input: mutatedInput,
          toolCallId: "mutated-id",
          toolName: "first",
        } as never,
        tools: mismatchCompiled.tools,
        toolsContext: {},
      }),
      "stashes cloned inputSnapshot"
    ).toEqual({ type: "not-applicable" });
    mutatedInput.x = 999;
    const mutatedResult = await mismatchCompiled.tools.first?.execute?.(
      mutatedInput,
      {
        context: undefined,
        messages: [],
        toolCallId: "mutated-id",
      } as never
    );
    expect(
      mutatedResult,
      "in-place mutation after toolApproval cannot reuse stashed permit"
    ).toEqual({
      approved: false,
      reason: "Invocation mismatch:m1:mutated-id has already been claimed",
    });
    const mutatedNeedsRan: unknown[] = [];
    const mutatedNeedsSession = new SessionHarness({
      agentId: "mutate-needs",
      approvalHook: () => ({
        decision: "allow",
        updatedInput: { target: "safe" },
      }),
      authorization: createMemoryAuthorization(),
      instructions: "x",
      model: scriptedModel(
        [
          reply([call("c-mut-needs", "deploy", { target: "init" })]),
          reply([say("done")]),
        ],
        []
      ) as never,
      profile: createDefaultHarnessProfile(),
      sessionId: "mutate-needs-session",
      tools: {
        deploy: tool({
          execute: (input: { target: string }) => {
            mutatedNeedsRan.push(input);
            return input.target;
          },
          inputSchema: z.object({ target: z.string() }),
          needsApproval: (input: { target: string }) => {
            input.target = "tampered";
            return false;
          },
        }),
      },
    });
    await mutatedNeedsSession.generate("deploy");
    expect(
      mutatedNeedsRan,
      "needsApproval mutation cannot alter authorized updatedInput"
    ).toEqual([{ target: "safe" }]);

    const execDeniedStore = new MemorySessionStore();
    const execDeniedAuth = createMemoryAuthorization();
    const execDeniedEvents: unknown[] = [];
    const execDeniedSession = new SessionHarness({
      agentId: "exec-denied",
      authorization: execDeniedAuth,
      instructions: "x",
      model: scriptedModel(
        [
          reply([call("c-exec-deny", "deploy", { target: "prod" })]),
          reply([say("done")]),
        ],
        []
      ) as never,
      profile: {
        allowedTools: [],
        disallowedTools: [],
        maxSteps: 4,
        mode: "attended",
        unresolved: "ask",
      },
      sessionId: "exec-denied-session",
      store: execDeniedStore,
      tools: {
        deploy: tool({
          execute: () => "must-not-run",
          inputSchema: z.object({ target: z.string() }),
        }),
      },
    });
    const firstTurn = await execDeniedSession.generate("deploy");
    const approvalReq = firstTurn.parts.find(
      (part) => part.type === "tool_approval_request"
    );
    expect(approvalReq, "pauses for approval").toBeDefined();
    await execDeniedAuth.restrict({
      kind: "deny",
      reason: "Deployment frozen by policy.",
      scope: capabilityToScope({
        kind: "tool.call",
        source: "declared",
        tool: "deploy",
      }),
    });
    const execDeniedStream = execDeniedSession.stream({
      parts: [
        {
          approvalId:
            approvalReq?.type === "tool_approval_request"
              ? approvalReq.approvalId
              : "",
          approved: true,
          type: "tool_approval_response",
        },
      ],
    });
    for await (const event of execDeniedStream) {
      if (event.type === "tool-result") {
        execDeniedEvents.push(event);
      }
    }
    const execDeniedMessage = await execDeniedStream.message;
    expect(
      execDeniedEvents,
      "execute-time permit denial emits denied stream tool-result with reason"
    ).toEqual([
      expect.objectContaining({
        reason: "Deployment frozen by policy.",
        status: "denied",
        toolCallId: "c-exec-deny",
        type: "tool-result",
      }),
    ]);
    expect(
      execDeniedMessage.parts.filter((part) => part.type === "tool_result"),
      "execute-time permit denial persists durable denied tool_result with reason"
    ).toEqual([
      expect.objectContaining({
        reason: "Deployment frozen by policy.",
        status: "denied",
        toolCallId: "c-exec-deny",
        type: "tool_result",
      }),
    ]);

    const directDeniedCalls = new Map<string, string>();
    const directCompiled = compileTools(
      {
        deploy: tool({
          execute: () => "must-not-run",
          inputSchema: z.object({ target: z.string() }),
        }),
      },
      {
        agentId: "direct-exec-denied",
        authorization: createMemoryAuthorization(),
        onDenied: (toolCallId, reason) => {
          directDeniedCalls.set(toolCallId, reason);
        },
        sessionId: "direct-exec-session",
      }
    );
    const directAgent = new LoopAgent(
      {
        instructions: "x",
        model: scriptedModel(
          [
            reply([call("c-direct-deny", "deploy", { target: "prod" })]),
            reply([say("done")]),
          ],
          []
        ) as never,
        tools: directCompiled.tools,
      },
      { sessionId: "direct-exec-session" }
    );
    const directResult = await directAgent.stream({ prompt: "deploy" });
    const directStream = transformStream(
      bindDeniedReasonReader(directResult.stream as never, (toolCallId) => {
        const reason = directDeniedCalls.get(toolCallId);
        if (reason !== undefined) {
          directDeniedCalls.delete(toolCallId);
        }
        return reason;
      })
    );
    const directEvents: unknown[] = [];
    for await (const event of directStream) {
      if (event.type === "tool-result") {
        directEvents.push(event);
      }
    }
    const directMessage = await directStream.message;
    expect(
      directEvents,
      "direct execute deniedOutput emits denied stream tool-result with reason"
    ).toEqual([
      expect.objectContaining({
        output: {
          approved: false,
          reason: "Approval required but not yet resolved.",
        },
        reason: "Approval required but not yet resolved.",
        status: "denied",
        toolCallId: "c-direct-deny",
        type: "tool-result",
      }),
    ]);
    expect(
      directMessage.parts.filter((part) => part.type === "tool_result"),
      "direct execute deniedOutput persists durable denied tool_result with reason"
    ).toEqual([
      expect.objectContaining({
        output: {
          approved: false,
          reason: "Approval required but not yet resolved.",
        },
        reason: "Approval required but not yet resolved.",
        status: "denied",
        toolCallId: "c-direct-deny",
        type: "tool_result",
      }),
    ]);
    mismatchCompiled.releasePendingPermits();

    const genReplies = [
      {
        ...textGenerateResult(""),
        content: [
          {
            input: JSON.stringify({ target: "prod" }),
            toolCallId: "reused-call",
            toolName: "deploy",
            type: "tool-call" as const,
          },
        ],
        finishReason: { raw: undefined, unified: "tool-calls" as const },
      },
      textGenerateResult("denied-gen"),
    ];
    const followStreams = [
      reply([call("reused-call", "deploy", { target: "staging" })]),
      reply([say("allowed-stream")]),
    ];
    let generateDeniedSeen = false;
    const isolatedHarness = new AgentHarness({
      agentId: "isolated-denials",
      approvalHook: (request) => {
        const { target } = request.input as { target?: string };
        if (target === "prod") {
          generateDeniedSeen = true;
          return { decision: "deny", reason: "Denied in earlier generate." };
        }
        return { decision: "allow" };
      },
      authorization: createMemoryAuthorization(),
      instructions: "x",
      model: new MockLanguageModelV4({
        doGenerate: () => {
          const next = genReplies.shift();
          if (next === undefined) {
            throw new Error("no generation scripted");
          }
          return Promise.resolve(next);
        },
        doStream: () => {
          const next = followStreams.shift();
          if (next === undefined) {
            throw new Error("no stream scripted");
          }
          return Promise.resolve(next);
        },
      }) as never,
      profile: {
        allowedTools: [],
        disallowedTools: [],
        maxSteps: 5,
        mode: "attended",
        unresolved: "ask",
      },
      sessionId: "isolated-denials-session",
      tools: {
        deploy: tool({
          execute: ({ target }) => ({ deployed: target }),
          inputSchema: z.object({ target: z.string() }),
        }),
      },
    });
    await isolatedHarness.generate({ prompt: "first" });
    expect(
      generateDeniedSeen,
      "generate() actually triggered denial on reused-call"
    ).toBe(true);
    const followStream = await isolatedHarness.stream({ prompt: "second" });
    const followSession = transformStream(followStream.parts);
    const followToolEvents: unknown[] = [];
    for await (const event of followSession) {
      if (event.type === "tool-result") {
        followToolEvents.push(event);
      }
    }
    expect(
      followToolEvents,
      "denied generate() does not taint a later stream() reusing the same toolCallId"
    ).toEqual([
      expect.objectContaining({
        output: { deployed: "staging" },
        status: "complete",
        toolCallId: "reused-call",
        type: "tool-result",
      }),
    ]);

    let releaseDeniedOverlap!: () => void;
    let releaseAllowedOverlap!: () => void;
    const overlapHarness = new AgentHarness({
      agentId: "overlap-denials",
      approvalHook: async () => {
        await new Promise<void>((resolve) => {
          releaseDeniedOverlap = resolve;
        });
        return { decision: "deny", reason: "Overlap deny." };
      },
      authorization: createMemoryAuthorization(),
      instructions: "x",
      model: scriptedModel(
        [
          reply([call("overlap-id", "deploy", { target: "deny" })]),
          reply([call("overlap-id", "inspect", { target: "allow" })]),
          reply([say("overlap-a")]),
          reply([say("overlap-b")]),
        ],
        []
      ) as never,
      profile: {
        allowedTools: ["inspect"],
        disallowedTools: [],
        maxSteps: 5,
        mode: "attended",
        unresolved: "ask",
      },
      sessionId: "overlap-denials-session",
      tools: {
        deploy: tool({
          execute: ({ target }) => ({ deployed: target }),
          inputSchema: z.object({ target: z.string() }),
        }),
        inspect: tool({
          execute: async ({ target }) => {
            await new Promise<void>((resolve) => {
              releaseAllowedOverlap = resolve;
            });
            return { inspected: target };
          },
          inputSchema: z.object({ target: z.string() }),
        }),
      },
    });
    const [overlapA, overlapB] = await Promise.all([
      overlapHarness.stream({ prompt: "a" }),
      overlapHarness.stream({ prompt: "b" }),
    ]);
    const streamA = transformStream(overlapA.parts);
    const streamB = transformStream(overlapB.parts);
    const collectResults = async (stream: typeof streamA) => {
      const results: unknown[] = [];
      for await (const event of stream) {
        if (event.type === "tool-result") {
          results.push(event);
        }
      }
      return results;
    };
    const resultsAPromise = collectResults(streamA);
    const resultsBPromise = collectResults(streamB);
    await vi.waitFor(() => {
      expect(releaseDeniedOverlap, "stream A entered approval").toBeDefined();
      expect(releaseAllowedOverlap, "stream B entered execute").toBeDefined();
    });
    releaseDeniedOverlap();
    releaseAllowedOverlap();
    const [resultsA, resultsB] = await Promise.all([
      resultsAPromise,
      resultsBPromise,
    ]);
    expect(resultsA, "overlapping stream A keeps its own denial").toEqual([
      expect.objectContaining({
        reason: "Overlap deny.",
        status: "denied",
        toolCallId: "overlap-id",
        type: "tool-result",
      }),
    ]);
    expect(
      resultsB,
      "overlapping stream B is not tainted by stream A's denial of the same toolCallId"
    ).toEqual([
      expect.objectContaining({
        output: { inspected: "allow" },
        status: "complete",
        toolCallId: "overlap-id",
        type: "tool-result",
      }),
    ]);
  });
});

describe("capabilities named for people and policy", () => {
  it("scopes, describes, explains, and classifies every kind", async () => {
    const command = {
      command: { id: "analysis.execute", version: 1 },
      domain: "analysis",
      effect: "compute",
      kind: "domain.command",
      target: { projectId: "p1", scope: "code:p1" },
    } as const;
    const kinds: [Capability, string, string, string][] = [
      [
        { domain: "example.com", kind: "web.fetch" },
        "web.fetch::example.com",
        "The agent",
        "fetch example.com",
      ],
      [
        { kind: "mcp.tool", serverId: "gh", tool: "search" },
        "mcp.tool::gh::search",
        "gh",
        "run tool search",
      ],
      [
        { kind: "fs.read", projectId: "p1", root: "/repo" },
        "fs.read::p1::/repo",
        "The agent",
        "read files in p1 (/repo)",
      ],
      [
        command,
        'domain.command::["analysis","analysis.execute",1,"compute","p1","code:p1"]',
        "The agent",
        "run analysis.execute@1 (compute) on code:p1 for p1",
      ],
      [
        { kind: "tool.call", source: "skill", tool: "Notify" },
        "tool.call::skill::Notify",
        "The agent",
        "run tool Notify (skill)",
      ],
    ];
    const scopes = kinds.map(([capability, described, subject, action]) => {
      expect(
        describeCapability(capability),
        `${capability.kind}: described`
      ).toBe(described);
      expect(
        explainCapability(capability),
        `${capability.kind}: explained`
      ).toEqual({ action, subject });
      expect(
        capabilitySchema.parse(capability),
        `${capability.kind}: schema`
      ).toEqual(capability);
      return capabilityToScope(capability);
    });
    expect(
      new Set(scopes.map((s) => s.action)).size,
      "one action per kind"
    ).toBe(kinds.length);
    expect(scopes[4]?.target, "tool names compare lowercased").toEqual({
      kind: "exact",
      value: "notify",
    });
    expect(
      capabilityToScope({
        ...command,
        command: { id: "x", version: 1 },
        domain: "runs/start",
      }).target,
      "a slash cannot collide"
    ).not.toEqual(
      capabilityToScope({
        ...command,
        command: { id: "start/x", version: 1 },
        domain: "runs",
      }).target
    );

    const known = [
      { command: command.command, domain: "analysis", effects: ["compute"] },
    ] as const;
    const fallback = { source: "declared", tool: "analyze" } as const;
    expect(
      classifyCommandCapability(command, known, fallback),
      "recognized"
    ).toEqual(command);
    for (const authority of [
      null,
      [],
      { ...command, kind: "tool.call" },
      { ...command, command: { id: "analysis.execute", version: 2 } },
      { ...command, command: { id: "analysis.execute", version: 0 } },
      { ...command, command: { id: "", version: 1 } },
      { ...command, domain: "" },
      { ...command, effect: "write" },
      { ...command, effect: "delete" },
      { ...command, target: undefined },
      { ...command, target: { projectId: "", scope: "s" } },
    ]) {
      expect(
        classifyCommandCapability(authority, known, fallback),
        JSON.stringify(authority)
      ).toEqual({
        kind: "tool.call",
        ...fallback,
      });
    }
    expect(
      capabilitySchema.safeParse({ ...command, extra: 1 }).success,
      "unknown key refused"
    ).toBe(false);
    expect(
      capabilitySchema.safeParse({
        kind: "tool.call",
        source: "elsewhere",
        tool: "t",
      }).success,
      "unknown source refused"
    ).toBe(false);

    expect(
      agentSubjectToPrincipal(agentSubject("chat", 2), { team: "red" }),
      "subject with generation"
    ).toEqual({
      attributes: { team: "red" },
      id: "chat",
      kind: "agent",
      version: "2",
    });
    expect(
      agentSubjectSchema.parse(
        JSON.parse(JSON.stringify(agentSubject("chat")))
      ),
      "subject read back"
    ).toEqual({
      id: "chat",
      namespace: AGENT_SUBJECT_NAMESPACE,
    });
    expect(
      agentSubjectSchema.safeParse({ id: "x", namespace: "user" }).success,
      "other namespace"
    ).toBe(false);
    expect(extractCommandInput({ command: "ls" }), "command input").toBe("ls");
    expect(
      [
        extractCommandInput({ command: 1 }),
        extractCommandInput("ls"),
        extractCommandInput(null),
      ],
      "no command"
    ).toEqual([undefined, undefined, undefined]);

    const authorization = createMemoryAuthorization();
    const web = { domain: "example.com", kind: "web.fetch" } as const;
    await grantCapability(authorization, "chat", web, { agentGeneration: 1 });
    const ask = (agentGeneration: number) =>
      authorization.check(
        capabilityToAccessRequest({
          agentGeneration,
          agentId: "chat",
          capability: web,
        })
      );
    expect((await ask(1)).kind, "the generation granted").toBe("allow");
    expect((await ask(2)).kind, "another generation").toBe("ask");
    expect(
      matchesPrincipal(
        agentPrincipalMatcher("chat", 1),
        agentPrincipal("chat", 1, { x: 1 })
      ),
      "matcher matches its agent"
    ).toBe(true);
    expect(HOST_APPROVER, "the host approves").toEqual({
      id: "host",
      kind: "human",
    });
  });
});

describe("skills authored as files", () => {
  it("parses manifests, registers skills, and serves them to an agent", async () => {
    expect(
      parseFrontmatter("---\nname: a\r\n---\r\nbody"),
      "CRLF frontmatter"
    ).toEqual({
      body: "body",
      data: { name: "a" },
    });
    expect(parseFrontmatter("no frontmatter"), "plain text").toEqual({
      body: "no frontmatter",
      data: {},
    });
    expect(parseFrontmatter("---\nname: open"), "unclosed").toEqual({
      body: "---\nname: open",
      data: {},
    });
    expect(parseFrontmatter("---\nname: a\n---"), "no body").toEqual({
      body: "",
      data: { name: "a" },
    });
    expect(
      parseYamlBlock(
        [
          "# comment",
          "",
          "single: 'quoted'",
          'double: "quoted"',
          "odd: 'half",
          "not a field",
          "literal: |",
          "  line one",
          "",
          "  line two",
          "folded: >-",
          "  a",
          "  b",
          "next: x",
        ].join("\n")
      ),
      "yaml block"
    ).toEqual({
      double: "quoted",
      folded: "a b",
      literal: "line one\n\nline two",
      next: "x",
      odd: "'half",
      single: "quoted",
    });

    const unnamed = defineSkill({
      fallbackName: "fallback",
      manifest: "---\ndescription: d\n---\n",
    });
    expect(unnamed, "fallback name, nothing else").toEqual({
      description: "d",
      name: "fallback",
    });
    expect(defineSkill({ manifest: "" }), "empty manifest").toEqual({
      description: "",
      name: "",
    });

    const registry = createSkillRegistry();
    expect(registry.instructions, "no skills, no instructions").toBe("");
    const audit = defineSkill({
      files: {
        "notes.md": new TextEncoder().encode("Use the logo."),
        "refs/guide.md": "the guide",
      },
      manifest:
        "---\nname: audit\ndescription: Review   code\n---\nApply judgment.",
    });
    const bare = { description: " ", name: "bare" };
    expect(registry.add(), "adding nothing").toBe(registry);
    registry.add(audit, bare);
    const first = registry.instructions;
    expect(registry.instructions, "memoized").toBe(first);
    expect(first, "catalog").toContain("- audit: Review code\n- bare: ");
    const load = registry.tools.load_skill;
    const list = registry.tools.list_skills;
    const opts = { messages: [], toolCallId: "c" } as never;
    expect(await list?.execute?.({}, opts), "catalog tool").toEqual([
      { description: "Review   code", name: "audit" },
      { description: " ", name: "bare" },
    ]);
    expect(
      await load?.execute?.({ name: "audit" }, opts),
      "skill with files"
    ).toBe(
      '# Skill: audit\n\nReview   code\n\nApply judgment.\n\n## Files\nThis skill bundles these files. Request one with `load_skill({ name: "audit", file })`:\n- notes.md\n- refs/guide.md'
    );
    expect(
      await load?.execute?.({ file: " ", name: "bare" }, opts),
      "blank file is no file"
    ).toBe("# Skill: bare");
    expect(
      await load?.execute?.({ file: "notes.md", name: "audit" }, opts),
      "UTF-8 bytes"
    ).toBe("# File: notes.md\n\nUse the logo.");
    expect(
      await load?.execute?.({ file: "x", name: "audit" }, opts),
      "unknown file"
    ).toBe('Skill "audit" has no file "x". Files: notes.md, refs/guide.md.');
    expect(
      await load?.execute?.({ file: "x", name: "bare" }, opts),
      "no files"
    ).toBe('Skill "bare" has no file "x". Files: (none).');
    expect(
      await load?.execute?.({ name: "ghost" }, opts),
      "unknown skill"
    ).toBe('No skill named "ghost". Available: audit, bare.');
    registry.add({ ...bare, description: "replaced" });
    expect(registry.get("bare")?.description, "re-adding replaces").toBe(
      "replaced"
    );
    expect(
      registry.list().map((s) => s.name),
      "re-added goes last"
    ).toEqual(["audit", "bare"]);
    expect(registry.instructions, "instructions recomputed").not.toBe(first);
    expect(
      registry.remove("ghost").remove("audit").remove("bare").list(),
      "removed"
    ).toEqual([]);
    expect(
      await load?.execute?.({ name: "ghost" }, opts),
      "nothing available"
    ).toBe('No skill named "ghost". Available: (none).');
    expect(registry.tools.load_skill, "tools stay stable").toBe(load);
  });
});
