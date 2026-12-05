import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import {
  MODULE_HOST_PRINCIPAL,
  type ModuleCapabilityRequest,
  moduleCapabilityScope,
  moduleInstallationPrincipal,
  runtimeInstanceIdSchema,
} from "@foundry/modules";
import type { ModuleRuntimeIdentity } from "@foundry/modules/gateway";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ModuleAgents } from "~/main/ai/agents";
import {
  MAX_TOMBSTONES_PER_INSTALLATION,
  RequestCancellationTracker,
} from "~/main/ai/request-cancellation";
import { AGENT_CAPABILITIES, agentCapabilities } from "~/main/gateway/agents";
import { moduleInstallationId } from "~/main/modules/runtime/installation";
import { scriptedModels } from "../helpers/authoring-model";
import { startTestExecution } from "../helpers/execution";
import { installedProcess } from "../helpers/installed-programs";

async function tempDir(prefix: string) {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  onTestFinished(() =>
    rm(directory, { force: true, maxRetries: 5, recursive: true })
  );
  return directory;
}

describe("Governed agentic capabilities behavior and regressions", () => {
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

  it("cancels works.agents runs by request id before launch, during authority/launch wait, after launch, reports already-settled truthfully, and rejects invalid cancel inputs", async () => {
    const root = await tempDir("works-agents-cancel-request-");
    const { models } = scriptedModels([
      { text: "Isolated runtime reply." },
      { text: "Finished quickly." },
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

    // 3. Cancelling a request whose execution already completed returns already-settled
    const completedRun = await call<{ execution: string }>("run", {
      prompt: "Finish before cancel",
      request: "req-already-complete",
    });
    const completedStream = await host.invocations.dispatch({
      capabilities: manifestCapabilities,
      request: {
        alias: "stream",
        id: "cancel-stream-complete",
        input: { execution: completedRun.execution },
        kind: "invoke",
        mode: "stream",
      },
      runtime: runtimeA,
      signal: new AbortController().signal,
    });
    if (completedStream.mode !== "stream") {
      throw new Error("Expected stream dispatch result");
    }
    const completedEvents = await Array.fromAsync(completedStream.events);
    expect(completedEvents.at(-1)).toMatchObject({ status: "complete" });

    expect(
      await call("cancel", { request: "req-already-complete" }),
      "cancelling an already-completed execution reports already-settled"
    ).toEqual({
      execution: completedRun.execution,
      kind: "already-settled",
      status: "complete",
    });

    // 4. Cancel-by-request during authority acquisition blocks launch cleanly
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

    // 5. Cancel-by-request while execution.launch is in-flight cancels the newly launched run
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
    expect(
      await cancelDuringLaunch,
      "cancel during launch resolves to cancelled-execution once launched run settles"
    ).toMatchObject({
      execution: expect.any(String),
      kind: "cancelled-execution",
      status: "cancelled",
    });
    cancelLaunchSpy.mockRestore();
    launchSpy.mockRestore();

    // 6. Cancel-by-request after launch cancels the live execution, and repeating reports already-settled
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
      "repeated cancel-by-request after execution settled reports already-settled"
    ).toEqual({
      execution: live.execution,
      kind: "already-settled",
      status: "cancelled",
    });
  });

  it("bounds RequestCancellationTracker tombstones per installation via FIFO eviction without evicting in-flight starts", async () => {
    const tracker = new RequestCancellationTracker({
      maxTombstonesPerInstallation: 3,
    });
    const key = (installationId: string, request: string) => ({
      installationId,
      request,
      runtimeInstanceId: "rt-1",
    });

    const inFlightKey = key("inst-a", "req-active");
    const inFlight = tracker.beginStart(inFlightKey);
    const cancelInFlight = tracker.cancel(inFlightKey);
    expect(inFlight.signal.aborted).toBe(true);

    // Fill past the cap while req-active is still in-flight
    await tracker.cancel(key("inst-a", "req-1"));
    await tracker.cancel(key("inst-a", "req-2"));
    await tracker.cancel(key("inst-a", "req-3"));
    await tracker.cancel(key("inst-a", "req-4"));

    expect(
      tracker.isCancelled(inFlightKey),
      "in-flight tombstone is never evicted"
    ).toBe(true);
    expect(
      tracker.isCancelled(key("inst-a", "req-1")),
      "oldest inactive tombstone evicted FIFO"
    ).toBe(false);
    expect(
      tracker.isCancelled(key("inst-a", "req-2")),
      "second oldest inactive tombstone evicted FIFO"
    ).toBe(false);
    expect(tracker.isCancelled(key("inst-a", "req-3"))).toBe(true);
    expect(tracker.isCancelled(key("inst-a", "req-4"))).toBe(true);

    // Another installation has its own independent cap
    await tracker.cancel(key("inst-b", "req-b1"));
    expect(tracker.isCancelled(key("inst-b", "req-b1"))).toBe(true);
    expect(tracker.isCancelled(key("inst-a", "req-3"))).toBe(true);

    // Finishing the in-flight start allows overflow eviction to run on next cancel
    inFlight.finish();
    expect(await cancelInFlight).toBe(true);
    await tracker.cancel(key("inst-a", "req-5"));
    expect(tracker.isCancelled(inFlightKey)).toBe(false);
    expect(tracker.isCancelled(key("inst-a", "req-5"))).toBe(true);

    // Default cap constant bounds repeated bogus cancellations per installation
    const defaultTracker = new RequestCancellationTracker();
    for (
      let index = 0;
      index < MAX_TOMBSTONES_PER_INSTALLATION + 10;
      index += 1
    ) {
      await defaultTracker.cancel(key("inst-default", `bogus-${index}`));
    }
    expect(
      defaultTracker.isCancelled(key("inst-default", "bogus-0")),
      "oldest tombstone evicted past default cap"
    ).toBe(false);
    expect(
      defaultTracker.isCancelled(
        key("inst-default", `bogus-${MAX_TOMBSTONES_PER_INSTALLATION + 9}`)
      ),
      "newest tombstone retained"
    ).toBe(true);
  });
});
