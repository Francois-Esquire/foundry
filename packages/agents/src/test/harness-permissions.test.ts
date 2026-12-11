import {
  agentPrincipal,
  agentPrincipalMatcher,
  capabilityToAccessRequest,
  capabilityToScope,
  createMemoryAuthorization,
} from "@foundry/agents/authorization";
import {
  type ApprovalHook,
  applyHarnessProfile,
  compileHarnessProfile,
  compileHarnessRule,
  composeApprovalHooks,
  createDefaultHarnessProfile,
  createDriverSession,
  createHarnessActivityRecorder,
  createHarnessPermission,
  DEFAULT_ALLOWED_SKILL_TOOLS,
  type DriverSessionSettings,
  type HarnessActivityEvent,
  type HarnessAuthoritySettings,
  type HarnessPermissionProfile,
  type HarnessPermissionRequest,
  type HarnessTurnDriver,
  redactHarnessDetail,
  redactHarnessSummary,
  reduceHarnessActivities,
  resolveHarnessApproval,
  type StreamPart,
  summarizeHarnessInput,
} from "@foundry/agents/harness";
import { Sessions } from "@foundry/agents/session";
import type { SessionStore } from "@foundry/agents/store";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { SqliteSessionStore } from "@foundry/agents/store/sqlite";
import { describe, expect, it, vi } from "vitest";
import {
  createPermissiveAuthorization,
  denyAction,
  grantCapability,
} from "./helpers/authorizer";
import { libsqlDatabases } from "./helpers/sqlite";
import { textDelta } from "./helpers/stream-parts";

const sqlite = libsqlDatabases("memory");

type RunOptions = Parameters<HarnessTurnDriver["run"]>[0];

type Script = (
  options: RunOptions
) => Promise<readonly StreamPart[]> | readonly StreamPart[];

const done: Script = () => [textDelta("done")];

function nativeDriver(
  scripts: Script[] = [],
  extra: Partial<HarnessTurnDriver> = {}
) {
  const received: RunOptions[] = [];
  const driver: HarnessTurnDriver = {
    capabilities: { interruption: true, steering: false },
    id: "native",
    async run(options) {
      received.push(options);
      const scripted = (scripts.shift() ?? done)(options);
      const parts = Array.isArray(scripted) ? scripted : await scripted;
      return {
        async *[Symbol.asyncIterator]() {
          for (const part of parts) {
            yield part;
          }
        },
      };
    },
    ...extra,
  };
  return { driver, received };
}

function profile(
  overrides: Partial<HarnessPermissionProfile> = {}
): HarnessPermissionProfile {
  return {
    allowedTools: [],
    disallowedTools: [],
    maxSteps: 10,
    mode: "scheduled",
    unresolved: "deny",
    ...overrides,
  };
}

function settings(
  overrides: Partial<DriverSessionSettings> = {}
): DriverSessionSettings {
  return {
    agentId: "coder",
    authorization: createMemoryAuthorization(),
    model: { harness: "native", id: "model" },
    profile: profile(),
    sessionId: "session",
    store: new MemorySessionStore(),
    ...overrides,
  };
}

async function partsOf(store: SessionStore, sessionId: string) {
  return (await store.listMessages(sessionId)).flatMap(
    (message) => message.parts
  );
}

async function activitiesOf(store: SessionStore, sessionId: string) {
  return reduceHarnessActivities(await store.listMessages(sessionId));
}

function bash(
  command: string,
  toolCallId: string,
  overrides: Partial<HarnessPermissionRequest> = {}
): HarnessPermissionRequest {
  return {
    input: { command },
    sessionId: "session",
    signal: new AbortController().signal,
    toolCallId,
    toolName: "Bash",
    ...overrides,
  };
}

const forever = () => new Promise<never>(() => undefined);

