import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import {
  MODULE_CAPABILITY_ACTION,
  MODULE_HOST_PRINCIPAL,
  type ModuleCapabilityRequest,
  moduleCapabilityScope,
  moduleInstallationPrincipal,
  runtimeInstanceIdSchema,
} from "@foundry/modules";
import type {
  ModuleCapabilityInvocationContext,
  ModuleRuntimeIdentity,
} from "@foundry/modules/gateway";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ModuleAgents } from "~/main/ai/agents";
import { ModuleTokenBudget } from "~/main/ai/budget";
import { ModuleAi } from "~/main/ai/service";
import { AGENT_CAPABILITIES, agentCapabilities } from "~/main/gateway/agents";
import { AI_CAPABILITIES, aiCapabilities } from "~/main/gateway/ai";
import type { WorksCapability } from "~/main/gateway/provider-kit";
import { vaultAuthoringModels } from "~/main/modules/authoring/models";
import {
  capabilityProviders,
  worksCapabilityCatalog,
} from "~/main/modules/capabilities";
import { moduleInstallationId } from "~/main/modules/runtime/installation";
import {
  type AuditRun,
  auditDashboard,
  runLabel,
  scopedRuns,
} from "~/shared/audit";
import {
  credentialedScriptedModels,
  scriptedModels,
} from "../helpers/authoring-model";
import { startTestExecution } from "../helpers/execution";
import { openFakeVault } from "../helpers/fake-api";
import { installedProcess } from "../helpers/installed-programs";

async function tempDir(prefix: string) {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  onTestFinished(() =>
    rm(directory, { force: true, maxRetries: 5, recursive: true })
  );
  return directory;
}

function unary(capabilities: readonly WorksCapability[], name: string) {
  const registration = capabilities.find((cap) => cap.capability === name)
    ?.provider?.registration;
  if (registration?.mode !== "unary") {
    throw new Error(`Expected unary capability ${name}`);
  }
  return {
    call: (input: unknown, context: ModuleCapabilityInvocationContext) =>
      registration.invoke(registration.input.parse(input), context),
  };
}

function stream(capabilities: readonly WorksCapability[], name: string) {
  const registration = capabilities.find((cap) => cap.capability === name)
    ?.provider?.registration;
  if (registration?.mode !== "stream") {
    throw new Error(`Expected stream capability ${name}`);
  }
  return {
    observe: (input: unknown, context: ModuleCapabilityInvocationContext) =>
      registration.invoke(registration.input.parse(input), context),
  };
}

function auditStateOf(runs: readonly AuditRun[]) {
  return {
    gaps: [],
    runs: new Map(runs.map((run) => [run.id, run])),
  };
}

