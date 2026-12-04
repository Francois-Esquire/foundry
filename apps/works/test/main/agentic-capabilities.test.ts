import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import {
  MODULE_CAPABILITY_ACTION,
  MODULE_HOST_PRINCIPAL,
  moduleCapabilityScope,
  moduleInstallationPrincipal,
  runtimeInstanceIdSchema,
} from "@foundry/modules";
import type { ModuleCapabilityInvocationContext } from "@foundry/modules/gateway";
import { describe, expect, it, onTestFinished } from "vitest";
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
});