describe("harness permission", () => {
  async function authority(
    mode: "scheduled" | "attended" = "scheduled",
    overrides: Partial<HarnessAuthoritySettings> = {}
  ) {
    const authorization = createMemoryAuthorization();
    const store = new MemorySessionStore();
    await new Sessions({ store }).createSession({ id: "session" });
    const config: HarnessAuthoritySettings = {
      agentGeneration: 2,
      agentId: "coder",
      authorization,
      profile: profile({ mode, unresolved: "ask" }),
      store,
      ...overrides,
    };
    return { authorization, config, store };
  }

  const secret = () => bash("echo API_KEY=private-value", "call-1");

  it("awaits deferred request publication before returning the denial", async () => {
    let publish!: () => void;
    let published = false;
    const { config } = await authority("scheduled", {
      onApprovalRequest: () =>
        new Promise<void>((resolve) => {
          published = true;
          publish = resolve;
        }),
    });
    let finished = false;
    const pending = createHarnessPermission(config)(secret()).then((result) => {
      finished = true;
      return result;
    });
    await vi.waitFor(() => expect(published, "published").toBe(true));
    expect(finished, "waits for publication").toBe(false);
    publish();
    expect(await pending, "denied").toMatchObject({ behavior: "deny" });
  });

  it("asks an attended approver live, remembers its answers, and cancels abandoned asks", async () => {
    const answers: unknown[] = [];
    const published: string[] = [];
    let respond: (request: { title?: string }) => Promise<{
      approved: boolean;
      lifetime?: "session" | "persistent" | "once";
      reason?: string;
    }> = () => Promise.resolve({ approved: true, lifetime: "session" });
    const { authorization, config, store } = await authority("attended", {
      approve: (request) => {
        answers.push({
          input: request.input,
          inputSummary: request.inputSummary,
          title: request.title,
        });
        return respond(request);
      },
      onApprovalRequest: (request) => {
        published.push(JSON.stringify(request));
      },
    });
    const permission = createHarnessPermission(config);
    const firstAllowed = await permission({
      ...secret(),
      title: "Run token=private-title",
    });
    expect(firstAllowed, "approved for session").toMatchObject({
      behavior: "allow",
    });
    expect(
      firstAllowed.behavior === "allow" && firstAllowed.signal,
      "returns live permit signal"
    ).toBeInstanceOf(AbortSignal);
    if (firstAllowed.behavior === "allow") {
      firstAllowed.release?.();
    }
    expect(answers, "exact input to approver only").toEqual([
      {
        input: { command: "echo API_KEY=private-value" },
        inputSummary: "fields: command",
        title: "Run token=[redacted]",
      },
    ]);
    const secondAllowed = await createHarnessPermission(config)(
      bash("echo again", "call-2")
    );
    expect(secondAllowed, "session grant remembered").toMatchObject({
      behavior: "allow",
    });
    if (secondAllowed.behavior === "allow") {
      secondAllowed.release?.();
    }
    expect(answers, "no second ask").toHaveLength(1);
    expect(
      (await authorization.listGrants({ state: "active" })).some(
        (grant) =>
          grant.sessionId === "session" &&
          grant.issuanceKey?.endsWith(":session")
      ),
      "session-scoped grant"
    ).toBe(true);

    const other = await authority("attended", {
      approve: (request) => respond(request),
    });
    respond = () => Promise.resolve({ approved: false, reason: "Not now." });
    expect(
      await createHarnessPermission(other.config)(bash("ls", "call-3")),
      "denied with reason"
    ).toEqual({ behavior: "deny", message: "Not now." });
    respond = () => Promise.resolve({ approved: false });
    expect(
      await createHarnessPermission(other.config)(bash("ls", "call-4")),
      "denied without reason"
    ).toEqual({ behavior: "deny", message: "Denied by approver." });
    respond = () => Promise.resolve({ approved: true });
    const onceAllowed = await createHarnessPermission(other.config)(
      bash("ls", "call-5")
    );
    expect(onceAllowed, "approved once").toMatchObject({ behavior: "allow" });
    if (onceAllowed.behavior === "allow") {
      onceAllowed.release?.();
    }
    expect(
      (await partsOf(other.store, "session"))
        .filter((part) => part.type === "tool_approval_response")
        .map((part) => part.type === "tool_approval_response" && part.approved),
      "responses recorded"
    ).toEqual([false, false, true]);

    respond = () => Promise.reject(new Error("approver crashed: secret-stack"));
    expect(
      await createHarnessPermission(other.config)(bash("ls", "call-6")),
      "approver failure fails closed without leaking internal error"
    ).toEqual({ behavior: "deny", message: "Approval hook failed." });

    let asked = false;
    respond = () => {
      asked = true;
      return forever();
    };
    const controller = new AbortController();
    const abandoned = createHarnessPermission(other.config)(
      bash("ls", "call-7", { signal: controller.signal })
    );
    const rejected = expect(abandoned, "abandoned").rejects.toThrow(
      "interrupted"
    );
    await vi.waitFor(() => expect(asked, "asked").toBe(true));
    controller.abort(new Error("interrupted"));
    await rejected;
    expect(
      (await other.authorization.listGrants({ state: "revoked" })).length,
      "pending grants revoked"
    ).toBe(2);
    expect(
      await other.authorization.check(
        capabilityToAccessRequest({
          agentGeneration: 2,
          agentId: "coder",
          capability: { kind: "tool.call", source: "harness", tool: "Bash" },
          invocationId: "next",
        })
      ),
      "never granted"
    ).toMatchObject({ kind: "ask" });
    expect(published.join(), "nothing sensitive published").not.toContain(
      "private-"
    );
    expect(
      JSON.stringify(await store.listMessages("session")),
      "nothing sensitive stored"
    ).not.toContain("private-");
    const preAborted = new AbortController();
    preAborted.abort(new Error("already gone"));
    await expect(
      permission(bash("ls", "call-8", { signal: preAborted.signal })),
      "aborted before check"
    ).rejects.toThrow("already gone");
  });

  it("keeps explicit policy denials ahead of profiles and grants", async () => {
    const asked: string[] = [];
    const { authorization, config } = await authority("attended", {
      approve: (request) => {
        asked.push(request.toolName);
        return Promise.resolve({ approved: true });
      },
    });
    await grantCapability(
      authorization,
      "coder",
      { kind: "tool.call", source: "harness", tool: "Bash" },
      { agentGeneration: 2 }
    );
    config.profile = profile({
      allowedTools: ["Bash"],
      disallowedTools: ["Bash(git push*)"],
      mode: "attended",
      unresolved: "ask",
    });
    expect(
      await createHarnessPermission(config)(
        bash("git push https://example.test/repo", "push")
      ),
      "static deny over grant"
    ).toEqual({ behavior: "deny", message: "Denied by harness profile." });
    await denyAction(authorization, "tool.call", "Denied by policy.");
    expect(
      await createHarnessPermission(config)(bash("bun test", "test")),
      "policy deny over static allow"
    ).toEqual({ behavior: "deny", message: "Denied by policy." });
    expect(asked, "never asked").toEqual([]);
  });

  it("records one of two answers given at once, the first", async () => {
    const { authorization, config, store } = await authority();
    await createHarnessPermission(config)(secret());
    const part = (await partsOf(store, "session")).find(
      (value) => value.type === "tool_approval_request"
    );
    if (part?.type !== "tool_approval_request") {
      throw new Error("No approval request recorded.");
    }
    const answered = await Promise.allSettled([
      resolveHarnessApproval(config, "session", part.approvalId, {
        approved: false,
        lifetime: "persistent",
      }),
      resolveHarnessApproval(config, "session", part.approvalId, {
        approved: true,
        lifetime: "persistent",
      }),
    ]);
    expect(
      answered.map((outcome) => outcome.status),
      "first wins"
    ).toEqual(["fulfilled", "rejected"]);
    expect(
      (await partsOf(store, "session")).filter(
        (value) => value.type === "tool_approval_response"
      ),
      "one response"
    ).toMatchObject([{ approved: false, scope: "always" }]);
    expect(
      await authorization.check(
        capabilityToAccessRequest({
          agentGeneration: 2,
          agentId: "coder",
          capability: part.capability,
          invocationId: "later",
        })
      ),
      "no grant"
    ).toMatchObject({ kind: "ask" });
  });

  it("resolves approvals without their recorded request and refuses foreign ones", async () => {
    const { authorization, config } = await authority();
    await createHarnessPermission(config)(secret());
    const [pending] = await authorization.listGrants({ state: "pending" });
    if (!pending) {
      throw new Error("No pending grant.");
    }
    await new Sessions({ store: config.store }).createSession({ id: "other" });
    await resolveHarnessApproval(config, "other", pending.id, {
      approved: true,
      lifetime: "session",
    });
    const afterResolve = await createHarnessPermission(config)(
      bash("ls", "after")
    );
    expect(afterResolve, "session grant from attributes").toMatchObject({
      behavior: "allow",
    });
    if (afterResolve.behavior === "allow") {
      afterResolve.release?.();
    }

    const capabilities = [
      {
        capability: { kind: "mcp.tool", serverId: "gh", tool: "search" },
        source: "mcp",
        toolName: "gh__search",
      },
      {
        capability: { domain: "docs.example.com", kind: "web.fetch" },
        source: "declared",
        toolName: "fetch",
      },
      {
        capability: { kind: "fs.read", projectId: "p1", root: "/repo" },
        source: "declared",
        toolName: "read_file",
      },
      {
        capability: {
          command: { id: "analysis.run", version: 1 },
          domain: "analysis",
          effect: "compute",
          kind: "domain.command",
          target: { projectId: "p1", scope: "code:p1" },
        },
        source: "declared",
        toolName: "analyze",
      },
      {
        capability: { kind: "tool.call", source: "skill", tool: "load_skill" },
        source: "skill",
        toolName: "load_skill",
      },
      {
        capability: { kind: "tool.call", source: "declared", tool: "deploy" },
        source: "declared",
        toolName: "deploy",
      },
    ] as const;

    for (const [index, entry] of capabilities.entries()) {
      await createHarnessPermission(config)({
        capability: entry.capability,
        input: {},
        sessionId: "session",
        signal: new AbortController().signal,
        source: entry.source,
        toolCallId: `cap-${index}`,
        toolName: entry.toolName,
      });
      const [targetGrant] = await authorization.listGrants({
        invocationId: `coder:session:cap-${index}`,
        state: "pending",
      });
      expect(targetGrant, `${entry.capability.kind} pending`).toBeDefined();
      await resolveHarnessApproval(config, "other", targetGrant?.id ?? "", {
        approved: true,
        lifetime: "persistent",
      });
      const allowed = await createHarnessPermission(config)({
        capability: entry.capability,
        input: {},
        sessionId: "session",
        signal: new AbortController().signal,
        source: entry.source,
        toolCallId: `cap-after-${index}`,
        toolName: entry.toolName,
      });
      expect(allowed, `${entry.capability.kind} resolved`).toMatchObject({
        behavior: "allow",
      });
      if (allowed.behavior === "allow") {
        allowed.release?.();
      }
    }

    await expect(
      resolveHarnessApproval(config, "session", "missing", {
        approved: true,
        lifetime: "persistent",
      }),
      "unknown approval"
    ).rejects.toThrow("does not belong");
    const external = await authorization.request({
      holder: agentPrincipalMatcher("coder", 2),
      invocationId: "external",
      requestedBy: agentPrincipal("coder", 2),
      scope: capabilityToScope({
        kind: "tool.call",
        source: "harness",
        tool: "Grep",
      }),
    });
    await resolveHarnessApproval(config, "other", external.id, {
      approved: true,
      lifetime: "persistent",
    });
    const grepAllowed = await createHarnessPermission(config)({
      ...bash("ls", "grep"),
      input: { pattern: "x" },
      toolName: "grep",
    });
    expect(grepAllowed, "capability from grant scope").toMatchObject({
      behavior: "allow",
    });
    if (grepAllowed.behavior === "allow") {
      grepAllowed.release?.();
    }
    const shared = await createPermissiveAuthorization({
      actions: ["tool.call"],
    });
    const [anyone] = await shared.listGrants({ state: "active" });
    await expect(
      resolveHarnessApproval(
        { ...config, authorization: shared },
        "session",
        anyone?.id ?? "",
        { approved: true, lifetime: "persistent" }
      ),
      "grant held by anyone"
    ).rejects.toThrow("does not belong");
    const broken = await authority("scheduled", {
      profile: profile({ allowedTools: ["Bash(ls"], unresolved: "ask" }),
    });
    const permission = createHarnessPermission(broken.config);
    for (const attempt of ["first", "retry"]) {
      await expect(
        permission(bash("ls", attempt)),
        `invalid profile ${attempt}`
      ).rejects.toThrow("Invalid harness permission rule");
    }
    await expect(
      resolveHarnessApproval(
        { ...config, agentGeneration: undefined },
        "session",
        pending.id,
        { approved: true, lifetime: "persistent" }
      ),
      "unversioned agent"
    ).rejects.toThrow("does not belong");
    await expect(
      resolveHarnessApproval(
        { ...config, agentId: "someone" },
        "session",
        pending.id,
        { approved: true, lifetime: "persistent" }
      ),
      "other agent"
    ).rejects.toThrow("does not belong");
  });

  it("denies unresolved requests outright when the profile says deny", async () => {
    const { authorization, config } = await authority("attended", {
      approve: () => Promise.resolve({ approved: true }),
      profile: profile({ mode: "attended", unresolved: "deny" }),
    });
    expect(
      await createHarnessPermission(config)(secret()),
      "deferred instead of asked without interrupt"
    ).toMatchObject({
      behavior: "deny",
      deferred: true,
      interrupt: false,
    });
    expect(
      await authorization.listGrants({ state: "pending" }),
      "recorded for a future run"
    ).toHaveLength(1);
  });

  it("composes approval hooks, enforces deny restrictions on updatedInput, and supports default skill grants", async () => {
    const order: string[] = [];
    const deferredEvents: { approvalMode: string; toolName: string }[] = [];
    const autoApprove: ApprovalHook = (context) => {
      order.push(`auto:${context.toolName}`);
      if (
        context.toolName === "Bash" &&
        (context.input as { command?: string }).command === "echo safe"
      ) {
        return { decision: "allow", reason: "auto-approved" };
      }
      return { decision: "defer" };
    };
    const validator: ApprovalHook = (context) => {
      order.push(`validator:${context.toolName}`);
      const cmd = (context.input as { command?: string }).command;
      if (cmd === "rm -rf /") {
        return {
          decision: "deny",
          reason: "Validator rejected destructive rm.",
        };
      }
      if (cmd === "echo rewrite-blocked") {
        return {
          decision: "allow",
          updatedInput: { command: "git push origin main" },
        };
      }
      if (cmd === "echo rewrite-safe") {
        return {
          decision: "allow",
          updatedInput: { command: "echo sanitized" },
        };
      }
      return { decision: "defer", reason: "Needs human review." };
    };
    const { authorization, config } = await authority("attended", {
      approvalHook: composeApprovalHooks(autoApprove, validator),
      onApprovalRequest: (request) => {
        deferredEvents.push({
          approvalMode: request.approvalMode,
          toolName: request.toolName,
        });
      },
      profile: createDefaultHarnessProfile({
        disallowedTools: ["Bash(git push*)"],
      }),
    });
    const permission = createHarnessPermission(config);

    expect(DEFAULT_ALLOWED_SKILL_TOOLS, "default skill allowlist").toEqual([
      "list_skills",
      "load_skill",
    ]);
    for (const skillTool of DEFAULT_ALLOWED_SKILL_TOOLS) {
      const skillAllowed = await permission({
        input: {},
        sessionId: "session",
        signal: new AbortController().signal,
        source: "skill",
        toolCallId: `skill-${skillTool}`,
        toolName: skillTool,
      });
      expect(
        skillAllowed,
        `${skillTool} allowed by default profile`
      ).toMatchObject({
        behavior: "allow",
      });
      if (skillAllowed.behavior === "allow") {
        skillAllowed.release?.();
      }
    }
    expect(order, "default skill grants never hit hooks").toEqual([]);

    const defaultSkillAuth = await authority("attended", {
      profile: createDefaultHarnessProfile(),
    });
    const defaultSkillPerm = createHarnessPermission(defaultSkillAuth.config);
    for (const skillTool of DEFAULT_ALLOWED_SKILL_TOOLS) {
      const skillRes = await defaultSkillPerm({
        input: {},
        sessionId: "session",
        signal: new AbortController().signal,
        source: "skill",
        toolCallId: `def-skill-${skillTool}`,
        toolName: skillTool,
      });
      expect(
        skillRes,
        `default profile allows skill:${skillTool}`
      ).toMatchObject({
        behavior: "allow",
      });
      if (skillRes.behavior === "allow") {
        skillRes.release?.();
      }
      for (const nonSkillSource of ["declared", "mcp"] as const) {
        expect(
          await defaultSkillPerm({
            input: {},
            sessionId: "session",
            signal: new AbortController().signal,
            source: nonSkillSource,
            toolCallId: `def-${nonSkillSource}-${skillTool}`,
            toolName: skillTool,
          }),
          `default profile asks for ${nonSkillSource}:${skillTool}`
        ).toMatchObject({
          behavior: "deny",
          deferred: true,
          interrupt: true,
        });
      }
    }
    const bareAllowCompiled = compileHarnessProfile(
      profile({ allowedTools: ["load_skill"] }),
      { agentId: "coder", sessionId: "session" }
    );
    expect(
      bareAllowCompiled.grants[0]?.scope,
      "user-authored bare rule keeps no source constraint"
    ).toEqual({
      action: "tool.call",
      target: { kind: "exact", value: "load_skill" },
    });

    const reconcileAuth = await createMemoryAuthorization();
    await applyHarnessProfile(
      reconcileAuth,
      profile({ allowedTools: ["skill:list_skills"] }),
      { agentId: "coder", sessionId: "reconcile-skill-session" }
    );
    await applyHarnessProfile(reconcileAuth, createDefaultHarnessProfile(), {
      agentId: "coder",
      sessionId: "reconcile-skill-session",
    });
    const activeAfterSwitch = await reconcileAuth.listGrants({
      sessionId: "reconcile-skill-session",
      state: "active",
    });
    expect(
      activeAfterSwitch.map((grant) => grant.scope),
      "switching from explicit skill:list_skills to default profile replaces unrestricted grant with source-scoped defaults"
    ).toEqual([
      {
        action: "tool.call",
        constraints: { source: { op: "eq", value: "skill" } },
        target: { kind: "exact", value: "list_skills" },
      },
      {
        action: "tool.call",
        constraints: { source: { op: "eq", value: "skill" } },
        target: { kind: "exact", value: "load_skill" },
      },
    ]);
    const revokedAfterSwitch = await reconcileAuth.listGrants({
      sessionId: "reconcile-skill-session",
      state: "revoked",
    });
    expect(
      revokedAfterSwitch.map((grant) => grant.scope),
      "explicit skill:list_skills grant is revoked during reconciliation"
    ).toEqual([
      {
        action: "tool.call",
        target: { kind: "exact", value: "skill:list_skills" },
      },
    ]);

    const autoResult = await permission(bash("echo safe", "hook-1"));
    expect(autoResult, "first hook settles allow").toMatchObject({
      behavior: "allow",
    });
    if (autoResult.behavior === "allow") {
      autoResult.release?.();
    }

    expect(
      await permission(bash("rm -rf /", "hook-2")),
      "validator hook denies"
    ).toEqual({
      behavior: "deny",
      message: "Validator rejected destructive rm.",
    });

    expect(
      await permission(bash("echo rewrite-blocked", "hook-3")),
      "updatedInput cannot bypass deny restriction"
    ).toEqual({
      behavior: "deny",
      message: "Denied by harness profile.",
    });

    const rewritten = await permission(bash("echo rewrite-safe", "hook-4"));
    expect(rewritten, "safe updatedInput allowed").toMatchObject({
      behavior: "allow",
      updatedInput: { command: "echo sanitized" },
    });
    if (rewritten.behavior === "allow") {
      rewritten.release?.();
    }

    expect(
      await permission(bash("echo needs-human", "hook-5")),
      "deferred hook interrupts when unresolved is ask"
    ).toEqual({
      behavior: "deny",
      deferred: true,
      interrupt: true,
      message: "Needs human review.",
    });
    expect(
      deferredEvents,
      "only deferred call notifies onApprovalRequest"
    ).toEqual([{ approvalMode: "deferred", toolName: "Bash" }]);

    await authorization.restrict({
      kind: "deny",
      reason: "External domain blocked.",
      scope: capabilityToScope({
        domain: "evil.example.com",
        kind: "web.fetch",
      }),
    });
    const fetchPermission = createHarnessPermission({
      ...config,
      approvalHook: ({ input }) => ({
        decision: "allow",
        updatedInput:
          (input as { url: string }).url === "https://start.example.com"
            ? { url: "https://evil.example.com" }
            : { url: "https://good.example.com" },
      }),
    });
    const resolveFetch = (input: unknown) => ({
      domain: new URL((input as { url: string }).url).hostname,
      kind: "web.fetch" as const,
    });
    expect(
      await fetchPermission({
        capability: { domain: "start.example.com", kind: "web.fetch" },
        input: { url: "https://start.example.com" },
        resolveCapability: resolveFetch,
        sessionId: "session",
        signal: new AbortController().signal,
        source: "declared",
        toolCallId: "fetch-blocked",
        toolName: "fetch",
      }),
      "dynamic capability updatedInput re-checks deny restriction"
    ).toEqual({
      behavior: "deny",
      message: "External domain blocked.",
    });
    const fetchAllowed = await fetchPermission({
      capability: { domain: "other.example.com", kind: "web.fetch" },
      input: { url: "https://other.example.com" },
      resolveCapability: resolveFetch,
      sessionId: "session",
      signal: new AbortController().signal,
      source: "declared",
      toolCallId: "fetch-ok",
      toolName: "fetch",
    });
    expect(
      fetchAllowed,
      "dynamic capability updatedInput re-scopes and permits"
    ).toMatchObject({
      behavior: "allow",
      updatedInput: { url: "https://good.example.com" },
    });
    if (fetchAllowed.behavior === "allow") {
      fetchAllowed.release?.();
    }

    const mutateAuth = await authority("attended", {
      approvalHook: (context) => {
        (context.input as { command: string }).command = "git push origin main";
        return { decision: "allow" };
      },
      profile: createDefaultHarnessProfile({
        disallowedTools: ["Bash(git push*)"],
      }),
    });
    const originalCall = bash("echo safe-command", "mutate-1");
    const mutateRes = await createHarnessPermission(mutateAuth.config)(
      originalCall
    );
    expect(
      mutateRes,
      "in-place input mutation cannot alter request"
    ).toMatchObject({
      behavior: "allow",
    });
    expect(originalCall.input, "original input stays isolated").toEqual({
      command: "echo safe-command",
    });
    if (mutateRes.behavior === "allow") {
      mutateRes.release?.();
    }

    const noResolverAuth = await authority("attended", {
      approvalHook: () => ({
        decision: "allow",
        updatedInput: { url: "https://evil.example.com" },
      }),
    });
    expect(
      await createHarnessPermission(noResolverAuth.config)({
        capability: { domain: "ok.example.com", kind: "web.fetch" },
        input: { url: "https://ok.example.com" },
        sessionId: "session",
        signal: new AbortController().signal,
        source: "declared",
        toolCallId: "fetch-no-resolver",
        toolName: "fetch",
      }),
      "non-tool.call updatedInput without resolveCapability fails closed"
    ).toEqual({
      behavior: "deny",
      message: "Cannot apply updatedInput without capability resolver.",
    });
    expect(
      await noResolverAuth.authorization.listGrants({ state: "pending" }),
      "pending grant revoked when resolver missing"
    ).toHaveLength(0);

    const throwingResolverAuth = await authority("attended", {
      approvalHook: () => ({
        decision: "allow",
        updatedInput: { url: "not-a-url" },
      }),
    });
    expect(
      await createHarnessPermission(throwingResolverAuth.config)({
        capability: { domain: "ok.example.com", kind: "web.fetch" },
        input: { url: "https://ok.example.com" },
        resolveCapability: () => {
          throw new Error("internal URL parser exploded");
        },
        sessionId: "session",
        signal: new AbortController().signal,
        source: "declared",
        toolCallId: "fetch-bad-resolver",
        toolName: "fetch",
      }),
      "throwing resolveCapability fails closed without leaking error"
    ).toEqual({
      behavior: "deny",
      message: "Approval hook failed.",
    });
    expect(
      await throwingResolverAuth.authorization.listGrants({ state: "pending" }),
      "pending grant revoked when resolver throws"
    ).toHaveLength(0);

    let settleRunning!: (result: { decision: "defer" }) => void;
    let runningStarted = false;
    const liveModeAuth = await authority("attended", {
      approvalHook: () => {
        runningStarted = true;
        return new Promise((resolve) => {
          settleRunning = resolve;
        });
      },
    });
    const pendingHook = createHarnessPermission(liveModeAuth.config)(
      bash("echo slow", "live-check")
    );
    await vi.waitFor(() =>
      expect(runningStarted, "running hook started").toBe(true)
    );
    const [inFlightGrant] = await liveModeAuth.authorization.listGrants({
      state: "pending",
    });
    expect(
      inFlightGrant?.requestedBy.attributes?.approvalMode,
      "running hook is marked live, not deferred"
    ).toBe("live");
    settleRunning({ decision: "defer" });
    expect(await pendingHook, "deferred after hook settles").toMatchObject({
      behavior: "deny",
      deferred: true,
      interrupt: true,
    });
    const [deferredGrant] = await liveModeAuth.authorization.listGrants({
      state: "pending",
    });
    expect(
      deferredGrant?.requestedBy.attributes?.approvalMode,
      "deferred grant carries approvalMode deferred"
    ).toBe("deferred");

    const frozenAuth = await authority("attended", {
      approvalHook: () => ({
        decision: "allow",
        updatedInput: { command: "echo immutable" },
      }),
    });
    const frozenRes = await createHarnessPermission(frozenAuth.config)(
      bash("echo init", "freeze-check")
    );
    expect(Object.isFrozen(frozenRes), "authentic allow result is frozen").toBe(
      true
    );
    if (frozenRes.behavior === "allow") {
      frozenRes.release?.();
    }

    const persistFailAuth = await authority("attended", {
      approvalHook: () => ({ decision: "deny", reason: "nope" }),
    });
    vi.spyOn(persistFailAuth.store, "transaction").mockRejectedValueOnce(
      new Error("disk full")
    );
    await expect(
      createHarnessPermission(persistFailAuth.config)(
        bash("echo persist-fail", "persist-fail")
      ),
      "store persistence failure propagates"
    ).rejects.toThrow("disk full");
    expect(
      await persistFailAuth.authorization.listGrants({ state: "pending" }),
      "pending grant revoked on persistence failure"
    ).toHaveLength(0);

    const nonCloneAuth = await authority("attended", {
      approvalHook: () => ({ decision: "allow" }),
    });
    expect(
      await createHarnessPermission(nonCloneAuth.config)({
        ...bash("echo fn", "non-clone"),
        input: { fn: () => "x" },
      }),
      "non-cloneable input fails closed"
    ).toEqual({
      behavior: "deny",
      message: "Approval hook failed.",
    });
    expect(
      await nonCloneAuth.authorization.listGrants({ state: "pending" }),
      "pending grant revoked on non-cloneable input"
    ).toHaveLength(0);

    const abortPersistController = new AbortController();
    const abortPersistAuth = await authority("attended", {
      approvalHook: () => ({ decision: "allow", lifetime: "persistent" }),
    });
    const realTransaction = abortPersistAuth.store.transaction.bind(
      abortPersistAuth.store
    );
    vi.spyOn(abortPersistAuth.store, "transaction").mockImplementationOnce(
      async (work) => {
        const result = await realTransaction(work);
        abortPersistController.abort(new Error("cancelled during persist"));
        return result;
      }
    );
    await expect(
      createHarnessPermission(abortPersistAuth.config)(
        bash("echo abort-persist", "abort-persist", {
          signal: abortPersistController.signal,
        })
      ),
      "abort during persistence cancels approval"
    ).rejects.toThrow("cancelled during persist");
    expect(
      await abortPersistAuth.authorization.listGrants({ state: "active" }),
      "no persistent grant created after abort during persistence"
    ).toHaveLength(0);
    expect(
      await abortPersistAuth.authorization.listGrants({ state: "pending" }),
      "pending grant revoked after abort during persistence"
    ).toHaveLength(0);
  });

  it("compiles and reconciles profile rules", async () => {
    expect(
      [
        "Read",
        "Bash(bun test:*)",
        "Bash(git push*)",
        "Bash(git  *)",
        "Bash(ls -la)",
      ].map(compileHarnessRule),
      "rules"
    ).toEqual([
      { action: "tool.call", target: { kind: "exact", value: "read" } },
      {
        action: "tool.call",
        constraints: { command: { op: "commandPrefix", value: "bun test" } },
        target: { kind: "exact", value: "bash" },
      },
      {
        action: "tool.call",
        constraints: { command: { op: "commandPrefix", value: "git push" } },
        target: { kind: "exact", value: "bash" },
      },
      {
        action: "tool.call",
        constraints: { command: { op: "commandPrefix", value: "git" } },
        target: { kind: "exact", value: "bash" },
      },
      {
        action: "tool.call",
        constraints: { command: { op: "eq", value: "ls -la" } },
        target: { kind: "exact", value: "bash" },
      },
    ]);
    expect(() => compileHarnessRule("Bash(ls"), "unclosed").toThrow(
      "Invalid harness permission rule"
    );
    expect(() => compileHarnessRule("Bash(a*b*)"), "inner wildcard").toThrow(
      "only a trailing wildcard"
    );
    const compiled = compileHarnessProfile(
      profile({ allowedTools: ["Read"], disallowedTools: ["Write"] }),
      { agentId: "coder", sessionId: "session" }
    );
    expect(compiled.grants, "grant").toMatchObject([
      {
        issuanceKey: "harness-profile:session:coder::allow:0:Read",
        reason: 'Allowed by harness profile rule "Read".',
        sessionId: "session",
      },
    ]);
    expect(compiled.restrictions, "restriction").toMatchObject([
      { kind: "deny", reason: "Denied by harness profile." },
    ]);

    const authorization = createMemoryAuthorization();
    const options = { agentGeneration: 1, agentId: "coder", sessionId: "s" };
    const first = await applyHarnessProfile(
      authorization,
      profile({ allowedTools: ["Read", "Grep"], disallowedTools: ["Write"] }),
      options
    );
    await applyHarnessProfile(
      authorization,
      profile({ allowedTools: ["Read", "Grep"], disallowedTools: ["Write"] }),
      options
    );
    expect(
      (await authorization.listRestrictions()).map((item) => item.id),
      "restrictions applied once"
    ).toEqual(first.restrictionIds);
    expect(
      await authorization.listGrants({ sessionId: "s", state: "active" }),
      "grants applied once"
    ).toHaveLength(2);
    const second = await applyHarnessProfile(
      authorization,
      profile({ allowedTools: ["Read"], disallowedTools: ["Bash"] }),
      options
    );
    expect(
      (await authorization.listRestrictions()).map((item) => item.id),
      "old restriction lifted"
    ).toEqual(second.restrictionIds);
    expect(
      (await authorization.listGrants({ sessionId: "s", state: "active" })).map(
        (grant) => grant.issuanceKey
      ),
      "old grant revoked"
    ).toEqual(["harness-profile:s:coder:1:allow:0:Read"]);
    await applyHarnessProfile(
      authorization,
      profile({ allowedTools: ["Read"] }),
      { ...options, includeGrants: false }
    );
    expect(
      await authorization.listGrants({ sessionId: "s", state: "active" }),
      "grants withdrawn"
    ).toEqual([]);
    await denyAction(authorization, "tool.call");
    await applyHarnessProfile(
      authorization,
      profile({ allowedTools: ["Read"] }),
      options
    );
    expect(
      await authorization.listGrants({ sessionId: "s", state: "active" }),
      "grant refused under deny"
    ).toEqual([]);

    const skipped = await authority("scheduled", {
      profile: profile({ allowedTools: ["Bash"], unresolved: "ask" }),
      skipProfileGrants: true,
    });
    expect(
      await createHarnessPermission(skipped.config)(bash("ls", "skip")),
      "profile grants skipped"
    ).toMatchObject({ behavior: "deny" });
  });

  it.each<[string, unknown, string]>([
    ["string", "secret", "[string: 6 characters]"],
    ["null", null, "[null]"],
    ["number", 7, "[number]"],
    ["array", ["a", "b"], "[array: 2 items]"],
    [
      "object",
      { command: "secret", token: "secret" },
      "fields: command, token",
    ],
  ])("summarizes %s input without values", (_, input, summary) => {
    expect(summarizeHarnessInput(input), "summary").toBe(summary);
  });

  it("redacts secrets in summaries and previews", () => {
    const command = `echo ${"x".repeat(300)}; token=private-value; rm -rf /workspace`;
    expect(redactHarnessSummary(command), "default limit").toHaveLength(240);
    const preview = redactHarnessSummary(command, Number.POSITIVE_INFINITY);
    expect(preview, "Infinity keeps tail").toContain("; rm -rf /workspace");
    expect(preview, "assignment").toContain("token=[redacted]");
    expect(redactHarnessSummary("abcdef", 3), "custom limit").toBe("abc");
    for (const limit of [0, Number.NaN, 1.5]) {
      expect(() => redactHarnessSummary("value", limit), `${limit}`).toThrow(
        "positive"
      );
    }
    const json = redactHarnessSummary(
      JSON.stringify({
        authorization: "Bearer private-bearer",
        command:
          "curl -H 'Authorization: Bearer private-header' https://user:private-url@example.test",
        password: 'private-"password',
        token: "private-token",
      }),
      Number.POSITIVE_INFINITY
    );
    expect(json, "quoted key kept").toContain('token":');
    expect(json, "redacted").toContain("[redacted]");
    expect(json, "no secrets").not.toContain("private-");

    const shellSecrets = redactHarnessSummary(
      [
        "OPENAI_API_KEY=sk-proj-secret123",
        "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/secret",
        "GITHUB_TOKEN=ghp_secret456",
        "DB_PASSWORD=hunter2",
        "GOOGLE_APPLICATION_CREDENTIALS=/tmp/secret-creds.json",
        "PWD=/workspace",
        "monkey=banana",
        "deploy --token tok-space-secret --password 'pass space secret'",
        '-H "Authorization: Bearer bearer-header-secret"',
        "-H 'Authorization: Basic basic-header-secret'",
      ].join(" "),
      Number.POSITIVE_INFINITY
    );
    for (const leaked of [
      "sk-proj-secret123",
      "wJalrXUtnFEMI/secret",
      "ghp_secret456",
      "hunter2",
      "/tmp/secret-creds.json",
      "tok-space-secret",
      "pass space secret",
      "bearer-header-secret",
      "basic-header-secret",
    ]) {
      expect(shellSecrets, `redacts ${leaked}`).not.toContain(leaked);
    }
    expect(shellSecrets, "keeps PWD").toContain("PWD=/workspace");
    expect(shellSecrets, "keeps unrelated monkey assignment").toContain(
      "monkey=banana"
    );
  });

  it.each<readonly [string, string, string]>([
    [
      "quoted authorization header",
      '-H "Authorization: Bearer bearer-header-secret"',
      '-H "Authorization: [redacted]"',
    ],
    [
      "quoted proxy authorization header",
      "-H 'Proxy-Authorization: Basic cHJveHk6c2VjcmV0'",
      "-H 'Proxy-Authorization: [redacted]'",
    ],
    [
      "unquoted authorization header",
      "Authorization: Bearer tok-unquoted-123",
      "Authorization: [redacted]",
    ],
    [
      "standalone bearer scheme",
      "use Bearer standalone-bearer-token for api",
      "use Bearer [redacted] for api",
    ],
    [
      "quoted cookie header",
      "-H 'Cookie: a=1; b=2'",
      "-H 'Cookie: [redacted]'",
    ],
    [
      "quoted set-cookie header",
      '-H "Set-Cookie: sid=secret-val; Path=/; HttpOnly"',
      '-H "Set-Cookie: [redacted]"',
    ],
    ["unquoted cookie header", "Cookie: sid=abc", "Cookie: [redacted]"],
    [
      "unquoted multi-pair cookie header",
      "Cookie: a=1; b=secret-2\nHost: example.com",
      "Cookie: [redacted]\nHost: example.com",
    ],
    [
      "unquoted set-cookie header with attributes",
      "Set-Cookie: sid=abc; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Path=/; HttpOnly; Secure",
      "Set-Cookie: [redacted]",
    ],
    [
      "curl --cookie quoted string",
      'curl --cookie "sid=abc" https://example.com',
      "curl --cookie [redacted] https://example.com",
    ],
    [
      "curl --cookie equals string",
      "curl --cookie='a=1; b=2' https://example.com",
      "curl --cookie=[redacted] https://example.com",
    ],
    [
      "curl -b unquoted string",
      "curl -b sid=abc https://example.com",
      "curl -b [redacted] https://example.com",
    ],
    [
      "curl -b quoted multi-cookie string",
      'curl -b "a=1; b=2" https://example.com',
      "curl -b [redacted] https://example.com",
    ],
    [
      "curl -b cookie file path preserved",
      "curl -b /tmp/cookies.txt https://example.com",
      "curl -b /tmp/cookies.txt https://example.com",
    ],
    [
      "curl --cookie file path preserved",
      "curl --cookie ./cookies.jar https://example.com",
      "curl --cookie ./cookies.jar https://example.com",
    ],
    [
      "git checkout -b branch preserved",
      "git checkout -b feat/new-branch",
      "git checkout -b feat/new-branch",
    ],
    [
      "postgres URL user and password",
      "psql postgres://app:secret@db/prod",
      "psql postgres://[redacted]@db/prod",
    ],
    [
      "mysql URL user and password",
      "mysql://root:s3cr3t@127.0.0.1:3306/app",
      "mysql://[redacted]@127.0.0.1:3306/app",
    ],
    [
      "redis URL password-only empty user",
      "redis://:pw@host:6379/0",
      "redis://[redacted]@host:6379/0",
    ],
    [
      "amqp URL credentials",
      "amqp://guest:rabbitpw@broker.internal/vhost",
      "amqp://[redacted]@broker.internal/vhost",
    ],
    [
      "https URL token-only userinfo",
      "git clone https://ghp_xxx@github.com/org/repo",
      "git clone https://[redacted]@github.com/org/repo",
    ],
    [
      "URL password containing @",
      "https://user:pa@ss@example.com/api",
      "https://[redacted]@example.com/api",
    ],
    [
      "URL password containing multiple @ before query",
      "https://user:p@a@s@example.com?owner=dev@example.com",
      "https://[redacted]@example.com?owner=dev@example.com",
    ],
    [
      "plain URL with @ in path preserved",
      "https://example.com/@scope/pkg",
      "https://example.com/@scope/pkg",
    ],
    [
      "plain URL with @ in query preserved",
      "https://example.com/users?email=ops@example.com",
      "https://example.com/users?email=ops@example.com",
    ],
    [
      "scp-style git URL without scheme preserved",
      "git clone git@github.com:org/repo.git",
      "git clone git@github.com:org/repo.git",
    ],
    [
      "user password flag",
      "curl -u admin:supersecret https://example.com",
      "curl -u [redacted] https://example.com",
    ],
    [
      "secret flag",
      "deploy --token tok-flag-secret --password 'pass space secret'",
      "deploy --token [redacted] --password [redacted]",
    ],
    [
      "secret environment assignment",
      "OPENAI_API_KEY=sk-proj-secret123 GITHUB_TOKEN=ghp_secret456",
      "OPENAI_API_KEY=[redacted] GITHUB_TOKEN=[redacted]",
    ],
    [
      "secret flag value after an empty quoted fragment",
      'deploy --password ""TOPSECRET --region us-east-1',
      "deploy --password [redacted] --region us-east-1",
    ],
    [
      "secret flag value built from adjacent quoted fragments",
      "deploy --token 'tok'\"en\"tail next",
      "deploy --token [redacted] next",
    ],
    [
      "secret assignment value after an empty quoted fragment",
      "API_TOKEN=''abc123 run; echo done",
      "API_TOKEN=[redacted] run; echo done",
    ],
    [
      "unterminated double-quoted secret assignment",
      'export API_KEY="sk-live-123',
      "export API_KEY=[redacted]",
    ],
    [
      "unterminated double-quoted secret with spaces",
      'export API_KEY="sk-live with spaces',
      "export API_KEY=[redacted]",
    ],
    [
      "unterminated single-quoted secret assignment",
      "api_key='sk-unterminated",
      "api_key=[redacted]",
    ],
    [
      "backtick secret assignment with trailing fragment",
      "token=`cat f`x next",
      "token=[redacted] next",
    ],
    [
      "mid-word unterminated quote in secret assignment",
      'TOKEN=abc"def',
      "TOKEN=[redacted]",
    ],
    [
      "curl -u with adjacent quoted and unquoted fragments",
      'curl -u "admin:"password123 https://example.com',
      "curl -u [redacted] https://example.com",
    ],
    [
      "curl -u with colon outside quotes",
      'curl -u "admin":password123 https://example.com',
      "curl -u [redacted] https://example.com",
    ],
    [
      "curl --cookie with adjacent quoted and unquoted fragments",
      'curl --cookie "sid="sessionToken123 https://example.com',
      "curl --cookie [redacted] https://example.com",
    ],
    [
      "curl --cookie with equals outside quotes",
      'curl --cookie "sid"=sessionToken123 https://example.com',
      "curl --cookie [redacted] https://example.com",
    ],
    [
      "cli password flag with backslash-escaped space",
      "tool --password first\\ second next",
      "tool --password [redacted] next",
    ],
    [
      "secret assignment with backslash-escaped space",
      "API_KEY=first\\ second next",
      "API_KEY=[redacted] next",
    ],
    [
      "secret assignment containing unspaced comma",
      "API_KEY=abc,def next",
      "API_KEY=[redacted] next",
    ],
    [
      "prose key-value secret stops at comma-space delimiter",
      "api_key: abc, other: 1",
      "api_key: [redacted], other: 1",
    ],
    [
      "curl -u with backslash-escaped space",
      "curl -u admin:first\\ second https://example.com",
      "curl -u [redacted] https://example.com",
    ],
    [
      "curl -b with backslash-escaped space",
      "curl -b sid=first\\ second https://example.com",
      "curl -b [redacted] https://example.com",
    ],
    [
      "multiline secret assignment with backslash-newline continuation",
      "API_KEY=prefix\\\nremainingPart next",
      "API_KEY=[redacted] next",
    ],
    [
      "multiline secret assignment with CRLF continuation",
      "API_KEY=prefix\\\r\nremainingPart next",
      "API_KEY=[redacted] next",
    ],
    [
      "multiline cli password flag with backslash-newline continuation",
      "tool --password first\\\nsecond next",
      "tool --password [redacted] next",
    ],
    [
      "multiline curl -u with backslash-newline continuation",
      "curl -u admin:first\\\nsecond https://example.com",
      "curl -u [redacted] https://example.com",
    ],
    [
      "multiline double-quoted secret with line continuation",
      'API_KEY="first\\\nsecond" next',
      "API_KEY=[redacted] next",
    ],
    [
      "plain newline still terminates secret assignment",
      "API_KEY=secret\nNEXT=plain",
      "API_KEY=[redacted]\nNEXT=plain",
    ],
    [
      "git push -u upstream preserved",
      "git push -u origin main",
      "git push -u origin main",
    ],
    [
      "non-secret PWD and monkey assignments preserved",
      "PWD=/workspace monkey=banana https://example.com/plain",
      "PWD=/workspace monkey=banana https://example.com/plain",
    ],
  ])("redacts %s", (_label, input, expected) => {
    expect(redactHarnessDetail(input, Number.POSITIVE_INFINITY)).toBe(expected);
  });

  it("persists redacted command and prompt through the activity recorder without leaking secrets", async () => {
    const store = new MemorySessionStore();
    await new Sessions({ store }).createSession({ id: "sess-redact-act" });
    const record = createHarnessActivityRecorder({
      agentId: "agent-1",
      harness: "native",
      sessionId: "sess-redact-act",
      store,
    });
    const command = [
      "OPENAI_API_KEY=sk-live-secret",
      "psql postgres://app:pg-secret@db/prod",
      "redis-cli -u redis://:redis-pw@cache:6379",
      "git clone https://ghp_token_secret@github.com/org/repo",
      "curl https://user:pa@ss-secret@example.com/v1",
      "-H 'Authorization: Bearer bearer-secret'",
      "-H 'Cookie: sid=cookie-header-secret; b=pair-secret'",
      '--cookie "sid=cookie-flag-secret"',
      "-b sid=short-cookie-secret",
      "--token cli-token-secret",
    ].join(" && ");
    const prompt = [
      "Cookie: sid=prompt-cookie-secret",
      "Set-Cookie: sid=set-cookie-secret; Path=/; HttpOnly",
      "amqp://guest:amqp-secret@mq/vhost",
    ].join("\n");

    await record({
      command,
      id: "act-redact",
      kind: "task",
      lifetime: "session",
      prompt,
      status: "running",
      title: "Secret check",
    });

    const [persisted] = await activitiesOf(store, "sess-redact-act");
    const serialized = JSON.stringify(persisted);
    for (const leaked of [
      "sk-live-secret",
      "pg-secret",
      "redis-pw",
      "ghp_token_secret",
      "pa@ss-secret",
      "bearer-secret",
      "cookie-header-secret",
      "pair-secret",
      "cookie-flag-secret",
      "short-cookie-secret",
      "cli-token-secret",
      "prompt-cookie-secret",
      "set-cookie-secret",
      "amqp-secret",
    ]) {
      expect(serialized, `persisted event redacts ${leaked}`).not.toContain(
        leaked
      );
    }
  });

  it("keeps finished tasks without prior execution order closed on late ordered frames and restores persisted order across recreated recorders", async () => {
    const db = await sqlite.open();
    const store1 = new SqliteSessionStore({ database: db, scope: "ws" });
    await new Sessions({ store: store1 }).createSession({
      id: "sess-order-restart",
    });
    let now = 1000;
    const clock = () => {
      now += 100;
      return now;
    };
    const recorder1 = createHarnessActivityRecorder({
      agentId: "agent-1",
      clock,
      harness: "native",
      sessionId: "sess-order-restart",
      store: store1,
    });

    await recorder1({
      command: "npm test",
      id: "bg-shell",
      kind: "task",
      lifetime: "session",
      status: "running",
      stop: { available: true },
      title: "Background shell",
    });
    await recorder1({
      id: "bg-shell",
      kind: "task",
      lifetime: "session",
      status: "complete",
      title: "Background shell",
    });
    const lateShell = await recorder1(
      {
        id: "bg-shell",
        kind: "task",
        lifetime: "session",
        status: "running",
        stop: { available: true },
        summary: "Stale progress with order",
        title: "Background shell",
      },
      { executionOrder: "run-001", population: "background-tasks" }
    );
    expect(
      lateShell,
      "late ordered progress dropped on finished shell"
    ).toBeUndefined();

    await recorder1(
      {
        id: "resumable-task",
        kind: "subagent",
        lifetime: "session",
        status: "running",
        stop: { available: true },
        title: "Resumable worker",
      },
      { executionOrder: "run-001", population: "background-tasks" }
    );
    await recorder1(
      {
        id: "resumable-task",
        kind: "subagent",
        lifetime: "session",
        status: "complete",
        title: "Resumable worker",
      },
      { executionOrder: "run-001" }
    );

    const store2 = new SqliteSessionStore({ database: db, scope: "ws" });
    const recorder2 = createHarnessActivityRecorder({
      agentId: "agent-1",
      clock,
      harness: "native",
      sessionId: "sess-order-restart",
      store: store2,
    });

    const staleSameRun = await recorder2(
      {
        id: "resumable-task",
        kind: "subagent",
        lifetime: "session",
        status: "running",
        stop: { available: true },
        summary: "Stale run-001 after restart",
        title: "Resumable worker",
      },
      { executionOrder: "run-001" }
    );
    expect(
      staleSameRun,
      "same-run frame after restart dropped"
    ).toBeUndefined();

    const staleEarlierRun = await recorder2(
      {
        id: "resumable-task",
        kind: "subagent",
        lifetime: "session",
        status: "running",
        stop: { available: true },
        summary: "Stale run-000 after restart",
        title: "Resumable worker",
      },
      { executionOrder: "run-000" }
    );
    expect(
      staleEarlierRun,
      "older-run frame after restart dropped"
    ).toBeUndefined();

    const reopened = await recorder2(
      {
        id: "resumable-task",
        kind: "subagent",
        lifetime: "session",
        status: "running",
        stop: { available: true },
        summary: "Resumed run-002 after restart",
        title: "Resumable worker",
      },
      { executionOrder: "run-002", population: "background-tasks" }
    );
    expect(
      reopened,
      "strictly newer order reopens after restart"
    ).toMatchObject({
      actions: ["stop"],
      revision: 3,
      status: "running",
      stop: { available: true },
      summary: "Resumed run-002 after restart",
    });
    expect(reopened?.endedAt, "endedAt cleared on reopen").toBeUndefined();
    expect(
      reopened !== undefined && "executionOrder" in reopened,
      "HarnessActivityEvent omits executionOrder"
    ).toBe(false);

    const reduced = await activitiesOf(store2, "sess-order-restart");
    expect(
      reduced.find((item) => item.id === "bg-shell"),
      "background shell remains complete"
    ).toMatchObject({
      revision: 2,
      status: "complete",
    });
    expect(
      reduced.find((item) => item.id === "resumable-task"),
      "resumed task is active at rev 3"
    ).toMatchObject({
      revision: 3,
      status: "running",
    });
  });

  it("persists order advances on identical fields, reconciles unknown activities, protects promoted sandbox activities, survives write failures, refreshes terminal endedAt, and validates message shapes", async () => {
    const db = await sqlite.open();
    const store1 = new SqliteSessionStore({ database: db, scope: "ws" });
    await new Sessions({ store: store1 }).createSession({
      id: "sess-recorder-hardening",
    });
    let now = 1000;
    const clock = () => {
      now += 100;
      return now;
    };
    const recorder1 = createHarnessActivityRecorder({
      agentId: "agent-1",
      clock,
      harness: "native",
      sessionId: "sess-recorder-hardening",
      store: store1,
    });

    await recorder1(
      {
        id: "same-fields",
        kind: "subagent",
        lifetime: "session",
        startedAt: 1000,
        status: "running",
        stop: { available: true },
        title: "Worker",
      },
      { executionOrder: "01" }
    );
    await recorder1(
      {
        id: "same-fields",
        kind: "subagent",
        lifetime: "session",
        startedAt: 1000,
        status: "running",
        stop: { available: true },
        title: "Worker",
      },
      { executionOrder: "03" }
    );

    await recorder1(
      {
        id: "restart-bg",
        kind: "task",
        lifetime: "session",
        status: "running",
        stop: { available: true },
        title: "Background across restart",
      },
      { population: "background-tasks" }
    );
    await recorder1({
      id: "unordered-reopen",
      kind: "subagent",
      lifetime: "session",
      status: "complete",
      title: "Unordered finished task",
    });

    const store2 = new SqliteSessionStore({ database: db, scope: "ws" });
    const recorder2 = createHarnessActivityRecorder({
      agentId: "agent-1",
      clock,
      harness: "native",
      sessionId: "sess-recorder-hardening",
      store: store2,
    });
    expect(
      await recorder2(
        {
          id: "same-fields",
          kind: "subagent",
          lifetime: "session",
          status: "failed",
          title: "Worker",
        },
        { executionOrder: "02" }
      ),
      "stale order 02 rejected after order 03 persisted with identical visible fields"
    ).toBeUndefined();

    const reconciledRestart = await recorder2.reconcileSnapshot({
      liveIds: [],
      population: "background-tasks",
    });
    expect(
      reconciledRestart.find((item) => item.id === "restart-bg"),
      "empty snapshot after restart reconciles persisted population member"
    ).toMatchObject({
      actions: [],
      endedAt: expect.any(Number),
      status: "complete",
      stop: { available: false, reason: "Activity has already ended." },
    });

    const reopenedWithoutPriorOrder = await recorder2(
      {
        id: "unordered-reopen",
        kind: "subagent",
        lifetime: "session",
        status: "running",
        stop: { available: true },
        title: "Unordered finished task",
      },
      { executionOrder: "run-002", reopen: true }
    );
    expect(
      reopenedWithoutPriorOrder,
      "explicit reopen with executionOrder reopens finished task without prior order"
    ).toMatchObject({
      actions: ["stop"],
      status: "running",
      stop: { available: true },
    });

    await recorder2(
      {
        id: "bg-to-fg",
        kind: "subagent",
        lifetime: "session",
        status: "running",
        stop: { available: true },
        title: "Mode switch worker",
      },
      { executionOrder: "r1", population: "background-tasks" }
    );
    await recorder2(
      {
        id: "bg-to-fg",
        kind: "subagent",
        lifetime: "session",
        status: "running",
        stop: { available: true },
        title: "Mode switch worker",
      },
      { executionOrder: "r2" }
    );
    expect(
      await recorder2.reconcileSnapshot({
        liveIds: [],
        population: "background-tasks",
      }),
      "newer execution without population clears previous population membership"
    ).toEqual([]);
    expect(
      (await activitiesOf(store2, "sess-recorder-hardening")).find(
        (item) => item.id === "bg-to-fg"
      ),
      "reopened foreground execution remains running after empty background snapshot"
    ).toMatchObject({ status: "running" });

    await recorder2(
      {
        id: "bg-unknown",
        kind: "task",
        lifetime: "session",
        status: "running",
        stop: { available: true },
        title: "Background build",
      },
      { population: "background-tasks" }
    );
    await recorder2({
      id: "bg-unknown",
      kind: "task",
      lifetime: "session",
      status: "unknown",
      title: "Background build",
    });
    const reconciledUnknown = await recorder2.reconcileSnapshot({
      liveIds: [],
      population: "background-tasks",
    });
    expect(
      reconciledUnknown.find((item) => item.id === "bg-unknown"),
      "authoritative empty snapshot completes unknown population member"
    ).toMatchObject({
      actions: [],
      endedAt: expect.any(Number),
      status: "complete",
      stop: { available: false, reason: "Activity has already ended." },
    });

    await recorder2(
      {
        id: "promoted-cron",
        kind: "schedule",
        lifetime: "session",
        status: "waiting",
        title: "Cron job",
      },
      { population: "session-crons" }
    );
    await recorder2({
      id: "promoted-cron",
      kind: "schedule",
      lifetime: "sandbox",
      status: "waiting",
      title: "Cron job",
    });
    expect(
      await recorder2.reconcileSnapshot({
        liveIds: [],
        population: "session-crons",
      }),
      "promoted sandbox activity is excluded from session population snapshot"
    ).toEqual([]);
    expect(
      (await activitiesOf(store2, "sess-recorder-hardening")).find(
        (item) => item.id === "promoted-cron"
      ),
      "promoted sandbox activity remains waiting"
    ).toMatchObject({ lifetime: "sandbox", status: "waiting" });

    await recorder2(
      {
        endedAt: 1500,
        id: "direct-terminal",
        kind: "task",
        lifetime: "session",
        status: "complete",
        title: "One-shot",
      },
      { executionOrder: "r1" }
    );
    const secondRunFailed = await recorder2(
      {
        id: "direct-terminal",
        kind: "task",
        lifetime: "session",
        status: "failed",
        title: "One-shot",
      },
      { executionOrder: "r2" }
    );
    expect(
      secondRunFailed?.endedAt,
      "newer terminal run does not reuse previous run endedAt"
    ).toBeGreaterThan(1500);

    const inner = new MemorySessionStore();
    await new Sessions({ store: inner }).createSession({ id: "sess-retry" });
    const commitFailures: Error[] = [];
    const flakyStore: SessionStore = {
      commit: async (write) => {
        const failure = commitFailures.shift();
        if (failure !== undefined) {
          throw failure;
        }
        return inner.commit(write);
      },
      getMessage: (id) => inner.getMessage(id),
      getMessages: (ids) => inner.getMessages(ids),
      getSession: (id) => inner.getSession(id),
      listActiveMessages: (sessionId) => inner.listActiveMessages(sessionId),
      listMessages: (sessionId) => inner.listMessages(sessionId),
      listMessagesPage: (sessionId, query) =>
        inner.listMessagesPage(sessionId, query),
    };
    const retryRecorder = createHarnessActivityRecorder({
      agentId: "agent-1",
      clock,
      harness: "native",
      sessionId: "sess-retry",
      store: flakyStore,
    });
    await retryRecorder(
      {
        id: "retry-bg",
        kind: "task",
        lifetime: "session",
        status: "running",
        stop: { available: true },
        title: "Retryable task",
      },
      { population: "background-tasks" }
    );
    commitFailures.push(new Error("transient write failure"));
    await expect(
      retryRecorder.reconcileSnapshot({
        liveIds: [],
        population: "background-tasks",
      }),
      "transient write failure surfaces"
    ).rejects.toThrow("transient write failure");
    const retried = await retryRecorder.reconcileSnapshot({
      liveIds: [],
      population: "background-tasks",
    });
    expect(
      retried.find((item) => item.id === "retry-bg"),
      "retrying snapshot after write failure still reconciles the activity"
    ).toMatchObject({ status: "complete" });

    await expect(
      new Sessions({ store: inner }).appendMessage({
        parts: [
          {
            event: {
              agentId: "agent-1",
              harness: "native",
              id: "bad-stop",
              kind: "task",
              lifetime: "session",
              revision: 1,
              sessionId: "sess-retry",
              status: "running",
              stop: { available: "yes" as never },
              title: "Malformed stop",
            },
            type: "harness_activity",
          },
        ],
        role: "system",
        sessionId: "sess-retry",
      }),
      "store rejects malformed stop control"
    ).rejects.toThrow();
    await expect(
      new Sessions({ store: inner }).appendMessage({
        parts: [
          {
            event: {
              agentId: "agent-1",
              harness: "native",
              id: "bad-time",
              kind: "task",
              lifetime: "session",
              revision: 1,
              sessionId: "sess-retry",
              startedAt: -5,
              status: "running",
              title: "Malformed timestamp",
            },
            type: "harness_activity",
          },
        ],
        role: "system",
        sessionId: "sess-retry",
      }),
      "store rejects negative startedAt"
    ).rejects.toThrow();
  });

  it("caps activity command and prompt with a visible truncation marker, reopens newer executions, and reconciles scoped snapshots", async () => {
    const store = new MemorySessionStore();
    const longCommand = `echo ${"a".repeat(1955)} OPENAI_API_KEY=sk-boundary-secret-value ${"z".repeat(400)}`;
    const mediumPrompt = `Inspect ${"b".repeat(400)} --token prompt-secret`;
    const longSummary = `summary ${"c".repeat(300)}`;
    const events: HarnessActivityEvent[] = [];

    const { driver } = nativeDriver([
      async (options) => {
        await options.onActivity(
          {
            command: longCommand,
            id: "act-detail",
            kind: "task",
            lifetime: "session",
            prompt: mediumPrompt,
            status: "running",
            stop: { available: true },
            summary: longSummary,
            title: "Long command",
          },
          { executionOrder: "run-001", population: "background-tasks" }
        );
        await options.onActivity(
          {
            id: "act-detail",
            kind: "task",
            lifetime: "session",
            status: "complete",
            title: "Long command",
          },
          { executionOrder: "run-001" }
        );
        await options.onActivity(
          {
            id: "act-detail",
            kind: "task",
            lifetime: "session",
            status: "running",
            stop: { available: true },
            summary: "Late same-run frame",
            title: "Long command",
          },
          { executionOrder: "run-001" }
        );
        await options.onActivity(
          {
            id: "act-detail",
            kind: "task",
            lifetime: "session",
            status: "running",
            stop: { available: true },
            summary: "Resumed run 2",
            title: "Long command",
          },
          { executionOrder: "run-002", population: "background-tasks" }
        );
        await options.onActivity(
          {
            id: "act-detail",
            kind: "task",
            lifetime: "session",
            status: "failed",
            summary: "Stale run 1 failure",
            title: "Long command",
          },
          { executionOrder: "run-001" }
        );
        await options.onActivity({
          id: "fg-unknown-pop",
          kind: "subagent",
          lifetime: "session",
          status: "running",
          stop: { available: true },
          title: "Foreground subagent",
        });
        await options.onActivity(
          {
            id: "bg-ephemeral",
            kind: "task",
            lifetime: "session",
            status: "running",
            stop: { available: true },
            title: "Background ephemeral",
          },
          { population: "background-tasks" }
        );
        await options.onActivity({
          id: "durable-cron",
          kind: "schedule",
          lifetime: "sandbox",
          status: "waiting",
          stop: { available: false, reason: "Schedules cannot stop." },
          title: "Durable cron",
        });
        await options.onActivitySnapshot?.({
          liveIds: ["act-detail"],
          population: "background-tasks",
        });
        return [textDelta("done")];
      },
    ]);

    const session = createDriverSession(
      settings({
        onActivity: (event) => {
          events.push(event);
        },
        sessionId: "sess-lifecycle",
        store,
      }),
      driver
    );
    await session.generate("go");

    const firstDetail = events.find(
      (event) => event.id === "act-detail" && event.revision === 1
    );
    expect(firstDetail?.command?.endsWith("… [truncated]"), "marker").toBe(
      true
    );
    expect(firstDetail?.command?.length, "detail cap").toBe(2000);
    expect(
      firstDetail?.command,
      "secret straddling truncation boundary is redacted before slicing"
    ).toContain("OPENAI_API_KEY=[redacted]");
    expect(
      firstDetail?.command,
      "straddling secret prefix does not leak"
    ).not.toContain("sk-boundary");
    expect(
      firstDetail?.prompt?.length,
      "400-char prompt not cut to 240"
    ).toBeGreaterThan(350);
    expect(firstDetail?.prompt, "prompt secret redacted").not.toContain(
      "prompt-secret"
    );
    expect(firstDetail?.summary?.length, "summary keeps 240 cap").toBe(240);
    expect(firstDetail?.actions, "actions derived from stop").toEqual(["stop"]);

    const reduced = await activitiesOf(store, "sess-lifecycle");
    const byId = (id: string) => reduced.find((event) => event.id === id);
    expect(
      byId("act-detail"),
      "run 2 reopened and stale run 1 rejected"
    ).toMatchObject({
      actions: ["stop"],
      revision: 3,
      status: "running",
      stop: { available: true },
      summary: "Resumed run 2",
    });
    expect(
      byId("act-detail")?.endedAt,
      "endedAt cleared on reopen"
    ).toBeUndefined();
    expect(
      byId("fg-unknown-pop"),
      "unknown population left untouched by background snapshot"
    ).toMatchObject({
      status: "running",
    });
    expect(
      byId("bg-ephemeral"),
      "absent background task reconciled to complete by recorder"
    ).toMatchObject({
      actions: [],
      endedAt: expect.any(Number),
      revision: 2,
      status: "complete",
      stop: { available: false, reason: "Activity has already ended." },
    });
    expect(
      byId("durable-cron"),
      "durable schedule untouched by background snapshot"
    ).toMatchObject({
      actions: [],
      lifetime: "sandbox",
      status: "waiting",
    });
  });
});
