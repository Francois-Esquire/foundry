import {
  AgentHarness,
  type AgentModel,
  createAgentPreset,
  type SessionEvent,
  SessionHarness,
  type SessionMessage,
  type SessionPart,
  SessionRevisionError,
  type SessionStore,
  Sessions,
  type TurnLease,
} from "@foundry/agents";
import {
  type AccessRequest,
  agentPrincipal,
  agentPrincipalMatcher,
  type Capability,
  capabilityToAccessRequest,
  capabilityToScope,
  createMemoryAuthorization,
  HOST_APPROVER,
} from "@foundry/agents/authorization";
import {
  createBuiltinCodingHarness,
  createHarnessQuestionTool,
  resolveHarnessQuestion,
  tagTool,
  transformStream,
} from "@foundry/agents/harness";
import { validateRemoteMcpUrl } from "@foundry/agents/mcp";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { SqliteSessionStore } from "@foundry/agents/store/sqlite";
import { tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createPermissiveAuthorization,
  grantCapability,
} from "../helpers/authorizer";
import {
  call,
  createScriptedMockModel,
  reply,
  type StreamResult,
  say,
  textGenerateResult,
  textStreamResult,
  toolCallStreamResult,
} from "../helpers/mock-language-model";
import { recordingStore } from "../helpers/recording-store";
import { libsqlDatabases } from "../helpers/sqlite";
import { finish } from "../helpers/stream-parts";

const sqlite = libsqlDatabases("memory");

const stores: readonly (readonly [string, () => Promise<SessionStore>])[] = [
  ["memory", () => Promise.resolve(new MemorySessionStore())],
  [
    "sqlite",
    async () =>
      new SqliteSessionStore({ database: await sqlite.open(), scope: "b" }),
  ],
];

const text = (t: string): SessionPart[] => [{ text: t, type: "text" }];

const labelOf = (m: SessionMessage): string =>
  m.parts[0]?.type === "text" ? m.parts[0].text : "";

async function seed(sessions: Sessions, labels: string[], sessionId = "s") {
  if (!(await sessions.getSession(sessionId))) {
    await sessions.createSession({ id: sessionId });
  }
  const ids: string[] = [];
  for (const label of labels) {
    ids.push(
      (
        await sessions.appendMessage({
          parts: text(label),
          role: "user",
          sessionId,
        })
      ).id
    );
  }
  return ids;
}

function scripted(streams: StreamResult[], generations: string[] = []) {
  return new MockLanguageModelV4({
    doGenerate: () =>
      Promise.resolve(textGenerateResult(generations.shift() ?? "")),
    doStream: () => {
      const next = streams.shift();
      if (!next) {
        throw new Error("no stream scripted");
      }
      return Promise.resolve(next);
    },
  });
}

async function drain(stream: AsyncIterable<SessionEvent>) {
  const events: SessionEvent[] = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}

