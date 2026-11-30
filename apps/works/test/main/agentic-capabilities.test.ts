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
  it("runs works.ai.generate and works.ai.stream with Vault credentials, allowlists, token budgets, and dashboard attribution", async () => {
    const root = await tempDir("works-ai-caps-");
    const { factories, keys, models } = credentialedScriptedModels([
      { text: "Hello from Vault model" },
      { text: "Streamed reply" },
      { text: "After reset" },
    ]);
    const vault = await openFakeVault();
    await vault.set("gateway", "apiKey", "sk-secret-vault-token");
    const router = vaultAuthoringModels(models, vault, factories);
    const execution = await startTestExecution({ models });
    const budget = new ModuleTokenBudget();
    const ai = new ModuleAi({ budget, execution, models: router });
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
    const created = await host.library.create("AI Writer");
    const version = await host.release(created.id, "0.1.0", {
      capabilities: [
        {
          alias: "generate",
          capability: AI_CAPABILITIES.generate,
          constraints: {
            maxTokensPerRequest: 100,
            maxTokensPerSession: 3,
            models: ["scripted/coder"],
          },
          reason: "Generate short summaries",
          version: 1,
        },
        {
          alias: "stream",
          capability: AI_CAPABILITIES.stream,
          constraints: {
            maxTokensPerRequest: 100,
            maxTokensPerSession: 3,
            models: ["scripted/coder"],
          },
          reason: "Stream drafts",
          version: 1,
        },
      ],
    });
    const open = host.sessions.watch(created.id, version.contentId);
    await open.next();

    const installationId = moduleInstallationId(created.id);
    const gw = await host.modules.getGatewayContext(installationId);
    if (!gw) {
      throw new Error("Expected gateway context");
    }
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
        runtimeInstanceId:
          gw.installation.runtimeInstanceId ??
          runtimeInstanceIdSchema.parse("runtime-ai-1"),
      },
      signal: new AbortController().signal,
    });
    const constraints = {
      maxTokensPerRequest: 100,
      maxTokensPerSession: 3,
      models: ["scripted/coder"],
    };

    const generate = unary(capabilities, AI_CAPABILITIES.generate);
    const streamCap = stream(capabilities, AI_CAPABILITIES.stream);

    // Rejects unlisted model before calling provider
    await expect(
      generate.call(
        { model: "openai/unapproved-model", prompt: "Hi" },
        baseContext("inv-disallowed", constraints)
      )
    ).rejects.toMatchObject({ code: "unauthorized" });

    // Runs generate using Vault credentials without exposing key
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
    expect(generated.usage.totalTokens).toBe(2);
    expect(keys).toEqual(["sk-secret-vault-token"]);
    expect(JSON.stringify(generated)).not.toContain("sk-secret-vault-token");

    // Streams deltas + finish event (consumes 2 more tokens -> total 4 >= budget 3)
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
        usage: expect.objectContaining({ totalTokens: 2 }),
      }),
    ]);

    // Session token budget ceiling blocks further calls
    await expect(
      generate.call(
        { prompt: "Over budget" },
        baseContext("inv-over-budget", constraints)
      )
    ).rejects.toMatchObject({ code: "capacity-exceeded" });

    // Stopping installation resets the session token budget
    ai.stoppedInstallation(installationId);
    const afterReset = (await generate.call(
      { prompt: "Fresh session" },
      baseContext("inv-after-reset", constraints)
    )) as { text: string };
    expect(afterReset.text).toBe("After reset");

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
    expect(dashboard.usage.totalTokens.known).toBeGreaterThanOrEqual(6);

    await open.return();
    await host.sessions.shutdown();
  });

  it("runs durable works.agents.{run,stream,cancel} with idempotency, ownership isolation, and cancellation", async () => {
    const root = await tempDir("works-agents-durable-");
    const { models } = scriptedModels([
      { text: "Agent finished task." },
      { hold: true },
    ]);
    const execution = await startTestExecution({ models });
    const host = installedProcess(new MemoryArtifactStore(), execution, root);
    const agents = new ModuleAgents({
      authorization: host.modules.authorization,
      execution,
      models: { route: () => models.resolve("text").route },
    });
    const capabilities = agentCapabilities({ agents, modules: host.modules });
    const wired = installedProcess(
      new MemoryArtifactStore(),
      execution,
      root,
      capabilities
    );
    const wiredAgents = new ModuleAgents({
      authorization: wired.modules.authorization,
      execution,
      models: { route: () => models.resolve("text").route },
    });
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

    // Another runtime cannot inspect or cancel this execution
    const otherPrincipal = {
      ...principal,
      runtimeInstanceId: runtimeInstanceIdSchema.parse("runtime-other"),
    };
    const otherStream = streamCap
      .observe(
        { execution: started.execution },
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

    await wiredAgents.shutdown();
    await agents.shutdown();
    await open.return();
    await wired.sessions.shutdown();
    await host.sessions.shutdown();
  });

  it("attenuates delegated capabilities for agent runs and aborts the run when the parent grant is revoked", async () => {
    const root = await tempDir("works-agents-delegation-");
    const { models } = scriptedModels([{ hold: true }]);
    const execution = await startTestExecution({ models });
    const host = installedProcess(new MemoryArtifactStore(), execution, root);
    const agents = new ModuleAgents({
      authorization: host.modules.authorization,
      execution,
      models: { route: () => models.resolve("text").route },
    });
    const caps = agentCapabilities({ agents, modules: host.modules });

    const created = await host.library.create("Delegated Agent");
    const version = await host.release(created.id, "0.1.0", {
      capabilities: [],
    });
    const open = host.sessions.watch(created.id, version.contentId);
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
        "works.desktop.clipboard.read",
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

    // Non-delegable parent grant for works.desktop.clipboard.read@1
    await host.modules.authorization.grant({
      canDelegate: false,
      holder: { kind: "exact", principal: modulePrincipal },
      requestedBy: MODULE_HOST_PRINCIPAL,
      scope: moduleCapabilityScope({
        capability: "works.desktop.clipboard.read",
        constraintsDigest: "works.desktop.clipboard.read@1:read",
        version: 1,
      }),
    });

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

    // Refuses delegating from a non-delegable parent grant
    await expect(
      runCap.call(
        {
          delegateCapabilities: ["works.desktop.clipboard.read"],
          prompt: "Read clipboard",
          request: "req-non-delegable",
        },
        makeCtx("inv-non-delegable")
      )
    ).rejects.toMatchObject({ code: "unauthorized" });

    // Launches held run with attenuated child grant from delegableParent
    const started = (await runCap.call(
      {
        delegateCapabilities: ["works.desktop.notify"],
        prompt: "Wait for revocation",
        request: "req-delegated-live",
      },
      makeCtx("inv-delegated-live")
    )) as { execution: string };

    const activeChildGrants = (
      await host.modules.authorization.listGrants({
        action: MODULE_CAPABILITY_ACTION,
        state: "active",
      })
    ).filter((grant) => grant.parentIds.includes(delegableParent.id));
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

    await agents.shutdown();
    await open.return();
    await host.sessions.shutdown();
  });
});
