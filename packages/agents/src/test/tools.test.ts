import { AgentHarness } from "@foundry/agents";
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
  deriveInvocationId,
  isPolicyDeniedOutput,
  metaOf,
  registerToolCall,
  TOOL_META,
  tagTool,
  tagTools,
  toolAccessRequest,
} from "@foundry/agents/harness";
import {
  createSkillRegistry,
  defineSkill,
  parseFrontmatter,
  parseYamlBlock,
} from "@foundry/agents/skills";
import { tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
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
    const needs = (
      name: string,
      input: unknown,
      toolCallId: string,
      messages: unknown[] = []
    ) =>
      (
        (compiled.tools[name]?.needsApproval ?? false) as (
          i: unknown,
          o: unknown
        ) => Promise<boolean>
      )(input, callOptions(toolCallId, messages));

    expect(
      compiled.tools.client,
      "a host-run tool passes through"
    ).toBeDefined();
    expect(compiled.tools.client?.execute, "nothing to gate").toBeUndefined();
    expect(await needs("double", { x: 1 }, "c1"), "asks without a grant").toBe(
      true
    );
    const unanswered = await run("double", { x: 1 }, "c1");
    expect(unanswered, "denied until answered").toEqual({
      approved: false,
      reason: "Approval required but not yet resolved.",
    });
    expect(isPolicyDeniedOutput(unanswered), "a policy denial").toBe(true);
    expect(
      await needs("skillful", { x: 1 }, "s1"),
      "a skill needs no grant"
    ).toBe(false);
    expect(
      await run("skillful", { x: 3 }, "s1"),
      "a skill runs without a grant"
    ).toBe(6);
    expect(
      isPolicyDeniedOutput(structuredClone(unanswered)),
      "a copy is not"
    ).toBe(false);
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
      await needs("double", { x: 1 }, "c2", replay),
      "a requested approval stays asked"
    ).toBe(true);
    expect(
      await run("double", { x: 2 }, "c2", replay),
      "approved replay runs"
    ).toBe(4);
    expect(
      await run("double", { x: 2 }, "c2", replay),
      "the same invocation runs once"
    ).toMatchObject({
      approved: false,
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
      await needs("double", { x: 1 }, "c3"),
      "granted needs no approval"
    ).toBe(false);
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
    expect(await run("hold", {}, "c6"), "revoked tool denied").toMatchObject({
      approved: false,
    });

    await authorization.restrict({
      kind: "deny",
      reason: "nope",
      scope: { action: "tool.call", target: { kind: "any" } },
    });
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
    expect(
      await run("skillful", { x: 3 }, "s2"),
      "a deny rule still blocks a skill"
    ).toEqual({ approved: false, reason: "nope" });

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
          reply([
            call("c3", "probe", {}),
            call("c4", "guarded", {}),
            call("c5", "recall", {}),
          ]),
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
      tools: { guarded: probe, probe, ...tagTools({ recall: probe }, "skill") },
    });
    const outputs: Record<string, unknown> = {};
    for await (const part of (await live.stream({ prompt: "go" })).parts) {
      if (part.type === "tool-result") {
        outputs[part.toolCallId] = part.output;
      }
    }
    expect(asked.sort(), "live permission asked").toEqual(["guarded", "probe"]);
    expect(outputs, "live permission decides").toEqual({
      c3: "ok",
      c4: { approved: false, reason: "not this one" },
      c5: "ok",
    });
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