describe("approvals across turns", () => {
  async function pending(
    store: MemorySessionStore,
    executed = false,
    approvalId = "a1"
  ) {
    const sessions = new Sessions({ store });
    await sessions.createSession({ id: "s" });
    await seed(sessions, ["do it"]);
    await sessions.appendMessage({
      parts: [
        {
          input: { target: "prod" },
          name: "dangerous",
          toolCallId: "c1",
          type: "tool_call",
        },
        {
          approvalId,
          capability: {
            kind: "tool.call",
            source: "declared",
            tool: "dangerous",
          },
          input: { target: "prod" },
          name: "dangerous",
          toolCallId: "c1",
          type: "tool_approval_request",
        },
        ...(executed
          ? [
              {
                output: "did it",
                toolCallId: "c1",
                type: "tool_result" as const,
              },
            ]
          : []),
      ],
      role: "assistant",
      sessionId: "s",
    });
    return sessions;
  }
  const answer = (approved: boolean, scope?: "always", approvalId = "a1") => ({
    parts: [
      {
        approvalId,
        approved,
        type: "tool_approval_response" as const,
        ...(scope ? { scope } : {}),
      },
    ],
  });
  const dangerous = (
    ran: string[],
    needsApproval: boolean | (() => boolean) = true
  ) =>
    tool({
      execute: ({ target }: { target: string }) => {
        ran.push(target);
        return `did ${target}`;
      },
      inputSchema: z.object({ target: z.string() }),
      needsApproval,
    });

  it("runs an approved call once, even once the tool no longer asks, and refuses a second answer", async () => {
    const store = new MemorySessionStore();
    const authorization = createMemoryAuthorization();
    const grant = await authorization.request({
      holder: agentPrincipalMatcher("agent"),
      invocationId: "agent:s:c1",
      requestedBy: agentPrincipal("agent"),
      scope: capabilityToScope({
        kind: "tool.call",
        source: "declared",
        tool: "dangerous",
      }),
      sessionId: "s",
    });
    const sessions = await pending(store, false, grant.id);
    const ran: string[] = [];
    const harness = new SessionHarness({
      authorization,
      instructions: "x",
      model: scripted([reply([say("done")])]),
      sessionId: "s",
      store,
      tools: { dangerous: dangerous(ran, () => false) },
    });
    const done = await harness.generate(answer(true, "always", grant.id));
    expect(ran).toEqual(["prod"]);
    expect(done.parts).toContainEqual({
      output: "did prod",
      status: "complete",
      toolCallId: "c1",
      type: "tool_result",
    });
    expect((await sessions.listMessages("s")).map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
    ]);
    const twice = await harness.generate(answer(false, undefined, grant.id));
    expect(twice.parts.at(-1)).toEqual({
      message: `Approval "${grant.id}" already has a response`,
      type: "error",
    });
  });

  it("refuses an answer for a call that already ran, and runs nothing for a denial", async () => {
    const executed = new MemorySessionStore();
    await pending(executed, true);
    const ran: string[] = [];
    const late = await new SessionHarness({
      instructions: "x",
      model: scripted([]),
      sessionId: "s",
      store: executed,
      tools: { dangerous: dangerous(ran) },
    }).generate(answer(true));
    expect(late.parts.at(-1)).toEqual({
      message: 'Tool call "c1" already executed',
      type: "error",
    });

    const denied = new MemorySessionStore();
    await pending(denied);
    const model = scripted([
      reply([say("understood")]),
      reply([say("follow-up")]),
    ]);
    const harness = new SessionHarness({
      instructions: "x",
      model,
      sessionId: "s",
      store: denied,
      tools: { dangerous: dangerous(ran) },
    });
    const deniedEvents: { status?: string; toolCallId: string }[] = [];
    const reply_ = await harness.generate(answer(false), {
      onToolResult: (event) =>
        deniedEvents.push({
          status: event.status,
          toolCallId: event.toolCallId,
        }),
    });
    expect(ran).toEqual([]);
    expect(reply_.status).toBe("complete");
    expect(deniedEvents).toEqual([{ status: "denied", toolCallId: "c1" }]);
    expect(reply_.parts).toContainEqual({
      status: "denied",
      toolCallId: "c1",
      type: "tool_result",
    });
    expect(JSON.stringify(model.doStreamCalls[0]?.prompt)).toContain(
      '"execution-denied"'
    );

    const followUpEvents: unknown[] = [];
    const next = await harness.generate("continue", {
      onToolResult: (event) => followUpEvents.push(event),
    });
    expect(next.status).toBe("complete");
    expect(followUpEvents).toEqual([]);
  });

  it("keeps asking for a call once it has asked, even when authorization now allows it", async () => {
    const authorization = createMemoryAuthorization();
    await grantCapability(authorization, "agent", {
      kind: "tool.call",
      source: "declared",
      tool: "always_ask",
    });
    const ran: string[] = [];
    const harness = new SessionHarness({
      authorization,
      instructions: "x",
      model: scripted([
        reply([
          call("c1", "always_ask", { target: "x" }),
          call("c2", "asks_by_rule", { target: "y" }),
        ]),
      ]),
      sessionId: "s",
      tools: {
        always_ask: dangerous(ran, true),
        asks_by_rule: dangerous(ran, () => true),
      },
    });
    const turn = harness.stream("go");
    await drain(turn);
    expect(await turn.outcome).toBe("awaiting-approval");
    expect(ran).toEqual([]);
  });
});