describe("Governed agentic capabilities (works.ai.* and works.agents.*)", () => {
  it("runs works.ai.generate and works.ai.stream with Vault credentials, allowlists, atomic token budgets, error accounting, stop cancellation, and dashboard attribution", async () => {
    const root = await tempDir("works-ai-caps-");
    const heldStarted = Promise.withResolvers<void>();
    const { factories, keys, models } = credentialedScriptedModels([
      {
        text: "Hello from Vault model",
        usage: { inputTokens: 6, outputTokens: 4 },
      },
      { text: "Streamed reply", usage: { inputTokens: 6, outputTokens: 4 } },
      { hold: true, onStart: () => heldStarted.resolve() },
      {
        error: "Provider upstream failure",
        partialText: "partial",
        usage: { inputTokens: 7, outputTokens: 5 },
      },
      { text: "After reset", usage: { inputTokens: 2, outputTokens: 2 } },
    ]);
    const vault = await openFakeVault();
    await vault.set("gateway", "apiKey", "sk-secret-vault-token");
    const router = vaultAuthoringModels(models, vault, factories);
    const execution = await startTestExecution({ models });
    const budget = new ModuleTokenBudget();
    const ai = new ModuleAi({ budget, execution, models: router });
    onTestFinished(() => ai.shutdown());
    const capabilities = aiCapabilities(ai);

    const catalog = worksCapabilityCatalog(capabilityProviders(capabilities));
    expect(catalog.capabilities.map((cap) => cap.capability)).toEqual([
      AI_CAPABILITIES.generate,
      AI_CAPABILITIES.stream,
    ]);

    const host = installedProcess(
      new MemoryArtifactStore(),
      execution,
      root,
      capabilities
    );
    onTestFinished(() => host.sessions.shutdown());
    const created = await host.library.create("AI Writer");
    const constraints = {
      maxTokensPerRequest: 20,
      maxTokensPerSession: 20,
      models: ["scripted/coder"],
    };
    const version = await host.release(created.id, "0.1.0", {
      capabilities: [
        {
          alias: "generate",
          capability: AI_CAPABILITIES.generate,
          constraints,
          reason: "Generate short summaries",
          version: 1,
        },
        {
          alias: "stream",
          capability: AI_CAPABILITIES.stream,
          constraints,
          reason: "Stream drafts",
          version: 1,
        },
      ],
    });
    const open = host.sessions.watch(created.id, version.contentId);
    onTestFinished(async () => {
      await open.return();
    });
    await open.next();

    const installationId = moduleInstallationId(created.id);
    const gw = await host.modules.getGatewayContext(installationId);
    if (!gw) {
      throw new Error("Expected gateway context");
    }
    const runtimeInstanceId =
      gw.installation.runtimeInstanceId ??
      runtimeInstanceIdSchema.parse("runtime-ai-1");
    const baseContext = (
      invocationId: string,
      releaseConstraints: unknown
    ): ModuleCapabilityInvocationContext => ({
      constraints: releaseConstraints,
      invocationId,
      principal: {
        contentId: version.contentId,
        generation: gw.installation.generation,
        installationId,
        moduleId: version.moduleId,
        runtimeInstanceId,
      },
      signal: new AbortController().signal,
    });

    const generate = unary(capabilities, AI_CAPABILITIES.generate);
    const streamCap = stream(capabilities, AI_CAPABILITIES.stream);

    // Rejects unlisted model before calling provider
    await expect(
      generate.call(
        { model: "openai/unapproved-model", prompt: "Hi" },
        baseContext("inv-disallowed", constraints)
      )
    ).rejects.toMatchObject({ code: "unauthorized" });

    // Rejects single request whose prompt+system exceeds maxTokensPerRequest before calling provider
    await expect(
      generate.call(
        { prompt: "x".repeat(120) },
        baseContext("inv-oversized-prompt", constraints)
      )
    ).rejects.toMatchObject({ code: "capacity-exceeded" });

    // Runs generate using Vault credentials without exposing key (consumes 10/20)
    const generated = (await generate.call(
      { model: "scripted/coder", prompt: "Say hello", system: "Be brief." },
      baseContext("inv-gen-1", constraints)
    )) as {
      finishReason: string;
      model: string;
      provider: string;
      text: string;
      usage: { totalTokens: number };
    };
    expect(generated.text).toBe("Hello from Vault model");
    expect(generated.provider).toBe("scripted");
    expect(generated.usage.totalTokens).toBe(10);
    expect(keys).toEqual(["sk-secret-vault-token"]);
    expect(JSON.stringify(generated)).not.toContain("sk-secret-vault-token");

    // Streams deltas + finish event (consumes 10 more -> total 20/20)
    const events: unknown[] = [];
    for await (const event of streamCap.observe(
      { prompt: "Stream please" },
      baseContext("inv-stream-1", constraints)
    )) {
      events.push(event);
    }
    expect(events).toEqual([
      { text: "Streamed reply", type: "delta" },
      expect.objectContaining({
        provider: "scripted",
        text: "Streamed reply",
        type: "finish",
        usage: expect.objectContaining({ totalTokens: 10 }),
      }),
    ]);

    // Session token budget ceiling blocks further calls
    await expect(
      generate.call(
        { prompt: "Over" },
        baseContext("inv-over-budget", constraints)
      )
    ).rejects.toMatchObject({ code: "capacity-exceeded" });

    // Stopping installation resets the session token budget
    await ai.stoppedInstallation(installationId);

    // Concurrent calls reserve capacity atomically so two calls cannot both bypass maxTokensPerSession
    const heldPromise = generate.call(
      { prompt: "Hold" },
      baseContext("inv-held-1", constraints)
    );
    await heldStarted.promise;
    await expect(
      generate.call(
        { prompt: "Concurrent" },
        baseContext("inv-concurrent-blocked", constraints)
      )
    ).rejects.toMatchObject({ code: "capacity-exceeded" });

    // Stopping installation cancels the in-flight AI call and resets accounting cleanly
    await ai.stoppedInstallation(installationId);
    await expect(heldPromise).rejects.toThrow();
    expect(budget.consumed(installationId, runtimeInstanceId)).toBe(0);

    // Errored stream still charges resolved provider usage to the session budget
    await expect(async () => {
      for await (const _event of streamCap.observe(
        { prompt: "Fail mid-stream" },
        baseContext("inv-errored-stream", constraints)
      )) {
        // drain until error
      }
    }).rejects.toMatchObject({ code: "provider-failure" });
    expect(budget.consumed(installationId, runtimeInstanceId)).toBe(12);

    // Remaining session budget (8 tokens) still admits a small call after the failed stream
    const afterError = (await generate.call(
      { prompt: "Short" },
      baseContext("inv-after-error", constraints)
    )) as { text: string };
    expect(afterError.text).toBe("After reset");
    expect(budget.consumed(installationId, runtimeInstanceId)).toBe(16);

    // Modules Dashboard attributes runs and token usage to this module
    const moduleRuns = scopedRuns(
      auditStateOf(execution.runs.list() as AuditRun[]),
      { moduleId: version.moduleId }
    );
    const labels = moduleRuns.map(runLabel);
    expect(labels).toContain("AI generate");
    expect(labels).toContain("AI stream");
    const dashboard = auditDashboard(moduleRuns);
    expect(dashboard.calls["model-turn"]).toBeGreaterThanOrEqual(3);
    expect(dashboard.usage.totalTokens.known).toBeGreaterThanOrEqual(24);
  });

  it("runs durable works.agents.{run,stream,cancel} with idempotency, persisted answers across restart, pruned receipt expiry, ownership isolation, and cancellation", async () => {
    const root = await tempDir("works-agents-durable-");
    const { models } = scriptedModels([
      { text: "Agent finished task." },
      { text: "Fresh after prune." },
      { hold: true },
    ]);
    const execution = await startTestExecution({ models });
    const host = installedProcess(new MemoryArtifactStore(), execution, root);
    onTestFinished(() => host.sessions.shutdown());
    const agents = new ModuleAgents({
      authorization: host.modules.authorization,
      execution,
      models: { route: () => models.resolve("text").route },
    });
    onTestFinished(() => agents.shutdown());
    const capabilities = agentCapabilities({ agents, modules: host.modules });
    const wired = installedProcess(
      new MemoryArtifactStore(),
      execution,
      root,
      capabilities
    );
    onTestFinished(() => wired.sessions.shutdown());
    const wiredAgents = new ModuleAgents({
      authorization: wired.modules.authorization,
      execution,
      models: { route: () => models.resolve("text").route },
    });
    onTestFinished(() => wiredAgents.shutdown());
    const wiredCaps = agentCapabilities({
      agents: wiredAgents,
      modules: wired.modules,
    });

    const created = await wired.library.create("Agentic App");
    const version = await wired.release(created.id, "0.1.0", {
      capabilities: [
        {
          alias: "run",
          capability: AGENT_CAPABILITIES.run,
          constraints: { maxSteps: 4 },
          reason: "Run governed agent tasks",
          version: 1,
        },
        {
          alias: "stream",
          capability: AGENT_CAPABILITIES.stream,
          reason: "Stream agent output",
          version: 1,
        },
        {
          alias: "cancel",
          capability: AGENT_CAPABILITIES.cancel,
          reason: "Cancel agent runs",
          version: 1,
        },
      ],
    });
    await wired.access.approve(created.id, AGENT_CAPABILITIES.run);
    const open = wired.sessions.watch(created.id, version.contentId);
    onTestFinished(async () => {
      await open.return();
    });
    await open.next();

    const installationId = moduleInstallationId(created.id);
    const gw = await wired.modules.getGatewayContext(installationId);
    if (!gw) {
      throw new Error("Expected gateway context");
    }
    const principal = {
      contentId: version.contentId,
      generation: gw.installation.generation,
      installationId,
      moduleId: version.moduleId,
      runtimeInstanceId:
        gw.installation.runtimeInstanceId ??
        runtimeInstanceIdSchema.parse("runtime-agent-1"),
    };
    const makeCtx = (
      invocationId: string,
      constraints: unknown = null,
      overridePrincipal = principal
    ): ModuleCapabilityInvocationContext => ({
      constraints,
      invocationId,
      principal: overridePrincipal,
      signal: new AbortController().signal,
    });

    const runCap = unary(wiredCaps, AGENT_CAPABILITIES.run);
    const streamCap = stream(wiredCaps, AGENT_CAPABILITIES.stream);
    const cancelCap = unary(wiredCaps, AGENT_CAPABILITIES.cancel);

    const started = (await runCap.call(
      { prompt: "Summarize status", request: "req-1" },
      makeCtx("inv-agent-1", { maxSteps: 4 })
    )) as { execution: string; retried: boolean; status: string };
    expect(started.retried).toBe(false);

    // Idempotent retry returns the same execution; conflicting input refuses
    const retried = (await runCap.call(
      { prompt: "Summarize status", request: "req-1" },
      makeCtx("inv-agent-1-retry", { maxSteps: 4 })
    )) as { execution: string; retried: boolean };
    expect(retried).toMatchObject({
      execution: started.execution,
      retried: true,
    });
    await expect(
      runCap.call(
        { prompt: "Different task", request: "req-1" },
        makeCtx("inv-agent-1-conflict", { maxSteps: 4 })
      )
    ).rejects.toMatchObject({ code: "invalid-input" });

    // Stream yields snapshot/deltas/settled completion
    const streamed: { kind: string; status?: string; text?: string }[] = [];
    for await (const event of streamCap.observe(
      { execution: started.execution },
      makeCtx("inv-stream-1")
    )) {
      streamed.push(event as { kind: string; status?: string; text?: string });
    }
    expect(streamed[0]?.kind).toBe("snapshot");
    expect(streamed.at(-1)).toMatchObject({
      status: "complete",
      text: "Agent finished task.",
    });

    // A fresh ModuleAgents instance without process-local live state still reconstructs answer/steps/usage
    const restartedAgents = new ModuleAgents({
      authorization: wired.modules.authorization,
      execution,
      models: { route: () => models.resolve("text").route },
    });
    onTestFinished(() => restartedAgents.shutdown());
    const restartedSnapshot = await Array.fromAsync(
      restartedAgents.stream(
        principal,
        started.execution,
        new AbortController().signal
      )
    );
    expect(restartedSnapshot).toEqual([
      expect.objectContaining({
        execution: started.execution,
        kind: "snapshot",
        status: "complete",
        steps: 1,
        text: "Agent finished task.",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      }),
    ]);

    // Pruning a settled execution expires its receipt so retrying starts a fresh execution
    await execution.runs.prune(
      [started.execution],
      () => `module:${version.moduleId}`
    );
    const reRun = (await runCap.call(
      { prompt: "Summarize status", request: "req-1" },
      makeCtx("inv-agent-1-after-prune", { maxSteps: 4 })
    )) as { execution: string; retried: boolean };
    expect(reRun.retried).toBe(false);
    expect(reRun.execution).not.toBe(started.execution);
    const reRunEvents = await Array.fromAsync(
      streamCap.observe(
        { execution: reRun.execution },
        makeCtx("inv-stream-after-prune")
      )
    );
    expect(reRunEvents.at(-1)).toMatchObject({
      status: "complete",
      text: "Fresh after prune.",
    });

    // Another runtime cannot inspect or cancel this execution
    const otherPrincipal = {
      ...principal,
      runtimeInstanceId: runtimeInstanceIdSchema.parse("runtime-other"),
    };
    const otherStream = streamCap
      .observe(
        { execution: reRun.execution },
        makeCtx("inv-other-stream", null, otherPrincipal)
      )
      [Symbol.asyncIterator]();
    await expect(otherStream.next()).rejects.toMatchObject({
      code: "unauthorized",
    });

    // Held run can be cancelled via works.agents.cancel
    const held = (await runCap.call(
      { prompt: "Hold forever", request: "req-hold" },
      makeCtx("inv-agent-hold", { maxSteps: 4 })
    )) as { execution: string };
    const cancelled = (await cancelCap.call(
      { execution: held.execution },
      makeCtx("inv-agent-cancel")
    )) as { status: string };
    expect(cancelled.status).toBe("cancelled");

    // Dashboard attributes Agent runs to moduleId
    const moduleRuns = scopedRuns(
      auditStateOf(execution.runs.list() as AuditRun[]),
      { moduleId: version.moduleId }
    );
    expect(moduleRuns.map(runLabel)).toContain("Agent run");
  });

  it("attenuates delegated capabilities, rolls back partial delegation failures, aborts on parent revocation, and awaits grant cleanup on stop", async () => {
    const root = await tempDir("works-agents-delegation-");
    const { models } = scriptedModels([{ hold: true }, { hold: true }]);
    const execution = await startTestExecution({ models });
    const host = installedProcess(new MemoryArtifactStore(), execution, root);
    onTestFinished(() => host.sessions.shutdown());
    const agents = new ModuleAgents({
      authorization: host.modules.authorization,
      execution,
      models: { route: () => models.resolve("text").route },
    });
    onTestFinished(() => agents.shutdown());
    const caps = agentCapabilities({ agents, modules: host.modules });

    const created = await host.library.create("Delegated Agent");
    const version = await host.release(created.id, "0.1.0", {
      capabilities: [],
    });
    const open = host.sessions.watch(created.id, version.contentId);
    onTestFinished(async () => {
      await open.return();
    });
    await open.next();

    const installationId = moduleInstallationId(created.id);
    const gw = await host.modules.getGatewayContext(installationId);
    if (!gw) {
      throw new Error("Expected gateway context");
    }
    const principal = {
      contentId: version.contentId,
      generation: gw.installation.generation,
      installationId,
      moduleId: version.moduleId,
      runtimeInstanceId:
        gw.installation.runtimeInstanceId ??
        runtimeInstanceIdSchema.parse("runtime-deleg-1"),
    };
    const modulePrincipal = moduleInstallationPrincipal(installationId);

    // Grant works.agents.run directly (matching policy digest)
    const runCapEntry = caps.find(
      (cap) => cap.capability === AGENT_CAPABILITIES.run
    );
    if (!runCapEntry?.provider) {
      throw new Error("Expected run provider");
    }
    const policyConstraints = {
      allowedCapabilities: [
        "works.desktop.notify",
        "works.desktop.screen.capture",
      ],
      maxSteps: 4,
    };
    const { constraintsDigest } = await runCapEntry.provider.resolveConstraints(
      {
        principal,
        releaseConstraints: policyConstraints,
      }
    );
    await host.modules.authorization.grant({
      holder: { kind: "exact", principal: modulePrincipal },
      requestedBy: MODULE_HOST_PRINCIPAL,
      scope: moduleCapabilityScope({
        capability: AGENT_CAPABILITIES.run,
        constraintsDigest,
        version: 1,
      }),
    });

    // Delegable parent grant for works.desktop.notify@1
    const delegableParent = await host.modules.authorization.grant({
      canDelegate: true,
      holder: { kind: "exact", principal: modulePrincipal },
      requestedBy: MODULE_HOST_PRINCIPAL,
      scope: moduleCapabilityScope({
        capability: "works.desktop.notify",
        constraintsDigest: "works.desktop.notify@1:notify",
        version: 1,
      }),
    });

    // Non-delegable parent grant for works.desktop.screen.capture@1 (sorts after works.desktop.notify)
    await host.modules.authorization.grant({
      canDelegate: false,
      holder: { kind: "exact", principal: modulePrincipal },
      requestedBy: MODULE_HOST_PRINCIPAL,
      scope: moduleCapabilityScope({
        capability: "works.desktop.screen.capture",
        constraintsDigest: "works.desktop.screen.capture@1:capture",
        version: 1,
      }),
    });

    const activeChildGrantsOf = async () =>
      (
        await host.modules.authorization.listGrants({
          action: MODULE_CAPABILITY_ACTION,
          state: "active",
        })
      ).filter((grant) => grant.parentIds.includes(delegableParent.id));

    const runCap = unary(caps, AGENT_CAPABILITIES.run);
    const streamCap = stream(caps, AGENT_CAPABILITIES.stream);
    const makeCtx = (
      invocationId: string,
      releaseConstraints: unknown = policyConstraints
    ): ModuleCapabilityInvocationContext => ({
      constraints: releaseConstraints,
      invocationId,
      principal,
      signal: new AbortController().signal,
    });

    // Refuses delegating capability not in policy allowlist
    await expect(
      runCap.call(
        {
          delegateCapabilities: ["works.execution.start"],
          prompt: "Sneak",
          request: "req-unlisted-cap",
        },
        makeCtx("inv-unlisted")
      )
    ).rejects.toMatchObject({ code: "unauthorized" });

    // Refuses delegating from a non-delegable parent grant AND rolls back earlier child grants from the same request
    await expect(
      runCap.call(
        {
          delegateCapabilities: [
            "works.desktop.notify",
            "works.desktop.screen.capture",
          ],
          prompt: "Partial delegation should roll back",
          request: "req-partial-delegable",
        },
        makeCtx("inv-partial-delegable")
      )
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(await activeChildGrantsOf()).toHaveLength(0);

    // Stopping installation waits until delegated child grants are revoked
    const stoppedRun = (await runCap.call(
      {
        delegateCapabilities: ["works.desktop.notify"],
        prompt: "Wait for installation stop",
        request: "req-delegated-stop",
      },
      makeCtx("inv-delegated-stop")
    )) as { execution: string };
    expect(await activeChildGrantsOf()).toHaveLength(1);
    await agents.stoppedInstallation(installationId);
    expect(await activeChildGrantsOf()).toHaveLength(0);
    expect(execution.runs.get(stoppedRun.execution)?.status).toBe("cancelled");

    // Launches held run with attenuated child grant from delegableParent
    const started = (await runCap.call(
      {
        delegateCapabilities: ["works.desktop.notify"],
        prompt: "Wait for revocation",
        request: "req-delegated-live",
      },
      makeCtx("inv-delegated-live")
    )) as { execution: string };

    const activeChildGrants = await activeChildGrantsOf();
    expect(activeChildGrants).toHaveLength(1);
    expect(activeChildGrants[0]).toMatchObject({
      canDelegate: false,
      sessionId: principal.runtimeInstanceId,
    });

    // Watch the stream while revoking the parent grant -> cascading abort settles run!
    const eventsPromise = (async () => {
      const seen: { kind: string; status?: string }[] = [];
      for await (const event of streamCap.observe(
        { execution: started.execution },
        makeCtx("inv-delegated-stream", null)
      )) {
        seen.push(event as { kind: string; status?: string });
      }
      return seen;
    })();

    await host.modules.authorization.revoke(
      { grantId: delegableParent.id, kind: "grant" },
      "Parent notify capability revoked"
    );

    const seen = await eventsPromise;
    expect(seen.at(-1)?.status).toBe("cancelled");
  });

  it("admits works.agents.run through ModuleGatewayRuntimeDispatcher with a single Allow-once grant and denies a second invocation", async () => {
    const root = await tempDir("works-agents-once-");
    const { models } = scriptedModels([{ text: "Approved once." }]);
    const execution = await startTestExecution({ models });

    let activeModules: ReturnType<typeof installedProcess>["modules"] | null =
      null;
    const requireModules = () => {
      if (activeModules === null) {
        throw new Error("Expected initialized modules");
      }
      return activeModules;
    };

    const agents = new ModuleAgents({
      execution,
      models: { route: () => models.resolve("text").route },
    });
    onTestFinished(() => agents.shutdown());

    const capabilities = agentCapabilities({
      agents,
      modules: {
        get authorization() {
          return requireModules().authorization;
        },
        getGatewayContext: (...args) =>
          requireModules().getGatewayContext(...args),
      },
    });
    const host = installedProcess(
      new MemoryArtifactStore(),
      execution,
      root,
      capabilities
    );
    activeModules = host.modules;
    onTestFinished(() => host.sessions.shutdown());

    const runConstraints = { maxSteps: 4 };
    const manifestCapabilities: readonly ModuleCapabilityRequest[] = [
      {
        alias: "run",
        capability: AGENT_CAPABILITIES.run,
        constraints: runConstraints,
        reason: "Run one governed agent command",
        required: false,
        version: 1,
      },
      {
        alias: "stream",
        capability: AGENT_CAPABILITIES.stream,
        reason: "Stream governed agent output",
        required: false,
        version: 1,
      },
    ];
    const created = await host.library.create("One-Use Agent");
    const version = await host.release(created.id, "0.1.0", {
      capabilities: [...manifestCapabilities],
    });
    await host.access.approve(created.id, AGENT_CAPABILITIES.stream);

    const open = host.sessions.watch(created.id, version.contentId);
    onTestFinished(async () => {
      await open.return();
    });
    await open.next();

    const installationId = moduleInstallationId(created.id);
    const gw = await host.modules.getGatewayContext(installationId);
    if (!gw) {
      throw new Error("Expected gateway context");
    }
    const runtime: ModuleRuntimeIdentity = {
      contentId: version.contentId,
      generation: gw.installation.generation,
      installationId,
      runtimeInstanceId: runtimeInstanceIdSchema.parse("runtime-once-1"),
    };

    const runCapEntry = capabilities.find(
      (cap) => cap.capability === AGENT_CAPABILITIES.run
    );
    if (!runCapEntry?.provider) {
      throw new Error("Expected run provider");
    }
    const { constraintsDigest } = await runCapEntry.provider.resolveConstraints(
      {
        principal: { ...runtime, moduleId: version.moduleId },
        releaseConstraints: runConstraints,
      }
    );

    await host.modules.authorization.grant({
      holder: {
        kind: "exact",
        principal: moduleInstallationPrincipal(installationId),
      },
      requestedBy: MODULE_HOST_PRINCIPAL,
      scope: moduleCapabilityScope({
        capability: AGENT_CAPABILITIES.run,
        constraintsDigest,
        version: 1,
      }),
      usesRemaining: 1,
    });

    const dispatched = await host.invocations.dispatch({
      capabilities: manifestCapabilities,
      request: {
        alias: "run",
        id: "once-run-1",
        input: { prompt: "Run once", request: "req-once-1" },
        kind: "invoke",
        mode: "unary",
      },
      runtime,
      signal: new AbortController().signal,
    });
    expect(dispatched.mode, "first once-approved run succeeds").toBe("unary");
    const started = (
      dispatched as { mode: "unary"; output: { execution: string } }
    ).output;

    const streamed = await host.invocations.dispatch({
      capabilities: manifestCapabilities,
      request: {
        alias: "stream",
        id: "once-stream-1",
        input: { execution: started.execution },
        kind: "invoke",
        mode: "stream",
      },
      runtime,
      signal: new AbortController().signal,
    });
    if (streamed.mode !== "stream") {
      throw new Error("Expected stream dispatch result");
    }
    const events = await Array.fromAsync(streamed.events);
    expect(events.at(-1), "once-approved run completes").toMatchObject({
      status: "complete",
      text: "Approved once.",
    });

    await expect(
      host.invocations.dispatch({
        capabilities: manifestCapabilities,
        request: {
          alias: "run",
          id: "once-run-2",
          input: { prompt: "Run twice", request: "req-once-2" },
          kind: "invoke",
          mode: "unary",
        },
        runtime,
        signal: new AbortController().signal,
      }),
      "second independent invocation is denied once Allow-once grant is spent"
    ).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("cancels works.agents runs by request id before launch, during authority/launch wait, after launch, idempotently, and rejects invalid cancel inputs", async () => {
    const root = await tempDir("works-agents-cancel-request-");
    const { models } = scriptedModels([
      { text: "Isolated runtime reply." },
      { hold: true },
      { hold: true },
    ]);
    const execution = await startTestExecution({ models });

    let activeModules: ReturnType<typeof installedProcess>["modules"] | null =
      null;
    const requireModules = () => {
      if (activeModules === null) {
        throw new Error("Expected initialized modules");
      }
      return activeModules;
    };

    const agents = new ModuleAgents({
      execution,
      models: { route: () => models.resolve("text").route },
    });
    onTestFinished(() => agents.shutdown());

    const capabilities = agentCapabilities({
      agents,
      modules: {
        get authorization() {
          return requireModules().authorization;
        },
        getGatewayContext: (...args) =>
          requireModules().getGatewayContext(...args),
      },
    });
    const host = installedProcess(
      new MemoryArtifactStore(),
      execution,
      root,
      capabilities
    );
    activeModules = host.modules;
    onTestFinished(() => host.sessions.shutdown());

    const runConstraints = { maxSteps: 4 };
    const manifestCapabilities: readonly ModuleCapabilityRequest[] = [
      {
        alias: "run",
        capability: AGENT_CAPABILITIES.run,
        constraints: runConstraints,
        reason: "Run governed agent tasks",
        required: false,
        version: 1,
      },
      {
        alias: "stream",
        capability: AGENT_CAPABILITIES.stream,
        reason: "Stream governed agent output",
        required: false,
        version: 1,
      },
      {
        alias: "cancel",
        capability: AGENT_CAPABILITIES.cancel,
        reason: "Cancel governed agent runs",
        required: false,
        version: 1,
      },
    ];
    const created = await host.library.create("Cancel By Request App");
    const version = await host.release(created.id, "0.1.0", {
      capabilities: [...manifestCapabilities],
    });
    await host.access.approve(created.id, AGENT_CAPABILITIES.run);
    await host.access.approve(created.id, AGENT_CAPABILITIES.stream);
    await host.access.approve(created.id, AGENT_CAPABILITIES.cancel);

    const open = host.sessions.watch(created.id, version.contentId);
    onTestFinished(async () => {
      await open.return();
    });
    await open.next();

    const installationId = moduleInstallationId(created.id);
    const gw = await host.modules.getGatewayContext(installationId);
    if (!gw) {
      throw new Error("Expected gateway context");
    }
    const runtimeA: ModuleRuntimeIdentity = {
      contentId: version.contentId,
      generation: gw.installation.generation,
      installationId,
      runtimeInstanceId: runtimeInstanceIdSchema.parse("runtime-cancel-a"),
    };
    const runtimeB: ModuleRuntimeIdentity = {
      ...runtimeA,
      runtimeInstanceId: runtimeInstanceIdSchema.parse("runtime-cancel-b"),
    };

    let reqSeq = 0;
    const call = async <Output = unknown>(
      alias: string,
      input: unknown,
      runtime: ModuleRuntimeIdentity = runtimeA
    ): Promise<Output> => {
      reqSeq += 1;
      const dispatched = await host.invocations.dispatch({
        capabilities: manifestCapabilities,
        request: {
          alias,
          id: `cancel-test-${String(reqSeq)}`,
          input,
          kind: "invoke",
          mode: "unary",
        },
        runtime,
        signal: new AbortController().signal,
      });
      if (dispatched.mode !== "unary") {
        throw new Error(`Expected unary result for ${alias}`);
      }
      return dispatched.output as Output;
    };

    // 1. Invalid inputs (neither or both) rejected with invalid-input
    await expect(
      call("cancel", {}),
      "cancel with neither execution nor request is invalid-input"
    ).rejects.toMatchObject({ code: "invalid-input" });
    await expect(
      call("cancel", { execution: "exec-1", request: "req-1" }),
      "cancel with both execution and request is invalid-input"
    ).rejects.toMatchObject({ code: "invalid-input" });

    // 2. Cancel-by-request before run starts records tombstone and blocks delayed start
    const launchSpy = vi.spyOn(execution, "launch");
    const preCancel = await call("cancel", { request: "req-pre-cancel" });
    expect(preCancel, "pre-launch cancel reports cancelled-request").toEqual({
      kind: "cancelled-request",
      request: "req-pre-cancel",
      status: "cancelled",
    });
    // Repeated cancel is idempotent
    expect(
      await call("cancel", { request: "req-pre-cancel" }),
      "repeated pre-launch cancel is idempotent"
    ).toEqual(preCancel);

    await expect(
      call("run", { prompt: "Too late", request: "req-pre-cancel" }),
      "delayed start for tombstoned request is cancelled without launching"
    ).rejects.toMatchObject({ code: "cancelled" });
    expect(
      launchSpy,
      "tombstoned request never calls execution.launch"
    ).not.toHaveBeenCalled();

    // Tombstone is scoped by runtimeInstanceId: another runtime can use the same request id
    const otherRuntimeRun = await call<{ execution: string; status: string }>(
      "run",
      { prompt: "Different runtime", request: "req-pre-cancel" },
      runtimeB
    );
    expect(
      otherRuntimeRun.execution,
      "other runtime is unaffected by runtimeA tombstone"
    ).toBeTruthy();

    // 3. Cancel-by-request during authority acquisition blocks launch cleanly
    const authEntered = Promise.withResolvers<void>();
    const authGate = Promise.withResolvers<void>();
    const originalGetGatewayContext = host.modules.getGatewayContext.bind(
      host.modules
    );
    let interceptAuth = true;
    const contextSpy = vi
      .spyOn(host.modules, "getGatewayContext")
      .mockImplementation(async (id) => {
        const result = await originalGetGatewayContext(id);
        if (interceptAuth && contextSpy.mock.calls.length === 3) {
          // runtime-dispatcher calls getGatewayContext twice before invoking the provider;
          // wait for the third call (from authorizeRuntimePermit inside run).
          interceptAuth = false;
          authEntered.resolve();
          await authGate.promise;
        }
        return result;
      });
    launchSpy.mockClear();

    const inFlightAuthRun = call("run", {
      prompt: "Waiting on authority",
      request: "req-during-auth",
    });
    await authEntered.promise;
    const cancelAuthEntered = Promise.withResolvers<void>();
    const originalCancelRequest = agents.cancelRequest.bind(agents);
    const cancelAuthSpy = vi
      .spyOn(agents, "cancelRequest")
      .mockImplementationOnce((principal, request) => {
        const promise = originalCancelRequest(principal, request);
        cancelAuthEntered.resolve();
        return promise;
      });
    const cancelDuringAuth = call("cancel", { request: "req-during-auth" });
    await cancelAuthEntered.promise;
    authGate.resolve();

    await expect(
      inFlightAuthRun,
      "run cancelled during authority acquisition rejects with cancelled"
    ).rejects.toMatchObject({ code: "cancelled" });
    expect(
      await cancelDuringAuth,
      "cancel during authority acquisition returns cancelled-request"
    ).toEqual({
      kind: "cancelled-request",
      request: "req-during-auth",
      status: "cancelled",
    });
    expect(
      launchSpy,
      "run cancelled during authority acquisition never launches"
    ).not.toHaveBeenCalled();
    cancelAuthSpy.mockRestore();
    contextSpy.mockRestore();

    // 4. Cancel-by-request while execution.launch is in-flight cancels the newly launched run
    const launchEntered = Promise.withResolvers<void>();
    const launchGate = Promise.withResolvers<void>();
    const originalLaunch = execution.launch.bind(execution);
    launchSpy.mockImplementationOnce(async (name, options, runner) => {
      const launched = await originalLaunch(name, options, runner);
      launchEntered.resolve();
      await launchGate.promise;
      return launched;
    });

    const inFlightLaunchRun = call("run", {
      prompt: "Slow launch",
      request: "req-during-launch",
    });
    await launchEntered.promise;
    const cancelLaunchEntered = Promise.withResolvers<void>();
    const cancelLaunchSpy = vi
      .spyOn(agents, "cancelRequest")
      .mockImplementationOnce((principal, request) => {
        const promise = originalCancelRequest(principal, request);
        cancelLaunchEntered.resolve();
        return promise;
      });
    const cancelDuringLaunch = call("cancel", { request: "req-during-launch" });
    await cancelLaunchEntered.promise;
    launchGate.resolve();

    await expect(
      inFlightLaunchRun,
      "run cancelled while launch is in-flight rejects with cancelled"
    ).rejects.toMatchObject({ code: "cancelled" });
    const cancelledLaunchOutcome = await cancelDuringLaunch;
    expect(
      cancelledLaunchOutcome,
      "cancel during launch resolves to cancelled-execution once launched run settles"
    ).toMatchObject({
      execution: expect.any(String),
      kind: "cancelled-execution",
      status: "cancelled",
    });
    cancelLaunchSpy.mockRestore();
    launchSpy.mockRestore();

    // 5. Cancel-by-request after launch cancels the live execution and is repeatable
    const live = await call<{ execution: string }>("run", {
      prompt: "Hold until cancelled by request",
      request: "req-after-launch",
    });
    const cancelledLive = await call("cancel", { request: "req-after-launch" });
    expect(
      cancelledLive,
      "cancel-by-request after launch cancels the running execution"
    ).toEqual({
      execution: live.execution,
      kind: "cancelled-execution",
      status: "cancelled",
    });
    expect(
      await call("cancel", { request: "req-after-launch" }),
      "repeated cancel-by-request after launch is idempotent"
    ).toEqual(cancelledLive);
  });
});
