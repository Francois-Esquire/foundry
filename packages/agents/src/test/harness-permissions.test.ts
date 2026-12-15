import {
  agentPrincipal,
  agentPrincipalMatcher,
  capabilityToAccessRequest,
  capabilityToScope,
  createMemoryAuthorization,
  HOST_APPROVER,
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
  type HarnessActivity,
  type HarnessActivityEvent,
  type HarnessAuthoritySettings,
  type HarnessPermissionRequest,
  redactHarnessDetail,
  redactHarnessSummary,
  resolveHarnessApproval,
  summarizeHarnessInput,
} from "@foundry/agents/harness";
import { Sessions } from "@foundry/agents/session";
import type { SessionStore } from "@foundry/agents/store";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { SqliteSessionStore } from "@foundry/agents/store/sqlite";
import { describe, expect, it, vi } from "vitest";
import {
  activitiesOf,
  bash,
  driverSettings,
  forever,
  nativeDriver,
  partsOf,
  profile,
  releasePermit,
  withStoreFaults,
} from "./fixtures/harness";
import {
  createPermissiveAuthorization,
  denyAction,
  grantCapability,
} from "./helpers/authorizer";
import { libsqlDatabases } from "./helpers/sqlite";
import { textDelta } from "./helpers/stream-parts";

const sqlite = libsqlDatabases("memory");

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

const toolReq = (
  toolName: string,
  toolCallId: string,
  overrides: Partial<HarnessPermissionRequest> = {}
): HarnessPermissionRequest => ({
  input: {},
  sessionId: "session",
  signal: new AbortController().signal,
  toolCallId,
  toolName,
  ...overrides,
});