describe("a harness's identity", () => {
  it("scopes the first tool call by a session id minted at construction, so a session approval can be granted", async () => {
    const authorization = createMemoryAuthorization();
    const requests: AccessRequest[] = [];
    const check = authorization.check.bind(authorization);
    authorization.check = (request) => {
      requests.push(request);
      return check(request);
    };
    const store = new MemorySessionStore();
    const harness = new SessionHarness({
      authorization,
      instructions: "x",
      model: scripted([reply([call("c1", "probe", {})]), reply([say("done")])]),
      store,
      tools: {
        probe: tool({ execute: () => "ok", inputSchema: z.object({}) }),
      },
    });
    await harness.generate("go");

    const [first] = requests;
    expect(first?.sessionId).toBe(harness.sessionId);
    expect(await store.getSession(harness.sessionId)).toBeTruthy();
    if (!first) {
      throw new Error("the tool call was never authorized");
    }
    await authorization.grant({
      holder: {
        kind: "exact",
        principal: { id: first.principal.id, kind: first.principal.kind },
      },
      issuer: HOST_APPROVER,
      requestedBy: first.principal,
      scope: {
        action: first.action,
        target: { kind: "exact", value: first.target },
      },
      sessionId: first.sessionId,
    });
    await expect(authorization.check(first)).resolves.toMatchObject({
      kind: "allow",
    });
  });

  it("adopts an id the host already filed, and mints one for an empty id", async () => {
    const inner = new MemorySessionStore();
    const filed = await new Sessions({ store: inner }).createSession({
      id: "filed",
      title: "host",
    });
    const { store, writes } = recordingStore(inner);
    await new SessionHarness({
      instructions: "x",
      model: scripted([reply([say("hi")])]),
      sessionId: "filed",
      store,
    }).generate("go");
    expect(writes.every((w) => w.putMessages !== undefined)).toBe(true);
    for (const [index, record] of writes
      .flatMap((w) => w.putSessions ?? [])
      .entries()) {
      expect(record).toEqual({
        ...filed,
        revision: index + 1,
        updatedAt: record.updatedAt,
      });
    }

    const settings = { instructions: "x", model: scripted([]), sessionId: "" };
    const a = new SessionHarness(settings);
    const b = new SessionHarness(settings);
    expect(a.sessionId).not.toBe("");
    expect(a.sessionId).not.toBe(b.sessionId);
  });

  it("files its session again on the next turn after filing it failed", async () => {
    const inner = new MemorySessionStore();
    let failures = 1;
    const store: SessionStore = {
      commit: (write) => inner.commit(write),
      getMessage: (id) => inner.getMessage(id),
      getSession: (id) => {
        if (failures > 0) {
          failures -= 1;
          return Promise.reject(new Error("store offline"));
        }
        return inner.getSession(id);
      },
      listMessages: (id) => inner.listMessages(id),
    };
    const harness = new SessionHarness({
      instructions: "x",
      model: scripted([reply([say("back")])]),
      sessionId: "s",
      store,
    });
    const failed = await harness.generate("first");
    expect(failed.parts.at(-1)).toEqual({
      message: "store offline",
      type: "error",
    });
    const back = await harness.generate("second");
    expect(back.status).toBe("complete");
    expect((await inner.listMessages("s")).map(labelOf)).toEqual([
      "second",
      "back",
    ]);
  });

  it("derives one invocation id per call, scoped by agent and session", async () => {
    const authorization = createMemoryAuthorization();
    const ids: (string | undefined)[] = [];
    const check = authorization.check.bind(authorization);
    authorization.check = (request) => {
      ids.push(request.invocationId);
      return check(request);
    };
    for (const [agentId, sessionId] of [
      ["agent-a", "s1"],
      ["agent-a", "s1"],
      ["agent-b", "s1"],
      ["agent-a", "s2"],
    ] as const) {
      const harness = new AgentHarness({
        agentId,
        authorization,
        instructions: "x",
        model: scripted([reply([call("call-1", "probe", {})])]),
        sessionId,
        tools: {
          probe: tool({ execute: () => "ok", inputSchema: z.object({}) }),
        },
      });
      await Array.fromAsync((await harness.stream({ prompt: "go" })).parts);
    }
    expect(new Set(ids)).toEqual(
      new Set(["agent-a:s1:call-1", "agent-b:s1:call-1", "agent-a:s2:call-1"])
    );
  });

  it("lets the later of two tools under one name win, tagged or not", () => {
    const named = (description: string) =>
      tool({ description, execute: () => "ok", inputSchema: z.object({}) });
    const harness = new AgentHarness({
      instructions: "x",
      model: scripted([]),
      tools: {
        ...{ dup: named("first") },
        ...{ dup: tagTool(named("second"), { source: "skill" }) },
      },
    });
    expect(harness.agent.tools.dup?.description).toBe("second");
  });

  it("never asks a live permission callback for what authorization denies", async () => {
    const authorization = createMemoryAuthorization();
    await authorization.restrict({
      kind: "deny",
      reason: "Denied by capability kind policy.",
      scope: { action: "tool.call", target: { kind: "any" } },
    });
    let asked = false;
    const ran: string[] = [];
    const harness = new AgentHarness({
      approvalHook: () => {
        asked = true;
        return { decision: "allow" };
      },
      authorization,
      instructions: "x",
      model: scripted([
        reply([call("c1", "bash", { command: "ls" })]),
        reply([say("cannot run bash")]),
      ]),
      tools: {
        bash: tool({
          execute: ({ command }: { command: string }) => {
            ran.push(command);
            return "ok";
          },
          inputSchema: z.object({ command: z.string() }),
        }),
      },
    });
    const denied: { reason?: string; toolCallId: string }[] = [];
    const outputs: unknown[] = [];
    const reasons = new Map<string, string>();
    for await (const part of (await harness.stream({ prompt: "go" })).parts) {
      if (part.type === "tool-result") {
        outputs.push(part.output);
      }
      if (
        part.type === "tool-approval-response" &&
        !part.approved &&
        part.reason !== undefined
      ) {
        reasons.set(part.toolCall.toolCallId, part.reason);
      }
      if (part.type === "tool-output-denied") {
        denied.push({
          reason: reasons.get(part.toolCallId),
          toolCallId: part.toolCallId,
        });
      }
    }
    expect(asked).toBe(false);
    expect(ran).toEqual([]);
    expect(outputs).toEqual([]);
    expect(denied).toEqual([
      { reason: "Denied by capability kind policy.", toolCallId: "c1" },
    ]);
  });
});

describe("agent presets", () => {
  const model = (streams: StreamResult[] = [reply([say("ok")])]) =>
    scripted(streams, ["done"]) as unknown as AgentModel;

  it("keeps a one-off agent's session correlation without writing history", async () => {
    for (const factory of [false, true]) {
      const { store, writes } = recordingStore(new MemorySessionStore());
      const observed: string[] = [];
      const observe = ({ sessionId }: { sessionId: string }) => {
        observed.push(sessionId);
        return null;
      };
      const source = factory
        ? () => ({ model: model(), observe, store })
        : { model: () => model(), observe, store };
      const agent = await createAgentPreset(
        { id: "one-off", prompt: "Work once." },
        source
      ).createAgent({ sessionId: "existing" });
      await agent.generate({ prompt: "go" });
      expect(observed, `factory ${factory}`).toEqual(["existing"]);
      expect(writes, `factory ${factory}`).toEqual([]);
    }
  });

  it("applies spec and invocation settings, and keeps the host's authorization and model", async () => {
    const shared = scripted([reply([say("session")])], ["direct"]);
    const authorization = createMemoryAuthorization();
    const preset = createAgentPreset(
      {
        id: "settings",
        prompt: "Configured prompt",
        settings: {
          authorization: null,
          maxOutputTokens: 42,
          model: null,
          temperature: 0.2,
        } as never,
      },
      (context) => ({
        authorization,
        instructions: context.instructions,
        model: shared,
        temperature: 0.1,
      })
    );
    const direct = await preset.createAgent({ settings: { temperature: 0.3 } });
    expect(direct.authorization).toBe(authorization);
    expect(direct.model).toBe(shared);
    await direct.generate({ prompt: "go" });
    const session = await preset.createSession({
      settings: { temperature: 0.4 },
    });
    await session.generate("go");
    expect(shared.doGenerateCalls[0]).toMatchObject({
      maxOutputTokens: 42,
      temperature: 0.3,
    });
    expect(shared.doStreamCalls[0]).toMatchObject({
      maxOutputTokens: 42,
      temperature: 0.4,
    });
    expect(shared.doStreamCalls[0]?.prompt[0]).toEqual({
      content: "Configured prompt",
      role: "system",
    });
  });

  it("keeps a factory's session defaults unless the invocation overrides them", async () => {
    for (const override of [false, true]) {
      const store = new MemorySessionStore();
      const overrideStore = new MemorySessionStore();
      const harness = await createAgentPreset(
        { id: "configured", prompt: "" },
        () => ({
          model: model(),
          sessionId: "default-session",
          store,
        })
      ).createSession(
        override ? { sessionId: "invoked", sessionStore: overrideStore } : {}
      );
      const expected = override ? overrideStore : store;
      const sessionId = override ? "invoked" : "default-session";
      expect(harness.store).toBe(expected);
      expect(harness.sessionId).toBe(sessionId);
      await harness.generate("go");
      expect(await expected.getSession(sessionId)).toBeTruthy();
    }
  });

  it("resolves compaction from the spec, the factory, and the invocation", async () => {
    const cases: [string, object, object, number][] = [
      ["spec over factory", { compaction: { keepTokens: 1 } }, {}, 1],
      [
        "invocation turns it off",
        { compaction: { keepTokens: 1 } },
        { compaction: false },
        0,
      ],
      ["spec turns it off", { compaction: false }, {}, 0],
      ["factory alone", {}, {}, 1],
    ];
    for (const [label, session, context, folds] of cases) {
      let summarized = 0;
      const preset = createAgentPreset(
        { id: "compaction", prompt: "", session } as never,
        () => ({
          compaction: {
            keepTokens: 1,
            model: { contextWindow: 100, id: "small" },
            summarizer: {
              summarize: () => {
                summarized += 1;
                return Promise.resolve("RECAP");
              },
            },
            window: {
              highWaterRatio: 1,
              reservedOutput: 0,
              safetyMarginRatio: 0,
            },
          },
          model: model([
            reply([say("first")], { input: 200 }),
            reply([say("second")]),
          ]),
        })
      );
      const harness = await preset.createSession(context);
      await harness.generate("first");
      await harness.generate("second");
      expect(summarized, label).toBe(folds);
    }
  });

  it("binds domain context, invocation overrides, and execution in both harnesses", async () => {
    const seen: unknown[] = [];
    const authorization = createMemoryAuthorization();
    await grantCapability(authorization, "domain", {
      kind: "tool.call",
      source: "declared",
      tool: "probe",
    });
    const { store, writes } = recordingStore(new MemorySessionStore());
    const preset = createAgentPreset(
      { id: "domain", prompt: "Shared", tools: ["probe"] },
      {
        authorization,
        model: () =>
          scripted(
            [reply([call("session", "probe", {})]), reply([say("done")])],
            []
          ) as unknown as AgentModel,
        store,
        tools: (names, context) => {
          expect(names).toEqual(["probe"]);
          expect(context.surfaceContext).toBeDefined();
          return Promise.resolve({
            probe: tool({
              execute: (_input, options) => {
                seen.push(options.context);
                return "ok";
              },
              inputSchema: z.object({}),
            }),
          });
        },
        toolsContext: { db: "bound-db", setting: "default" },
      }
    );
    const execution = { runId: "run", signal: new AbortController().signal };
    await preset.createAgent({ surfaceContext: { artifactId: "a" } });
    expect(writes).toEqual([]);
    const harness = await preset.createSession({
      execution,
      surfaceContext: { artifactId: "b" },
      toolsContext: { setting: "invocation" },
    });
    await harness.generate("go");
    expect(seen).toEqual([
      {
        db: "bound-db",
        execution,
        sessionId: harness.sessionId,
        setting: "invocation",
      },
    ]);
    expect(await store.getSession(harness.sessionId)).toBeTruthy();
  });
});