describe("harness permissions and approval hooks", () => {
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

    const failing = await authority("scheduled", {
      onApprovalRequest: () => Promise.reject(new Error("publish boom")),
    });
    await expect(
      createHarnessPermission(failing.config)(secret()),
      "deferred publication failure rejects"
    ).rejects.toThrow("publish boom");
    expect(
      await failing.authorization.listGrants({ state: "pending" }),
      "failed deferred publication revokes pending grant"
    ).toHaveLength(0);
  });

  it("asks an attended approver live, remembers its answers, and cancels abandoned asks", async () => {
    const answers: unknown[] = [];
    const published: string[] = [];
    let respond: (request: { title?: string }) => Promise<
      | {
          decision: "allow";
          lifetime?: "session" | "persistent" | "once";
          reason?: string;
        }
      | { decision: "deny"; reason?: string }
    > = () => Promise.resolve({ decision: "allow", lifetime: "session" });
    const { authorization, config, store } = await authority("attended", {
      approvalHook: async (request) => {
        await request.publishLive();
        answers.push({
          input: request.input,
          inputSummary: request.inputSummary,
          title: request.title,
        });
        return await respond(request);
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
    releasePermit(firstAllowed);
    expect(answers, "exact input to approver only").toEqual([
      {
        input: { command: "echo API_KEY=private-value" },
        inputSummary: "fields: command",
        title: "Run token=[redacted]",
      },
    ]);
    expect(
      releasePermit(
        await createHarnessPermission(config)(bash("echo again", "call-2"))
      ),
      "session grant remembered"
    ).toMatchObject({ behavior: "allow" });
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
      approvalHook: async (request) => {
        await request.publishLive();
        return await respond(request);
      },
    });
    const otherPerm = () => createHarnessPermission(other.config);
    respond = () => Promise.resolve({ decision: "deny", reason: "Not now." });
    expect(
      await otherPerm()(bash("ls", "call-3")),
      "denied with reason"
    ).toEqual({ behavior: "deny", message: "Not now." });
    respond = () => Promise.resolve({ decision: "deny" });
    expect(
      await otherPerm()(bash("ls", "call-4")),
      "denied without reason"
    ).toEqual({ behavior: "deny", message: "Denied by approver." });
    respond = () => Promise.resolve({ decision: "allow" });
    expect(
      releasePermit(await otherPerm()(bash("ls", "call-5"))),
      "approved once"
    ).toMatchObject({ behavior: "allow" });
    expect(
      (await partsOf(other.store, "session"))
        .filter((part) => part.type === "tool_approval_response")
        .map((part) => part.type === "tool_approval_response" && part.approved),
      "responses recorded"
    ).toEqual([false, false, true]);

    respond = () => Promise.reject(new Error("approver crashed: secret-stack"));
    expect(
      await otherPerm()(bash("ls", "call-6")),
      "approver failure fails closed without leaking internal error"
    ).toEqual({ behavior: "deny", message: "Approval hook failed." });

    let asked = false;
    respond = () => {
      asked = true;
      return forever();
    };
    const controller = new AbortController();
    const abandoned = otherPerm()(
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
      approvalHook: async (request) => {
        await request.publishLive();
        asked.push(request.toolName);
        return { decision: "allow" };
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

  it("resolves deferred approvals across capability kinds, enforces session/persistent lifetimes, and refuses foreign grants", async () => {
    const { authorization, config } = await authority();
    const permission = () => createHarnessPermission(config);
    await permission()(secret());
    const [pending] = await authorization.listGrants({ state: "pending" });
    if (!pending) {
      throw new Error("No pending grant.");
    }
    await new Sessions({ store: config.store }).createSession({ id: "other" });
    await expect(
      resolveHarnessApproval(config, "other", pending.id, { approved: true }),
      "deferred approval refuses once lifetime"
    ).rejects.toThrow("requires a session or persistent grant");
    await resolveHarnessApproval(config, "other", pending.id, {
      approved: true,
      lifetime: "session",
    });
    expect(
      releasePermit(await permission()(bash("ls", "after"))),
      "session grant from attributes"
    ).toMatchObject({ behavior: "allow" });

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
      await permission()(
        toolReq(entry.toolName, `cap-${index}`, {
          capability: entry.capability,
          source: entry.source,
        })
      );
      const [targetGrant] = await authorization.listGrants({
        invocationId: `coder@2:session:cap-${index}`,
        state: "pending",
      });
      expect(targetGrant, `${entry.capability.kind} pending`).toBeDefined();
      await resolveHarnessApproval(config, "other", targetGrant?.id ?? "", {
        approved: true,
        lifetime: "persistent",
      });
      expect(
        releasePermit(
          await permission()(
            toolReq(entry.toolName, `cap-after-${index}`, {
              capability: entry.capability,
              source: entry.source,
            })
          )
        ),
        `${entry.capability.kind} resolved`
      ).toMatchObject({ behavior: "allow" });
    }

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
    expect(
      releasePermit(
        await permission()(toolReq("grep", "grep", { input: { pattern: "x" } }))
      ),
      "capability from grant scope"
    ).toMatchObject({ behavior: "allow" });

    const shared = await createPermissiveAuthorization({
      actions: ["tool.call"],
    });
    const [anyone] = await shared.listGrants({ state: "active" });
    for (const [label, targetConfig, grantId] of [
      ["unknown approval", config, "missing"],
      [
        "grant held by anyone",
        { ...config, authorization: shared },
        anyone?.id ?? "",
      ],
      [
        "unversioned agent",
        { ...config, agentGeneration: undefined },
        pending.id,
      ],
      ["other agent", { ...config, agentId: "someone" }, pending.id],
    ] as const) {
      await expect(
        resolveHarnessApproval(targetConfig, "session", grantId, {
          approved: true,
          lifetime: "persistent",
        }),
        label
      ).rejects.toThrow("does not belong");
    }

    const broken = await authority("scheduled", {
      profile: profile({ allowedTools: ["Bash(ls"], unresolved: "ask" }),
    });
    const brokenPerm = createHarnessPermission(broken.config);
    for (const attempt of ["first", "retry"]) {
      await expect(
        brokenPerm(bash("ls", attempt)),
        `invalid profile ${attempt}`
      ).rejects.toThrow("Invalid harness permission rule");
    }
  });

  it("denies unresolved requests outright when the profile says deny", async () => {
    const { authorization, config } = await authority("attended", {
      approvalHook: (request) =>
        request.profile.unresolved === "ask"
          ? { decision: "allow" }
          : { decision: "defer" },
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

  it("composes approval hooks, enforces deny restrictions on updatedInput, and keeps automated hooks silent until deferred", async () => {
    const order: string[] = [];
    const deferredEvents: { approvalMode: string; toolName: string }[] = [];
    const autoApprove: ApprovalHook = (context) => {
      order.push(`auto:${context.toolName}`);
      return context.toolName === "Bash" &&
        (context.input as { command?: string }).command === "echo safe"
        ? { decision: "allow", reason: "auto-approved" }
        : { decision: "defer" };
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
      expect(
        releasePermit(
          await permission(
            toolReq(skillTool, `skill-${skillTool}`, { source: "skill" })
          )
        ),
        `${skillTool} allowed by default profile`
      ).toMatchObject({ behavior: "allow" });
    }
    expect(order, "default skill grants never hit hooks").toEqual([]);

    const defaultSkillAuth = await authority("attended", {
      profile: createDefaultHarnessProfile(),
    });
    const defaultSkillPerm = createHarnessPermission(defaultSkillAuth.config);
    for (const skillTool of DEFAULT_ALLOWED_SKILL_TOOLS) {
      expect(
        releasePermit(
          await defaultSkillPerm(
            toolReq(skillTool, `def-skill-${skillTool}`, { source: "skill" })
          )
        ),
        `default profile allows skill:${skillTool}`
      ).toMatchObject({ behavior: "allow" });
      for (const source of ["declared", "mcp"] as const) {
        expect(
          await defaultSkillPerm(
            toolReq(skillTool, `def-${source}-${skillTool}`, { source })
          ),
          `default profile asks for ${source}:${skillTool}`
        ).toMatchObject({
          behavior: "deny",
          deferred: true,
          interrupt: true,
        });
      }
    }

    expect(
      releasePermit(await permission(bash("echo safe", "hook-1"))),
      "first hook settles allow"
    ).toMatchObject({ behavior: "allow" });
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
    expect(
      releasePermit(await permission(bash("echo rewrite-safe", "hook-4"))),
      "safe updatedInput allowed"
    ).toMatchObject({
      behavior: "allow",
      updatedInput: { command: "echo sanitized" },
    });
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
    const resolveFetch = (input: unknown) => ({
      domain: new URL((input as { url: string }).url).hostname,
      kind: "web.fetch" as const,
    });
    const fetchReq = (
      url: string,
      toolCallId: string,
      extra: Partial<HarnessPermissionRequest> = {}
    ) =>
      toolReq("fetch", toolCallId, {
        capability: { domain: new URL(url).hostname, kind: "web.fetch" },
        input: { url },
        source: "declared",
        ...extra,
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
    expect(
      await fetchPermission(
        fetchReq("https://start.example.com", "fetch-blocked", {
          resolveCapability: resolveFetch,
        })
      ),
      "dynamic capability updatedInput re-checks deny restriction"
    ).toEqual({ behavior: "deny", message: "External domain blocked." });
    expect(
      releasePermit(
        await fetchPermission(
          fetchReq("https://other.example.com", "fetch-ok", {
            resolveCapability: resolveFetch,
          })
        )
      ),
      "dynamic capability updatedInput re-scopes and permits"
    ).toMatchObject({
      behavior: "allow",
      updatedInput: { url: "https://good.example.com" },
    });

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
    expect(
      releasePermit(
        await createHarnessPermission(mutateAuth.config)(originalCall)
      ),
      "in-place input mutation cannot alter request"
    ).toMatchObject({ behavior: "allow" });
    expect(originalCall.input, "original input stays isolated").toEqual({
      command: "echo safe-command",
    });

    const noResolverAuth = await authority("attended", {
      approvalHook: () => ({
        decision: "allow",
        updatedInput: { url: "https://evil.example.com" },
      }),
    });
    expect(
      await createHarnessPermission(noResolverAuth.config)(
        fetchReq("https://ok.example.com", "fetch-no-resolver")
      ),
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
      await createHarnessPermission(throwingResolverAuth.config)(
        fetchReq("https://ok.example.com", "fetch-bad-resolver", {
          resolveCapability: () => {
            throw new Error("internal URL parser exploded");
          },
        })
      ),
      "throwing resolveCapability fails closed without leaking error"
    ).toEqual({ behavior: "deny", message: "Approval hook failed." });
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
    releasePermit(frozenRes);

    const persistFailAuth = await authority("attended", {
      approvalHook: () => ({ decision: "deny", reason: "nope" }),
    });
    persistFailAuth.config.store = withStoreFaults(persistFailAuth.store, {
      transaction: () => Promise.reject(new Error("disk full")),
    });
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
    ).toEqual({ behavior: "deny", message: "Approval hook failed." });
    expect(
      await nonCloneAuth.authorization.listGrants({ state: "pending" }),
      "pending grant revoked on non-cloneable input"
    ).toHaveLength(0);

    const abortPersistController = new AbortController();
    const abortPersistAuth = await authority("attended", {
      approvalHook: () => ({ decision: "allow", lifetime: "persistent" }),
    });
    let failOnce = true;
    abortPersistAuth.config.store = withStoreFaults(abortPersistAuth.store, {
      transaction: async (work) => {
        const result = await abortPersistAuth.store.transaction(work);
        if (failOnce) {
          failOnce = false;
          abortPersistController.abort(new Error("cancelled during persist"));
        }
        return result;
      },
    });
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
});

describe("harness profile compilation and reconciliation", () => {
  it("compiles and reconciles profile rules and default skill scopes", async () => {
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
    expect(
      compileHarnessProfile(profile({ allowedTools: ["load_skill"] }), {
        agentId: "coder",
        sessionId: "session",
      }).grants[0]?.scope,
      "user-authored bare rule keeps no source constraint"
    ).toEqual({
      action: "tool.call",
      target: { kind: "exact", value: "load_skill" },
    });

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
      profile({ allowedTools: [], disallowedTools: [] }),
      options
    );
    expect(
      await authorization.listGrants({ sessionId: "s", state: "active" }),
      "removing allow rule revokes grant"
    ).toHaveLength(0);
    await applyHarnessProfile(
      authorization,
      profile({ allowedTools: ["Read", "Grep"], disallowedTools: [] }),
      options
    );
    const reenabled = await authorization.listGrants({
      sessionId: "s",
      state: "active",
    });
    expect(
      reenabled,
      "re-enabling previously revoked allow restores grant"
    ).toHaveLength(2);
    const idsBeforeReorder = reenabled.map((g) => g.id).sort();
    await applyHarnessProfile(
      authorization,
      profile({ allowedTools: ["Grep", "Read"], disallowedTools: [] }),
      options
    );
    expect(
      (await authorization.listGrants({ sessionId: "s", state: "active" }))
        .map((g) => g.id)
        .sort(),
      "reordering allow rules keeps existing active grants without churning"
    ).toEqual(idsBeforeReorder);

    const reconcileAuth = createMemoryAuthorization();
    const skillOpts = {
      agentId: "coder",
      sessionId: "reconcile-skill-session",
    };
    await applyHarnessProfile(
      reconcileAuth,
      profile({ allowedTools: ["skill:list_skills"] }),
      skillOpts
    );
    await applyHarnessProfile(
      reconcileAuth,
      createDefaultHarnessProfile(),
      skillOpts
    );
    expect(
      (
        await reconcileAuth.listGrants({
          sessionId: skillOpts.sessionId,
          state: "active",
        })
      ).map((grant) => grant.scope),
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
    expect(
      (
        await reconcileAuth.listGrants({
          sessionId: skillOpts.sessionId,
          state: "revoked",
        })
      ).map((grant) => grant.scope),
      "explicit skill:list_skills grant is revoked during reconciliation"
    ).toEqual([
      {
        action: "tool.call",
        target: { kind: "exact", value: "skill:list_skills" },
      },
    ]);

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

    const extRevokeAuth = createMemoryAuthorization();
    const extOpts = { agentId: "ext-rev-agent", sessionId: "ext-rev-s" };
    await applyHarnessProfile(
      extRevokeAuth,
      profile({ allowedTools: ["echo"] }),
      extOpts
    );
    const [issuedGrant] = await extRevokeAuth.listGrants({
      sessionId: extOpts.sessionId,
      state: "active",
    });
    expect(issuedGrant, "profile allow grant issued").toBeDefined();
    await extRevokeAuth.revoke(
      { grantId: issuedGrant?.id as never, kind: "grant" },
      "Admin emergency revoke"
    );
    await applyHarnessProfile(
      extRevokeAuth,
      profile({ allowedTools: ["echo"] }),
      extOpts
    );
    expect(
      await extRevokeAuth.listGrants({
        sessionId: extOpts.sessionId,
        state: "active",
      }),
      "externally revoked profile grant is not resurrected on next turn"
    ).toEqual([]);

    const dupAuth = createMemoryAuthorization();
    const dupOpts = { agentId: "dup-rev-agent", sessionId: "dup-rev-s" };
    await applyHarnessProfile(
      dupAuth,
      profile({ allowedTools: ["echo"] }),
      dupOpts
    );
    await dupAuth.grant({
      canDelegate: true,
      holder: agentPrincipalMatcher(dupOpts.agentId),
      issuanceKey: `harness-profile:${dupOpts.sessionId}:${dupOpts.agentId}::allow:1:echo`,
      issuer: HOST_APPROVER,
      requestedBy: agentPrincipal(dupOpts.agentId),
      scope: { action: "tool.call", target: { kind: "exact", value: "echo" } },
      sessionId: dupOpts.sessionId,
    });
    await applyHarnessProfile(
      dupAuth,
      profile({ allowedTools: ["echo"] }),
      dupOpts
    );
    const [keptDupGrant] = await dupAuth.listGrants({
      sessionId: dupOpts.sessionId,
      state: "active",
    });
    expect(
      keptDupGrant,
      "single kept grant remains after duplicate cleanup"
    ).toBeDefined();
    await dupAuth.revoke(
      { grantId: keptDupGrant?.id as never, kind: "grant" },
      "Admin revoked kept grant"
    );
    await applyHarnessProfile(
      dupAuth,
      profile({ allowedTools: ["echo"] }),
      dupOpts
    );
    expect(
      await dupAuth.listGrants({
        sessionId: dupOpts.sessionId,
        state: "active",
      }),
      "duplicate cleanup revocation never masks a later admin revocation of the kept grant"
    ).toEqual([]);

    const abortDuringPublish = new AbortController();
    const publishGate = Promise.withResolvers<void>();
    const publishEntered = Promise.withResolvers<void>();
    const deferredAbort = await authority("scheduled", {
      onApprovalRequest: async () => {
        publishEntered.resolve();
        await publishGate.promise;
      },
      profile: profile({ mode: "scheduled", unresolved: "ask" }),
    });
    const abortPending = createHarnessPermission(deferredAbort.config)({
      ...bash("echo aborted-publish", "abort-pub"),
      signal: abortDuringPublish.signal,
    });
    await publishEntered.promise;
    abortDuringPublish.abort(new Error("turn cancelled"));
    publishGate.resolve();
    await expect(
      abortPending,
      "cancellation during deferred publish rejects"
    ).rejects.toThrow("turn cancelled");
    expect(
      await deferredAbort.authorization.listGrants({
        sessionId: "session-1",
        state: "pending",
      }),
      "cancelled deferred publish revokes pending grant"
    ).toEqual([]);
  });
});

describe("harness input summarization and redaction", () => {
  it("summarizes inputs without values and redacts secrets across summaries, previews, headers, URLs, flags, and continuations", () => {
    for (const [label, input, summary] of [
      ["string", "secret", "[string: 6 characters]"],
      ["null", null, "[null]"],
      ["number", 7, "[number]"],
      ["array", ["a", "b"], "[array: 2 items]"],
      [
        "object",
        { command: "secret", token: "secret" },
        "fields: command, token",
      ],
    ] as const) {
      expect(summarizeHarnessInput(input), label).toBe(summary);
    }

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

    const detailCases: readonly (readonly [string, string])[] = [
      [
        '-H "Authorization: Bearer bearer-header-secret"',
        '-H "Authorization: [redacted]"',
      ],
      [
        "-H 'Proxy-Authorization: Basic cHJveHk6c2VjcmV0'",
        "-H 'Proxy-Authorization: [redacted]'",
      ],
      ["Authorization: Bearer tok-unquoted-123", "Authorization: [redacted]"],
      [
        "use Bearer standalone-bearer-token for api",
        "use Bearer [redacted] for api",
      ],
      ["-H 'Cookie: a=1; b=2'", "-H 'Cookie: [redacted]'"],
      [
        '-H "Set-Cookie: sid=secret-val; Path=/; HttpOnly"',
        '-H "Set-Cookie: [redacted]"',
      ],
      ["Cookie: sid=abc", "Cookie: [redacted]"],
      [
        "Cookie: a=1; b=secret-2\nHost: example.com",
        "Cookie: [redacted]\nHost: example.com",
      ],
      [
        "Set-Cookie: sid=abc; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Path=/; HttpOnly; Secure",
        "Set-Cookie: [redacted]",
      ],
      [
        'curl --cookie "sid=abc" https://example.com',
        "curl --cookie [redacted] https://example.com",
      ],
      [
        "curl --cookie='a=1; b=2' https://example.com",
        "curl --cookie=[redacted] https://example.com",
      ],
      [
        "curl -b sid=abc https://example.com",
        "curl -b [redacted] https://example.com",
      ],
      [
        'curl -b "a=1; b=2" https://example.com',
        "curl -b [redacted] https://example.com",
      ],
      [
        "curl -b /tmp/cookies.txt https://example.com",
        "curl -b /tmp/cookies.txt https://example.com",
      ],
      [
        "curl --cookie ./cookies.jar https://example.com",
        "curl --cookie ./cookies.jar https://example.com",
      ],
      ["git checkout -b feat/new-branch", "git checkout -b feat/new-branch"],
      [
        "psql postgres://app:secret@db/prod",
        "psql postgres://[redacted]@db/prod",
      ],
      [
        "mysql://root:s3cr3t@127.0.0.1:3306/app",
        "mysql://[redacted]@127.0.0.1:3306/app",
      ],
      ["redis://:pw@host:6379/0", "redis://[redacted]@host:6379/0"],
      [
        "amqp://guest:rabbitpw@broker.internal/vhost",
        "amqp://[redacted]@broker.internal/vhost",
      ],
      [
        "git clone https://ghp_xxx@github.com/org/repo",
        "git clone https://[redacted]@github.com/org/repo",
      ],
      [
        "https://user:pa@ss@example.com/api",
        "https://[redacted]@example.com/api",
      ],
      [
        "https://user:p@a@s@example.com?owner=dev@example.com",
        "https://[redacted]@example.com?owner=dev@example.com",
      ],
      ["https://example.com/@scope/pkg", "https://example.com/@scope/pkg"],
      [
        "https://example.com/users?email=ops@example.com",
        "https://example.com/users?email=ops@example.com",
      ],
      [
        "git clone git@github.com:org/repo.git",
        "git clone git@github.com:org/repo.git",
      ],
      [
        "curl -u admin:supersecret https://example.com",
        "curl -u [redacted] https://example.com",
      ],
      [
        "deploy --token tok-flag-secret --password 'pass space secret'",
        "deploy --token [redacted] --password [redacted]",
      ],
      [
        "OPENAI_API_KEY=sk-proj-secret123 GITHUB_TOKEN=ghp_secret456",
        "OPENAI_API_KEY=[redacted] GITHUB_TOKEN=[redacted]",
      ],
      [
        'deploy --password ""TOPSECRET --region us-east-1',
        "deploy --password [redacted] --region us-east-1",
      ],
      ["deploy --token 'tok'\"en\"tail next", "deploy --token [redacted] next"],
      [
        "API_TOKEN=''abc123 run; echo done",
        "API_TOKEN=[redacted] run; echo done",
      ],
      ['export API_KEY="sk-live-123', "export API_KEY=[redacted]"],
      ['export API_KEY="sk-live with spaces', "export API_KEY=[redacted]"],
      ["api_key='sk-unterminated", "api_key=[redacted]"],
      ["token=`cat f`x next", "token=[redacted] next"],
      ['TOKEN=abc"def', "TOKEN=[redacted]"],
      [
        'curl -u "admin:"password123 https://example.com',
        "curl -u [redacted] https://example.com",
      ],
      [
        'curl -u "admin":password123 https://example.com',
        "curl -u [redacted] https://example.com",
      ],
      [
        'curl --cookie "sid="sessionToken123 https://example.com',
        "curl --cookie [redacted] https://example.com",
      ],
      [
        'curl --cookie "sid"=sessionToken123 https://example.com',
        "curl --cookie [redacted] https://example.com",
      ],
      [
        "tool --password first\\ second next",
        "tool --password [redacted] next",
      ],
      ["API_KEY=first\\ second next", "API_KEY=[redacted] next"],
      ["API_KEY=abc,def next", "API_KEY=[redacted] next"],
      ["api_key: abc, other: 1", "api_key: [redacted], other: 1"],
      [
        "curl -u admin:first\\ second https://example.com",
        "curl -u [redacted] https://example.com",
      ],
      [
        "curl -b sid=first\\ second https://example.com",
        "curl -b [redacted] https://example.com",
      ],
      ["API_KEY=prefix\\\nremainingPart next", "API_KEY=[redacted] next"],
      ["API_KEY=prefix\\\r\nremainingPart next", "API_KEY=[redacted] next"],
      [
        "tool --password first\\\nsecond next",
        "tool --password [redacted] next",
      ],
      [
        "curl -u admin:first\\\nsecond https://example.com",
        "curl -u [redacted] https://example.com",
      ],
      ['API_KEY="first\\\nsecond" next', "API_KEY=[redacted] next"],
      ["API_KEY=secret\nNEXT=plain", "API_KEY=[redacted]\nNEXT=plain"],
      ["git push -u origin main", "git push -u origin main"],
      [
        "PWD=/workspace monkey=banana https://example.com/plain",
        "PWD=/workspace monkey=banana https://example.com/plain",
      ],
    ];
    for (const [input, expected] of detailCases) {
      expect(redactHarnessDetail(input, Number.POSITIVE_INFINITY), input).toBe(
        expected
      );
    }
  });
});

describe("harness activity persistence and ordering", () => {
  const act = (
    id: string,
    overrides: Partial<HarnessActivity> = {}
  ): HarnessActivity => ({
    id,
    kind: "task",
    lifetime: "session",
    status: "running",
    title: id,
    ...overrides,
  });

  const makeClock = () => {
    let now = 1000;
    return () => {
      now += 100;
      return now;
    };
  };

  const openRecorder = (
    store: SessionStore,
    sessionId: string,
    clock?: () => number
  ) =>
    createHarnessActivityRecorder({
      agentId: "agent-1",
      ...(clock ? { clock } : {}),
      harness: "native",
      sessionId,
      store,
    });

  it("persists redacted command and prompt through the activity recorder without leaking secrets", async () => {
    const store = new MemorySessionStore();
    await new Sessions({ store }).createSession({ id: "sess-redact-act" });
    const record = openRecorder(store, "sess-redact-act");
    await record(
      act("act-redact", {
        command: [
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
        ].join(" && "),
        prompt: [
          "Cookie: sid=prompt-cookie-secret",
          "Set-Cookie: sid=set-cookie-secret; Path=/; HttpOnly",
          "amqp://guest:amqp-secret@mq/vhost",
        ].join("\n"),
        title: "Secret check",
      })
    );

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
    const sessionId = "sess-order-restart";
    await new Sessions({ store: store1 }).createSession({ id: sessionId });
    const clock = makeClock();
    const recorder1 = openRecorder(store1, sessionId, clock);
    const shell = (overrides: Partial<HarnessActivity> = {}) =>
      act("bg-shell", {
        stop: { available: true },
        title: "Background shell",
        ...overrides,
      });
    const worker = (overrides: Partial<HarnessActivity> = {}) =>
      act("resumable-task", {
        kind: "subagent",
        stop: { available: true },
        title: "Resumable worker",
        ...overrides,
      });

    await recorder1(shell({ command: "npm test" }));
    await recorder1(shell({ status: "complete", stop: undefined }));
    expect(
      await recorder1(shell({ summary: "Stale progress with order" }), {
        executionOrder: "run-001",
        population: "background-tasks",
      }),
      "late ordered progress dropped on finished shell"
    ).toBeUndefined();

    await recorder1(worker(), {
      executionOrder: "run-001",
      population: "background-tasks",
    });
    await recorder1(worker({ status: "complete", stop: undefined }), {
      executionOrder: "run-001",
    });

    const store2 = new SqliteSessionStore({ database: db, scope: "ws" });
    const recorder2 = openRecorder(store2, sessionId, clock);

    for (const [label, order] of [
      ["same-run frame after restart dropped", "run-001"],
      ["older-run frame after restart dropped", "run-000"],
    ] as const) {
      expect(
        await recorder2(worker({ summary: `Stale ${order} after restart` }), {
          executionOrder: order,
        }),
        label
      ).toBeUndefined();
    }

    const reopened = await recorder2(
      worker({ summary: "Resumed run-002 after restart" }),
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

    const reduced = await activitiesOf(store2, sessionId);
    expect(
      reduced.find((item) => item.id === "bg-shell"),
      "background shell remains complete"
    ).toMatchObject({ revision: 2, status: "complete" });
    expect(
      reduced.find((item) => item.id === "resumable-task"),
      "resumed task is active at rev 3"
    ).toMatchObject({ revision: 3, status: "running" });
  });

  it("persists order advances on identical fields, reconciles unknown activities, protects promoted sandbox activities, survives write failures, refreshes terminal endedAt, and validates message shapes", async () => {
    const db = await sqlite.open();
    const store1 = new SqliteSessionStore({ database: db, scope: "ws" });
    const sessionId = "sess-recorder-hardening";
    await new Sessions({ store: store1 }).createSession({ id: sessionId });
    const clock = makeClock();
    const recorder1 = openRecorder(store1, sessionId, clock);

    const sameWorker = act("same-fields", {
      kind: "subagent",
      startedAt: 1000,
      stop: { available: true },
      title: "Worker",
    });
    await recorder1(sameWorker, { executionOrder: "01" });
    await recorder1(sameWorker, { executionOrder: "03" });
    await recorder1(
      act("restart-bg", {
        stop: { available: true },
        title: "Background across restart",
      }),
      { population: "background-tasks" }
    );
    await recorder1(
      act("unordered-reopen", {
        kind: "subagent",
        status: "complete",
        title: "Unordered finished task",
      })
    );

    const store2 = new SqliteSessionStore({ database: db, scope: "ws" });
    const recorder2 = openRecorder(store2, sessionId, clock);
    expect(
      await recorder2(
        act("same-fields", {
          kind: "subagent",
          status: "failed",
          title: "Worker",
        }),
        { executionOrder: "02" }
      ),
      "stale order 02 rejected after order 03 persisted with identical visible fields"
    ).toBeUndefined();

    const completedMatch = {
      actions: [],
      endedAt: expect.any(Number),
      status: "complete",
      stop: { available: false, reason: "Activity has already ended." },
    };
    const reconciledRestart = await recorder2.reconcileSnapshot({
      liveIds: [],
      population: "background-tasks",
    });
    expect(
      reconciledRestart.find((item) => item.id === "restart-bg"),
      "empty snapshot after restart reconciles persisted population member"
    ).toMatchObject(completedMatch);

    expect(
      await recorder2(
        act("unordered-reopen", {
          kind: "subagent",
          stop: { available: true },
          title: "Unordered finished task",
        }),
        { executionOrder: "run-002", reopen: true }
      ),
      "explicit reopen with executionOrder reopens finished task without prior order"
    ).toMatchObject({
      actions: ["stop"],
      status: "running",
      stop: { available: true },
    });

    const modeSwitch = act("bg-to-fg", {
      kind: "subagent",
      stop: { available: true },
      title: "Mode switch worker",
    });
    await recorder2(modeSwitch, {
      executionOrder: "r1",
      population: "background-tasks",
    });
    await recorder2(modeSwitch, { executionOrder: "r2" });
    expect(
      await recorder2.reconcileSnapshot({
        liveIds: [],
        population: "background-tasks",
      }),
      "newer execution without population clears previous population membership"
    ).toEqual([]);
    expect(
      (await activitiesOf(store2, sessionId)).find(
        (item) => item.id === "bg-to-fg"
      ),
      "reopened foreground execution remains running after empty background snapshot"
    ).toMatchObject({ status: "running" });

    await recorder2(
      act("bg-unknown", {
        stop: { available: true },
        title: "Background build",
      }),
      { population: "background-tasks" }
    );
    await recorder2(
      act("bg-unknown", { status: "unknown", title: "Background build" })
    );
    expect(
      (
        await recorder2.reconcileSnapshot({
          liveIds: [],
          population: "background-tasks",
        })
      ).find((item) => item.id === "bg-unknown"),
      "authoritative empty snapshot completes unknown population member"
    ).toMatchObject(completedMatch);

    await recorder2(
      act("promoted-cron", {
        kind: "schedule",
        status: "waiting",
        title: "Cron job",
      }),
      { population: "session-crons" }
    );
    await recorder2(
      act("promoted-cron", {
        kind: "schedule",
        lifetime: "sandbox",
        status: "waiting",
        title: "Cron job",
      })
    );
    expect(
      await recorder2.reconcileSnapshot({
        liveIds: [],
        population: "session-crons",
      }),
      "promoted sandbox activity is excluded from session population snapshot"
    ).toEqual([]);
    expect(
      (await activitiesOf(store2, sessionId)).find(
        (item) => item.id === "promoted-cron"
      ),
      "promoted sandbox activity remains waiting"
    ).toMatchObject({ lifetime: "sandbox", status: "waiting" });

    await recorder2(
      act("direct-terminal", {
        endedAt: 1500,
        status: "complete",
        title: "One-shot",
      }),
      { executionOrder: "r1" }
    );
    const secondRunFailed = await recorder2(
      act("direct-terminal", { status: "failed", title: "One-shot" }),
      { executionOrder: "r2" }
    );
    expect(
      secondRunFailed?.endedAt,
      "newer terminal run does not reuse previous run endedAt"
    ).toBeGreaterThan(1500);

    const inner = new MemorySessionStore();
    await new Sessions({ store: inner }).createSession({ id: "sess-retry" });
    const commitFailures: Error[] = [];
    const flakyStore = withStoreFaults(inner, {
      beforeCommit: () => {
        const failure = commitFailures.shift();
        if (failure !== undefined) {
          throw failure;
        }
      },
    });
    const retryRecorder = openRecorder(flakyStore, "sess-retry", clock);
    await retryRecorder(
      act("retry-bg", { stop: { available: true }, title: "Retryable task" }),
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
    expect(
      (
        await retryRecorder.reconcileSnapshot({
          liveIds: [],
          population: "background-tasks",
        })
      ).find((item) => item.id === "retry-bg"),
      "retrying snapshot after write failure still reconciles the activity"
    ).toMatchObject({ status: "complete" });

    const sessions = new Sessions({ store: inner });
    for (const [label, patch] of [
      [
        "store rejects malformed stop control",
        { id: "bad-stop", stop: { available: "yes" as never } },
      ],
      ["store rejects negative startedAt", { id: "bad-time", startedAt: -5 }],
    ] as const) {
      await expect(
        sessions.appendMessage({
          parts: [
            {
              event: {
                agentId: "agent-1",
                harness: "native",
                kind: "task",
                lifetime: "session",
                revision: 1,
                sessionId: "sess-retry",
                status: "running",
                title: label,
                ...patch,
              },
              type: "harness_activity",
            },
          ],
          role: "system",
          sessionId: "sess-retry",
        }),
        label
      ).rejects.toThrow();
    }
  });

  it("caps activity command and prompt with a visible truncation marker, reopens newer executions, and reconciles scoped snapshots", async () => {
    const store = new MemorySessionStore();
    const longCommand = `echo ${"a".repeat(1955)} OPENAI_API_KEY=sk-boundary-secret-value ${"z".repeat(400)}`;
    const mediumPrompt = `Inspect ${"b".repeat(400)} --token prompt-secret`;
    const longSummary = `summary ${"c".repeat(300)}`;
    const events: HarnessActivityEvent[] = [];
    const detail = (overrides: Partial<HarnessActivity> = {}) =>
      act("act-detail", {
        stop: { available: true },
        title: "Long command",
        ...overrides,
      });

    const { driver } = nativeDriver([
      async (options) => {
        await options.onActivity(
          detail({
            command: longCommand,
            prompt: mediumPrompt,
            summary: longSummary,
          }),
          { executionOrder: "run-001", population: "background-tasks" }
        );
        await options.onActivity(
          detail({ status: "complete", stop: undefined }),
          { executionOrder: "run-001" }
        );
        await options.onActivity(detail({ summary: "Late same-run frame" }), {
          executionOrder: "run-001",
        });
        await options.onActivity(detail({ summary: "Resumed run 2" }), {
          executionOrder: "run-002",
          population: "background-tasks",
        });
        await options.onActivity(
          detail({
            status: "failed",
            stop: undefined,
            summary: "Stale run 1 failure",
          }),
          { executionOrder: "run-001" }
        );
        await options.onActivity(
          act("fg-unknown-pop", {
            kind: "subagent",
            stop: { available: true },
            title: "Foreground subagent",
          })
        );
        await options.onActivity(
          act("bg-ephemeral", {
            stop: { available: true },
            title: "Background ephemeral",
          }),
          { population: "background-tasks" }
        );
        await options.onActivity(
          act("durable-cron", {
            kind: "schedule",
            lifetime: "sandbox",
            status: "waiting",
            stop: { available: false, reason: "Schedules cannot stop." },
            title: "Durable cron",
          })
        );
        await options.onActivitySnapshot?.({
          liveIds: ["act-detail"],
          population: "background-tasks",
        });
        return [textDelta("done")];
      },
    ]);

    const session = createDriverSession(
      driverSettings({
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
    ).toMatchObject({ status: "running" });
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
    ).toMatchObject({ actions: [], lifetime: "sandbox", status: "waiting" });
  });

  it("rejects wildcard bash rules and isolates colon/percent-encoded profile keys across sessions", async () => {
    for (const bad of ["Bash(*)", "Bash(:*)", "Bash(  :*)", "Bash(git*:*)"]) {
      expect(() => compileHarnessRule(bad), `rejects ${bad}`).toThrow();
    }

    const authColon = createMemoryAuthorization();
    await applyHarnessProfile(
      authColon,
      profile({ allowedTools: ["Read"], disallowedTools: ["Write"] }),
      { agentId: "c", sessionId: "a:b" }
    );
    await applyHarnessProfile(
      authColon,
      profile({ allowedTools: ["Grep"], disallowedTools: ["Bash"] }),
      { agentId: "b:c", sessionId: "a" }
    );
    expect(
      await authColon.listRestrictions(),
      "colon-separated session/agent restrictions remain independent"
    ).toHaveLength(2);

    const upgradeAuth = createMemoryAuthorization();
    await upgradeAuth.restrict({
      holder: {
        attributes: {
          agentId: { op: "eq", value: "c" },
          sessionId: { op: "eq", value: "a:b" },
        },
        kind: "match",
        principalKind: "agent",
      },
      id: "harness-profile:a:b:c::deny:0:Write" as never,
      kind: "deny",
      reason: "Denied by harness profile.",
      scope: { action: "tool.call", target: { kind: "exact", value: "write" } },
    });
    await upgradeAuth.restrict({
      holder: {
        attributes: {
          agentId: { op: "eq", value: "b:c" },
          sessionId: { op: "eq", value: "a" },
        },
        kind: "match",
        principalKind: "agent",
      },
      id: "harness-profile:a:b:c::deny:0:Bash" as never,
      kind: "deny",
      reason: "Denied by harness profile.",
      scope: { action: "tool.call", target: { kind: "exact", value: "bash" } },
    });
    await upgradeAuth.restrict({
      holder: {
        attributes: {
          agentId: { op: "eq", value: "c" },
          sessionId: { op: "eq", value: "a%3Ab" },
        },
        kind: "match",
        principalKind: "agent",
      },
      id: "harness-profile:a%3Ab:c::deny:0:Write" as never,
      kind: "deny",
      reason: "Denied by harness profile.",
      scope: { action: "tool.call", target: { kind: "exact", value: "write" } },
    });
    await upgradeAuth.grant({
      canDelegate: true,
      holder: { kind: "exact", principal: { id: "c", kind: "agent" } },
      issuanceKey: "harness-profile:a:b:c::allow:0:Read",
      requestedBy: { id: "c", kind: "agent" },
      scope: { action: "tool.call", target: { kind: "exact", value: "read" } },
      sessionId: "a:b",
    });
    await upgradeAuth.grant({
      canDelegate: true,
      holder: { kind: "exact", principal: { id: "b:c", kind: "agent" } },
      issuanceKey: "harness-profile:a:b:c::allow:0:Grep",
      requestedBy: { id: "b:c", kind: "agent" },
      scope: { action: "tool.call", target: { kind: "exact", value: "grep" } },
      sessionId: "a",
    });
    await upgradeAuth.grant({
      canDelegate: true,
      holder: { kind: "exact", principal: { id: "c", kind: "agent" } },
      issuanceKey: "harness-profile:a%3Ab:c::allow:0:Read",
      requestedBy: { id: "c", kind: "agent" },
      scope: { action: "tool.call", target: { kind: "exact", value: "read" } },
      sessionId: "a%3Ab",
    });
    await applyHarnessProfile(
      upgradeAuth,
      profile({ allowedTools: [], disallowedTools: [] }),
      { agentId: "c", sessionId: "a:b" }
    );
    expect(
      (await upgradeAuth.listRestrictions()).map((r) => r.id).sort(),
      "empty profile for a:b lifts only its own legacy restriction and keeps both a/b:c and a%3Ab untouched"
    ).toEqual([
      "harness-profile:a%3Ab:c::deny:0:Write",
      "harness-profile:a:b:c::deny:0:Bash",
    ]);
    expect(
      await upgradeAuth.listGrants({ sessionId: "a:b", state: "active" }),
      "legacy unencoded grant for own colon session is revoked on profile update"
    ).toHaveLength(0);
    expect(
      await upgradeAuth.listGrants({ sessionId: "a", state: "active" }),
      "colliding colon session legacy grant remains untouched"
    ).toHaveLength(1);
    expect(
      await upgradeAuth.listGrants({ sessionId: "a%3Ab", state: "active" }),
      "percent-encoded session legacy grant remains untouched"
    ).toHaveLength(1);

    const applied = await applyHarnessProfile(
      upgradeAuth,
      profile({ allowedTools: ["Read"], disallowedTools: ["Write"] }),
      { agentId: "c", sessionId: "a:b" }
    );
    expect(
      applied.restrictionIds,
      "occupied legacy restriction ID for a%3Ab is disambiguated instead of skipped"
    ).toEqual(["harness-profile:a%3Ab:c::deny:0:Write#1"]);
    const appliedAgain = await applyHarnessProfile(
      upgradeAuth,
      profile({ allowedTools: ["Read"], disallowedTools: ["Write"] }),
      { agentId: "c", sessionId: "a:b" }
    );
    expect(
      appliedAgain.restrictionIds,
      "reapplying profile reuses disambiguated restriction ID idempotently"
    ).toEqual(["harness-profile:a%3Ab:c::deny:0:Write#1"]);
    await upgradeAuth.liftRestriction(
      "harness-profile:a%3Ab:c::deny:0:Write" as never
    );
    const afterForeignLift = await applyHarnessProfile(
      upgradeAuth,
      profile({ allowedTools: ["Read"], disallowedTools: ["Write"] }),
      { agentId: "c", sessionId: "a:b" }
    );
    expect(
      afterForeignLift.restrictionIds,
      "retains equivalent disambiguated deny after foreign collision clears instead of lifting and re-adding"
    ).toEqual(["harness-profile:a%3Ab:c::deny:0:Write#1"]);
    await applyHarnessProfile(
      upgradeAuth,
      profile({ allowedTools: ["Read"], disallowedTools: ["Write#1"] }),
      { agentId: "c", sessionId: "a:b" }
    );
    const remainingOwned = (await upgradeAuth.listRestrictions()).filter(
      (r) =>
        r.holder?.kind === "match" &&
        r.holder.attributes?.sessionId?.op === "eq" &&
        r.holder.attributes.sessionId.value === "a:b"
    );
    expect(
      remainingOwned.map((r) => r.scope),
      "editing Write to Write#1 installs the new Write#1 deny and lifts the old Write deny"
    ).toEqual([
      { action: "tool.call", target: { kind: "exact", value: "write#1" } },
    ]);
    expect(
      await upgradeAuth.listGrants({ sessionId: "a:b", state: "active" }),
      "occupied legacy issuanceKey for a%3Ab does not block a:b grant issuance"
    ).toHaveLength(1);
  });

  it("enforces MCP profile rules including server IDs containing double underscores", async () => {
    const mcpAuth = await authority("attended", {
      profile: profile({
        allowedTools: ["gh__list"],
        disallowedTools: [
          "gh__search",
          "team__github__search",
          "team___search",
        ],
      }),
    });
    const mcpPerm = createHarnessPermission(mcpAuth.config);
    expect(
      await mcpPerm(
        toolReq("gh__search", "mcp-deny-1", {
          capability: { kind: "mcp.tool", serverId: "gh", tool: "search" },
          source: "mcp",
        })
      ),
      "disallowedTools denies matching MCP tool"
    ).toEqual({ behavior: "deny", message: "Denied by harness profile." });
    expect(
      await mcpPerm(
        toolReq("team__github__search", "mcp-deny-2", {
          capability: {
            kind: "mcp.tool",
            serverId: "team__github",
            tool: "search",
          },
          source: "mcp",
        })
      ),
      "disallowedTools denies MCP tool when serverId contains __"
    ).toEqual({ behavior: "deny", message: "Denied by harness profile." });
    expect(
      await mcpPerm(
        toolReq("team___search", "mcp-deny-3", {
          capability: {
            kind: "mcp.tool",
            serverId: "team_",
            tool: "search",
          },
          source: "mcp",
        })
      ),
      "disallowedTools denies MCP tool when serverId ends in _"
    ).toEqual({ behavior: "deny", message: "Denied by harness profile." });
    expect(
      releasePermit(
        await mcpPerm(
          toolReq("gh__list", "mcp-allow-1", {
            capability: { kind: "mcp.tool", serverId: "gh", tool: "list" },
            source: "mcp",
          })
        )
      ),
      "allowedTools permits matching MCP tool"
    ).toMatchObject({ behavior: "allow" });
  });

  it("fails closed on undefined approval hook results and binds requests to the configured session", async () => {
    const undefAuth = await authority("attended", {
      approvalHook: (() => undefined) as never,
    });
    expect(
      await createHarnessPermission(undefAuth.config)(bash("echo u", "u-1")),
      "undefined hook result fails closed"
    ).toEqual({ behavior: "deny", message: "Approval hook failed." });
    expect(
      await undefAuth.authorization.listGrants({ state: "pending" }),
      "pending grant revoked after undefined hook result"
    ).toHaveLength(0);

    const boundAuth = await authority("attended", {
      profile: profile({ allowedTools: ["Read"] }),
    });
    await new Sessions({ store: boundAuth.store }).createSession({
      id: "spoofed-session",
    });
    const boundPerm = createHarnessPermission({
      ...boundAuth.config,
      sessionId: "session",
    });
    expect(
      await boundPerm(
        bash("echo hi", "spoof-1", { sessionId: "spoofed-session" })
      ),
      "request uses bound session"
    ).toMatchObject({ behavior: "deny", deferred: true });
    expect(
      await partsOf(boundAuth.store, "spoofed-session"),
      "spoofed session receives no approval records"
    ).toEqual([]);
    expect(
      (await partsOf(boundAuth.store, "session")).some(
        (p) => p.type === "tool_approval_request"
      ),
      "bound session receives the approval record"
    ).toBe(true);
  });
});