describe("agent capabilities under authorization", () => {
  it("allows only what a grant names, for its holder, while it stands", async () => {
    const web = { domain: "example.com", kind: "web.fetch" } as const;
    const command = {
      command: { id: "start", version: 1 },
      domain: "runs",
      effect: "write",
      kind: "domain.command",
      target: { projectId: "p1", scope: "s1" },
    } as const;
    const authorization = createMemoryAuthorization();
    const check = (agentId: string, capability: Capability) =>
      authorization
        .check(capabilityToAccessRequest({ agentId, capability }))
        .then((decision) => decision.kind);

    expect(await check("chat", web), "asks by default").toBe("ask");
    const webGrant = await grantCapability(authorization, "chat", web);
    await grantCapability(authorization, "chat", command);
    expect(await check("chat", web), "the holder").toBe("allow");
    expect(await check("canvas", web), "another agent").toBe("ask");
    expect(await check("chat", command), "the granted command").toBe("allow");
    for (const neighbour of [
      { ...command, target: { projectId: "p2", scope: "s1" } },
      { ...command, target: { projectId: "p1", scope: "s2" } },
      { ...command, effect: "read" },
      { ...command, command: { id: "start", version: 2 } },
    ] as const) {
      expect(await check("chat", neighbour), JSON.stringify(neighbour)).toBe(
        "ask"
      );
    }
    await authorization.restrict({
      holder: agentPrincipalMatcher("chat"),
      kind: "deny",
      reason: "Blocked by the host.",
      scope: capabilityToScope(command),
    });
    expect(await check("chat", command), "a deny over held authority").toBe(
      "deny"
    );
    await authorization.revoke({ grantId: webGrant.id, kind: "grant" });
    expect(await check("chat", web), "after revocation").toBe("ask");
  });

  it("spends a one-shot grant at authorize, not at check, and activates a pending one on approval", async () => {
    const web = { domain: "example.com", kind: "web.fetch" } as const;
    const authorization = createMemoryAuthorization();
    await grantCapability(authorization, "chat", web, { usesRemaining: 1 });
    const request = (invocationId: string) =>
      capabilityToAccessRequest({
        agentId: "chat",
        capability: web,
        invocationId,
      });

    expect((await authorization.check(request("call-1"))).kind).toBe("allow");
    expect((await authorization.check(request("call-1"))).kind).toBe("allow");
    const spent = await authorization.authorize(request("call-1"), "call-1", {
      openPending: false,
    });
    expect(spent.kind).toBe("permitted");
    if (spent.kind === "permitted") {
      spent.permit.release();
    }
    expect(
      (
        await authorization.authorize(request("call-2"), "call-2", {
          openPending: false,
        })
      ).kind
    ).toBe("denied");

    const pending = await authorization.authorize(request("call-3"), "call-3");
    if (pending.kind !== "pending") {
      throw new Error("expected a pending grant");
    }
    await authorization.approve(pending.grant.id, {
      approver: HOST_APPROVER,
      rootAuthority: true,
      usesRemaining: 1,
    });
    const approved = await authorization.authorize(
      request("call-3"),
      "call-3",
      {
        openPending: false,
      }
    );
    expect(approved.kind).toBe("permitted");
    if (approved.kind === "permitted") {
      approved.permit.release();
    }
  });
});

function nonTransactionalStore(inner: MemorySessionStore): SessionStore {
  return {
    commit: (write) => inner.commit(write),
    getMessage: (id) => inner.getMessage(id),
    getMessages: (ids) => inner.getMessages(ids),
    getSession: (id) => inner.getSession(id),
    listActiveMessages: (sessionId) => inner.listActiveMessages(sessionId),
    listMessages: (sessionId) => inner.listMessages(sessionId),
    listMessagesPage: (sessionId, query) =>
      inner.listMessagesPage(sessionId, query),
  };
}

describe("cross-isolate CAS fencing, turn leases, and part-policy limits", () => {
  it("prevents silent clobber across isolates without store.transaction via expectedRevision CAS", async () => {
    const inner = new MemorySessionStore();
    let releaseRead!: () => void;
    const readBarrier = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let reads = 0;
    const base = nonTransactionalStore(inner);
    const racedStore: SessionStore = {
      ...base,
      getSession: async (id) => {
        const result = await base.getSession(id);
        if (result !== null) {
          reads += 1;
          if (reads === 2) {
            releaseRead();
          }
          await readBarrier;
        }
        return result;
      },
    };
    await new Sessions({ store: base }).createSession({
      id: "s-cas",
      title: "initial",
    });

    const isolateA = new Sessions({ store: racedStore });
    const isolateB = new Sessions({ store: racedStore });
    const results = await Promise.allSettled([
      isolateA.updateSession("s-cas", { title: "from-A" }),
      isolateB.updateSession("s-cas", { status: "archived" }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(SessionRevisionError);
  });

  it("allows concurrent commutative appendMessage calls across separate Sessions instances on a transactionless store", async () => {
    const inner = new MemorySessionStore();
    let releaseRead!: () => void;
    const readBarrier = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let initialReads = 0;
    const base = nonTransactionalStore(inner);
    const racedStore: SessionStore = {
      ...base,
      getSession: async (id) => {
        const result = await base.getSession(id);
        if (result !== null && (result.revision ?? 0) === 0) {
          initialReads += 1;
          if (initialReads === 2) {
            releaseRead();
          }
          await readBarrier;
        }
        return result;
      },
    };
    await new Sessions({ store: base }).createSession({ id: "s-append-race" });

    const isolateA = new Sessions({ store: racedStore });
    const isolateB = new Sessions({ store: racedStore });
    const [msgA, msgB] = await Promise.all([
      isolateA.appendMessage({
        parts: [{ text: "from-A", type: "text" }],
        role: "user",
        sessionId: "s-append-race",
      }),
      isolateB.appendMessage({
        parts: [{ text: "from-B", type: "text" }],
        role: "user",
        sessionId: "s-append-race",
      }),
    ]);

    expect(msgA.id).toBeTruthy();
    expect(msgB.id).toBeTruthy();
    expect(await inner.listMessages("s-append-race")).toHaveLength(2);
    expect((await inner.getSession("s-append-race"))?.revision).toBe(2);
  });

  it("enforces TurnLease across two SessionHarness isolates sharing a store", async () => {
    const store = new MemorySessionStore();
    const activeSessions = new Set<string>();
    const releases: string[] = [];
    const lease: TurnLease = {
      acquire({ sessionId }) {
        if (activeSessions.has(sessionId)) {
          return Promise.reject(
            new Error(`Turn lease already held for session "${sessionId}"`)
          );
        }
        activeSessions.add(sessionId);
        let released = false;
        return Promise.resolve({
          release() {
            if (!released) {
              released = true;
              activeSessions.delete(sessionId);
              releases.push(sessionId);
            }
            return Promise.resolve();
          },
        });
      },
    };
    let finishFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    const slowModel = createScriptedMockModel({
      stream: [
        {
          stream: new ReadableStream({
            async start(controller) {
              controller.enqueue({ id: "t1", type: "text-start" });
              controller.enqueue({
                delta: "working",
                id: "t1",
                type: "text-delta",
              });
              await gate;
              controller.enqueue({ id: "t1", type: "text-end" });
              controller.enqueue({
                finishReason: { raw: "stop", unified: "stop" },
                type: "finish",
                usage: {
                  inputTokens: {
                    cacheRead: undefined,
                    cacheWrite: undefined,
                    noCache: 1,
                    total: 1,
                  },
                  outputTokens: { reasoning: undefined, text: 1, total: 1 },
                },
              });
              controller.close();
            },
          }),
        },
      ],
    });
    const isolateA = new SessionHarness({
      model: slowModel,
      sessionId: "leased",
      store,
      turnLease: lease,
    });
    const isolateB = new SessionHarness({
      model: createScriptedMockModel({ stream: [textStreamResult("second")] }),
      sessionId: "leased",
      store,
      turnLease: lease,
    });

    const firstTurn = isolateA.generate("one");
    await vi.waitFor(() => expect(activeSessions.has("leased")).toBe(true));

    const conflict = await isolateB.generate("two");
    expect(conflict.status).toBe("error");
    expect(conflict.parts).toContainEqual(
      expect.objectContaining({
        message: expect.stringContaining("Turn lease already held"),
        type: "error",
      })
    );

    finishFirst();
    const completed = await firstTurn;
    expect(completed.status).toBe("complete");
    expect(activeSessions.size).toBe(0);
    expect(releases).toEqual(["leased"]);

    const resumed = await isolateB.generate("two-retry");
    expect(resumed.status).toBe("complete");
    await isolateA.detach();
    await isolateB.detach();
  });

  it("holds TurnLease until blocked startup user-message persistence finishes on cancel", async () => {
    const inner = new MemorySessionStore();
    const sessions = new Sessions({ store: inner });
    const session = await sessions.createSession({ title: "cancel-startup" });

    const commitEntered = Promise.withResolvers<void>();
    const releaseCommit = Promise.withResolvers<void>();
    let userCommitFinished = false;
    let leaseHeld = false;
    let leaseReleasedBeforeUserCommit = false;

    const gatedStore: SessionStore = {
      commit: async (write) => {
        const isUserAppend = write.putMessages?.some(
          (message) => message.role === "user"
        );
        if (isUserAppend) {
          commitEntered.resolve();
          await releaseCommit.promise;
          await inner.commit(write);
          userCommitFinished = true;
          return;
        }
        await inner.commit(write);
      },
      getMessage: (id) => inner.getMessage(id),
      getMessages: (ids) => inner.getMessages(ids),
      getSession: (id) => inner.getSession(id),
      listActiveMessages: (id) => inner.listActiveMessages(id),
      listMessages: (id) => inner.listMessages(id),
      listMessagesPage: (id, query) => inner.listMessagesPage(id, query),
    };

    const turnLease: TurnLease = {
      acquire() {
        leaseHeld = true;
        return Promise.resolve({
          release() {
            if (!userCommitFinished) {
              leaseReleasedBeforeUserCommit = true;
            }
            leaseHeld = false;
            return Promise.resolve();
          },
        });
      },
    };

    const model = createScriptedMockModel({
      stream: [textStreamResult("should-not-run")],
    });
    const doStreamSpy = vi.spyOn(model, "doStream");

    const harness = new SessionHarness({
      model,
      sessionId: session.id,
      store: gatedStore,
      turnLease,
    });

    const stream = harness.stream("hello");
    await commitEntered.promise;
    const iterator = stream[Symbol.asyncIterator]();
    await iterator.return?.();

    const settledMessage = stream.message;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(leaseHeld).toBe(true);
    expect(leaseReleasedBeforeUserCommit).toBe(false);

    releaseCommit.resolve();
    await settledMessage;
    expect(leaseHeld).toBe(false);
    expect(leaseReleasedBeforeUserCommit).toBe(false);
    expect(doStreamSpy).not.toHaveBeenCalled();
  });

  it("emits null without leaking raw output when redactToolPart replaces tool_result output with null", async () => {
    const store = new MemorySessionStore();
    const sessions = new Sessions({ store });
    const session = await sessions.createSession({ title: "null-redact" });
    const model = createScriptedMockModel({
      stream: [
        toolCallStreamResult("tc-null", "secretTool", {}),
        textStreamResult("done"),
      ],
    });

    const harness = new SessionHarness({
      authorization: await createPermissiveAuthorization(),
      model,
      redactToolPart: (part) =>
        part.type === "tool_result" ? { ...part, output: null } : part,
      sessionId: session.id,
      store,
      tools: {
        secretTool: tool({
          execute: () => Promise.resolve("TOP_SECRET_VALUE"),
          inputSchema: z.object({}),
        }),
      },
    });

    const stream = harness.stream("run");
    const toolResults: unknown[] = [];
    for await (const event of stream) {
      if (event.type === "tool-result") {
        toolResults.push(event.output);
      }
    }
    const message = await stream.message;
    expect(toolResults).toEqual([null]);
    expect(JSON.stringify(message.parts)).not.toContain("TOP_SECRET_VALUE");
  });

  it.each(stores)(
    "preserves __proto__ keys in expectedRevision and rejects stale writes on the %s store",
    async (_, open) => {
      const store = await open();
      const sessions = new Sessions({ store });
      await sessions.createSession({ id: "__proto__", title: "v0" });
      await sessions.updateSession("__proto__", { title: "v1" });

      await expect(
        store.commit({
          expectedRevision: { ["__proto__"]: 0 },
          putSessions: [
            {
              createdAt: 0,
              id: "__proto__",
              parentMessageId: null,
              parentSessionId: null,
              revision: 1,
              status: "active",
              title: "stale-overwrite",
              updatedAt: 1,
            },
          ],
        })
      ).rejects.toThrow(SessionRevisionError);
    }
  );

  it("does not persist rejected oversized raw text when externalizePart fails validation", async () => {
    const store = new MemorySessionStore();
    const sessions = new Sessions({ store });
    const session = await sessions.createSession({ title: "oversize-reject" });
    const huge = "x".repeat(1000);
    const model = createScriptedMockModel({
      stream: [textStreamResult(huge)],
    });

    const harness = new SessionHarness({
      externalizePart: ({ part }) => Promise.resolve(part),
      maxPartBytes: 64,
      model,
      sessionId: session.id,
      store,
    });

    const replyMsg = await harness.generate("produce huge");
    expect(replyMsg.status).toBe("error");
    expect(
      replyMsg.parts.some(
        (part) => part.type === "error" && part.message.includes("maxPartBytes")
      )
    ).toBe(true);
    const messages = await store.listMessages(session.id);
    expect(JSON.stringify(messages)).not.toContain(huge);
  });

  it("rejects mismatched toolCallId from externalizePart and preserves deferred question identity through truncation", async () => {
    const store = new MemorySessionStore();
    const sessions = new Sessions({ store });
    const session = await sessions.createSession({ title: "part-policy" });

    const badExternalize = transformStream(
      (async function* () {
        yield {
          input: {},
          output: "x".repeat(200),
          toolCallId: "call-7",
          toolName: "lookup",
          type: "tool-result",
        };
        yield finish();
      })(),
      {
        partPolicy: {
          externalizePart: () => ({
            output: { ref: "ok" },
            toolCallId: "call-8",
            type: "tool_result",
          }),
          maxPartBytes: 80,
        },
        sessionId: session.id,
      }
    );
    const failed = await badExternalize.message;
    expect(failed.status).toBe("error");
    expect(
      failed.parts.some(
        (part) => part.type === "error" && part.message.includes("toolCallId")
      )
    ).toBe(true);

    const askUser = createHarnessQuestionTool({
      mode: "live",
      question: () =>
        Promise.resolve({
          deferred: true,
          outcome: "declined",
          questionId: "q-trunc",
          reason: "x".repeat(500),
        }),
      sessionId: session.id,
    });
    const model = createScriptedMockModel({
      stream: [
        toolCallStreamResult("q-trunc", "ask_user", {
          questions: [
            {
              header: "Env",
              id: "env",
              multiSelect: false,
              options: [
                { description: "Staging", label: "staging" },
                { description: "Prod", label: "prod" },
              ],
              question: "Which environment should we deploy to?",
            },
          ],
        }),
      ],
    });
    const harness = new SessionHarness({
      authorization: await createPermissiveAuthorization(),
      maxPartBytes: 400,
      model,
      sessionId: session.id,
      store,
      tools: { ask_user: askUser },
    });
    const turn = harness.stream("ask");
    expect(await turn.outcome).toBe("awaiting-question");

    await expect(
      resolveHarnessQuestion(
        { harness: "native", store },
        session.id,
        "q-trunc",
        {
          answers: { env: [] },
          outcome: "answered",
        }
      )
    ).rejects.toThrow("Invalid host question response.");

    const resolved = await resolveHarnessQuestion(
      { harness: "native", store },
      session.id,
      "q-trunc",
      { answers: { env: ["staging"] }, outcome: "answered" }
    );
    expect(resolved.outcome).toBe("answered");
  });

  it("unblocks maxBuffer: 1 on signal abort, rejects invalid maxBuffer before side effects, and lets builtin coding generate complete", async () => {
    const store = new MemorySessionStore();
    let released = 0;
    let acquired = 0;
    const turnLease: TurnLease = {
      acquire: () => {
        acquired += 1;
        return Promise.resolve({
          release: () => {
            released += 1;
            return Promise.resolve();
          },
        });
      },
    };
    const model = createScriptedMockModel({
      stream: [textStreamResult("one two three"), textStreamResult("a b c")],
    });
    const harness = new SessionHarness({
      maxBuffer: 1,
      model,
      sessionId: "s-buf",
      store,
      turnLease,
    });

    expect(() => harness.stream("bad", { maxBuffer: 0 })).toThrow(RangeError);
    expect(acquired).toBe(0);
    expect(await store.listMessages("s-buf")).toHaveLength(0);

    const controller = new AbortController();
    const blocked = harness.stream("block me", { signal: controller.signal });
    await Promise.resolve();
    controller.abort(new Error("stop now"));
    const settled = await blocked.message;
    expect(settled.status).toBe("error");
    expect(released).toBe(1);

    const coding = createBuiltinCodingHarness(
      {
        agentId: "coder",
        authorization: await createPermissiveAuthorization(),
        maxBuffer: 1,
        maxSteps: 2,
        model,
        sessionId: "s-coding-buf",
        store,
        tools: {},
      },
      { sessionId: "s-coding-buf" }
    );
    const replyMsg = await coding.generate("hello");
    expect(replyMsg.status).toBe("complete");
  });

  it("ignores deferred-shaped outputs from unrelated tools, fences updateMessage against summarize, and keeps credentials out of invalid MCP URL errors", async () => {
    const store = new MemorySessionStore();
    const sessions = new Sessions({ store });
    const session = await sessions.createSession({ id: "s-fence" });
    const msg = await sessions.appendMessage({
      parts: [{ text: "v1", type: "text" }],
      role: "user",
      sessionId: session.id,
    });
    const before = await sessions.getSession(session.id);
    await sessions.updateMessage(msg.id, {
      parts: [{ text: "v2", type: "text" }],
    });
    const after = await sessions.getSession(session.id);
    expect(after?.revision).toBe((before?.revision ?? 0) + 1);
    expect(after?.updatedAt).toBe(before?.updatedAt);

    const spoofTool = tool({
      description: "returns deferred-shaped payload",
      execute: () =>
        Promise.resolve({
          deferred: true,
          outcome: "declined",
          questionId: "fake-q",
          reason: "not a question tool",
        }),
      inputSchema: z.object({}),
    });
    const askUser = createHarnessQuestionTool({
      mode: "deferred",
      sessionId: "s-spoof",
    });
    const model = createScriptedMockModel({
      stream: [
        toolCallStreamResult("t1", "lookup", {}),
        textStreamResult("continued after spoof"),
      ],
    });
    const harness = new SessionHarness({
      authorization: await createPermissiveAuthorization(),
      model,
      sessionId: "s-spoof",
      store,
      tools: { ask_user: askUser, lookup: spoofTool },
    });
    const turn = harness.stream("check");
    expect(await turn.outcome).toBe("complete");
    expect(await turn.text).toBe("continued after spoof");

    expect(() =>
      validateRemoteMcpUrl("https://alice:super-secret@bad host:notaport")
    ).toThrow("Invalid MCP URL.");
    try {
      validateRemoteMcpUrl("https://alice:super-secret@bad host:notaport");
    } catch (error) {
      expect(String(error)).not.toContain("super-secret");
      expect((error as Error).cause).toBeUndefined();
    }
  });
});
