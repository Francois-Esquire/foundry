import {
  type CommandBuildResult,
  type CommandSubmitRequest,
  createCommandStore,
  type ProposalBase,
} from "@foundry/agentic-kit/command";
import { createArtifactEntryClient } from "@foundry/agentic-kit/draft";
import { GatewayRelayError } from "@foundry/agentic-kit/view";
import { describe, expect, it } from "vitest";
import { createDeferred, createFakeGateway } from "./helpers/gateway";

const baseSnapshot: ProposalBase = {
  binding: "bind-1",
  contentId: "cnt-1",
  draftRevision: 1,
  savedDigest: "sha256:v1",
  scopeLabel: "Selection (42 chars)",
  token: "tok-1",
};

describe("CommandStore cancellation and concurrency regressions", () => {
  it("cancels sweeping run by request ID while starting and by execution ID while running", async () => {
    const fake = createFakeGateway();
    const store = createCommandStore<string>({ gateway: fake.client });

    const startGate = createDeferred<{
      execution: string;
      retried: boolean;
      status: "queued";
    }>();
    const startReached = createDeferred<void>();
    fake.queueAgentRun((_input, signal) => {
      startReached.resolve();
      signal?.addEventListener("abort", () => {
        startGate.reject(new GatewayRelayError("cancelled", "Aborted"));
      });
      return startGate.promise;
    });

    const firstRun = store.submit({
      base: baseSnapshot,
      buildProposal: (text) => ({ kind: "proposal", proposal: text }),
      prompt: "Long audit",
      transport: {
        input: { prompt: "Long audit", request: "req-before-exec" },
        kind: "sweeping",
      },
    });

    await startReached.promise;
    await store.cancel();
    await firstRun;

    expect(
      fake.agentCancels[0],
      "cancelled by request ID before execution"
    ).toEqual({
      request: "req-before-exec",
    });
    expect(store.getSnapshot().status, "failed/cancelled after stop").toBe(
      "failed"
    );

    fake.queueAgentRun(() => ({
      execution: "exec-live-2",
      retried: false,
      status: "running",
    }));
    const liveStream = fake.queueAgentStream("exec-live-2");
    const executionReady = createDeferred<void>();
    const unsubscribe = store.subscribe(() => {
      if (store.getSnapshot().execution === "exec-live-2") {
        executionReady.resolve();
      }
    });

    const secondRun = store.submit({
      base: baseSnapshot,
      buildProposal: (text) => ({ kind: "proposal", proposal: text }),
      prompt: "Long rewrite",
      transport: {
        input: { prompt: "Long rewrite", request: "req-live-2" },
        kind: "sweeping",
      },
    });

    liveStream.push({
      delta: "Working...",
      execution: "exec-live-2",
      kind: "delta",
    });
    await executionReady.promise;
    unsubscribe();
    await store.cancel();
    await secondRun;

    expect(
      fake.agentCancels[1],
      "cancelled by execution ID while running"
    ).toEqual({
      execution: "exec-live-2",
    });
  });

  it("fences companion creates across runs and cancels active runs on discard and dispose", async () => {
    const fake = createFakeGateway();
    const artifacts = createArtifactEntryClient(fake.client);
    const store = createCommandStore<string>({
      artifacts,
      gateway: fake.client,
    });

    const slowCreate = createDeferred<{
      artifactId: string;
      binding: null;
      bytes: number;
      contentId: string;
      digest: string;
      evidence: "recorded";
      mode: "write";
      path: string;
      retried: boolean;
      updatedAt: string;
    }>();
    fake.handlers.create = () => slowCreate.promise;

    const firstStream = fake.queueAiStream();
    const firstCmd = store.submit({
      base: baseSnapshot,
      buildProposal: () => ({
        answer: "Summary ready",
        companions: [
          { content: "Old", mime: "text/markdown", name: "Old Notes" },
        ],
        kind: "answer",
      }),
      prompt: "First answer",
      transport: { input: { prompt: "First" }, kind: "inline" },
    });
    firstStream.push({ text: "ok", type: "finish" });
    firstStream.complete();
    await firstCmd;

    const oldCompanionReq = store.getSnapshot().companions[0]?.request ?? "";
    const inFlightCreate = store.createCompanion(oldCompanionReq);
    store.updateCompanion(oldCompanionReq, { name: "Blocked Rename" });
    expect(store.getSnapshot().companions[0]?.name).toBe("Old Notes");

    const secondStream = fake.queueAiStream();
    const secondCmd = store.submit({
      base: baseSnapshot,
      buildProposal: () => ({
        answer: "New summary",
        companions: [
          { content: "New", mime: "text/markdown", name: "New Notes" },
        ],
        kind: "answer",
      }),
      prompt: "Second answer",
      transport: { input: { prompt: "Second" }, kind: "inline" },
    });
    secondStream.push({ text: "ok", type: "finish" });
    secondStream.complete();
    await secondCmd;

    slowCreate.resolve({
      artifactId: "art-old",
      binding: null,
      bytes: 3,
      contentId: "cnt-old",
      digest: "d-old",
      evidence: "recorded",
      mode: "write",
      path: "old-notes.md",
      retried: false,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(await inFlightCreate, "stale companion create dropped").toBeNull();
    expect(store.getSnapshot().companions[0]?.status).toBe("pending");
    expect(store.getSnapshot().companions[0]?.name).toBe("New Notes");
    store.discard();

    const discardGate = createDeferred<{
      execution: string;
      retried: boolean;
      status: "queued";
    }>();
    const discardStarted = createDeferred<void>();
    fake.queueAgentRun((_input, signal) => {
      discardStarted.resolve();
      signal?.addEventListener("abort", () => {
        discardGate.reject(new GatewayRelayError("cancelled", "Aborted"));
      });
      return discardGate.promise;
    });
    const discardRun = store.submit({
      base: baseSnapshot,
      buildProposal: () => ({ kind: "proposal", proposal: "ok" }),
      prompt: "Run to discard",
      transport: {
        input: { prompt: "Run to discard", request: "req-discard" },
        kind: "sweeping",
      },
    });
    await discardStarted.promise;
    store.discard();
    await discardRun;
    expect(fake.agentCancels[0]).toEqual({ request: "req-discard" });

    let notifications = 0;
    const disposeReady = createDeferred<void>();
    const unsub = store.subscribe(() => {
      notifications += 1;
      if (store.getSnapshot().execution === "exec-dispose") {
        disposeReady.resolve();
      }
    });
    fake.queueAgentRun(() => ({
      execution: "exec-dispose",
      retried: false,
      status: "running",
    }));
    fake.queueAgentStream("exec-dispose");
    const disposeRun = store.submit({
      base: baseSnapshot,
      buildProposal: () => ({ kind: "proposal", proposal: "ok" }),
      prompt: "Run to dispose",
      transport: {
        input: { prompt: "Run to dispose", request: "req-dispose" },
        kind: "sweeping",
      },
    });
    await disposeReady.promise;
    store.dispose();
    await disposeRun;
    expect(fake.agentCancels[1]).toEqual({ execution: "exec-dispose" });

    const countAfterDispose = notifications;
    const postDisposeStream = fake.queueAiStream();
    const postDisposeRun = store.submit({
      base: baseSnapshot,
      buildProposal: () => ({ kind: "proposal", proposal: "alive" }),
      prompt: "After dispose",
      transport: { input: { prompt: "After dispose" }, kind: "inline" },
    });
    postDisposeStream.push({ text: "ok", type: "finish" });
    postDisposeStream.complete();
    await postDisposeRun;
    expect(notifications).toBeGreaterThan(countAfterDispose);
    unsub();
  });

  it("ignores stale deferred rerun builder resolution and rejection after discard and new submit", async () => {
    const fake = createFakeGateway();
    const store = createCommandStore<string>({ gateway: fake.client });

    const deferredResolve =
      createDeferred<CommandSubmitRequest<string> | null>();
    const staleRerun = store.rerun(() => deferredResolve.promise);

    store.discard();

    const newerStream = fake.queueAiStream();
    const newerSubmit = store.submit({
      base: baseSnapshot,
      buildProposal: (text) => ({ kind: "proposal", proposal: text }),
      prompt: "Newer command",
      transport: { input: { prompt: "Newer command" }, kind: "inline" },
    });

    deferredResolve.resolve({
      base: baseSnapshot,
      buildProposal: (text) => ({ kind: "proposal", proposal: text }),
      prompt: "Stale rerun command",
      transport: { input: { prompt: "Stale rerun command" }, kind: "inline" },
    });
    await staleRerun;

    expect(
      store.getSnapshot().prompt,
      "stale rerun resolution never overwrites newer submit"
    ).toBe("Newer command");
    expect(fake.aiInputs.length, "stale rerun never starts a stream").toBe(1);

    newerStream.push({ text: "Newer output", type: "finish" });
    newerStream.complete();
    await newerSubmit;
    expect(store.getSnapshot().status).toBe("proposed");
    expect(store.getSnapshot().proposal).toBe("Newer output");

    const deferredReject =
      createDeferred<CommandSubmitRequest<string> | null>();
    const failingRerun = store.rerun(() => deferredReject.promise);

    const directNewerStream = fake.queueAiStream();
    const directNewer = store.submit({
      base: baseSnapshot,
      buildProposal: (text) => ({ kind: "proposal", proposal: text }),
      prompt: "Supersedes rerun directly",
      transport: {
        input: { prompt: "Supersedes rerun directly" },
        kind: "inline",
      },
    });

    deferredReject.reject(new Error("Stale builder exploded"));
    await failingRerun;

    expect(
      store.getSnapshot().status,
      "stale rerun rejection never fails newer command"
    ).not.toBe("failed");

    directNewerStream.push({ text: "Survived", type: "finish" });
    directNewerStream.complete();
    await directNewer;
    expect(store.getSnapshot().status).toBe("proposed");
    expect(store.getSnapshot().proposal).toBe("Survived");
  });

  it("prevents cancelled run from transitioning to proposed or invalid-proposal when deferred buildProposal settles", async () => {
    const fake = createFakeGateway();
    const store = createCommandStore<string>({ gateway: fake.client });

    const validationGate = createDeferred<CommandBuildResult<string>>();
    const validatingReached = createDeferred<void>();
    const unsub = store.subscribe(() => {
      if (store.getSnapshot().phase === "validating") {
        validatingReached.resolve();
      }
    });

    const stream1 = fake.queueAiStream();
    const run1 = store.submit({
      base: baseSnapshot,
      buildProposal: () => validationGate.promise,
      prompt: "Slow validation",
      transport: { input: { prompt: "Slow validation" }, kind: "inline" },
    });

    stream1.push({ text: "Draft edits", type: "finish" });
    stream1.complete();
    await validatingReached.promise;
    unsub();

    await store.cancel();
    expect(
      store.getSnapshot().status,
      "cancel during validating settles immediately to failed"
    ).toBe("failed");
    expect(store.getSnapshot().error?.code).toBe("cancelled");

    validationGate.resolve({ kind: "proposal", proposal: "Must not publish" });
    await run1;

    expect(
      store.getSnapshot().status,
      "late buildProposal resolution never transitions cancelled run to proposed"
    ).toBe("failed");
    expect(store.getSnapshot().proposal).toBeNull();
    expect(store.getSnapshot().error?.code).toBe("cancelled");

    const rejectGate = createDeferred<CommandBuildResult<string>>();
    const validating2Reached = createDeferred<void>();
    const unsub2 = store.subscribe(() => {
      if (store.getSnapshot().phase === "validating") {
        validating2Reached.resolve();
      }
    });

    const stream2 = fake.queueAiStream();
    const run2 = store.submit({
      base: baseSnapshot,
      buildProposal: () => rejectGate.promise,
      prompt: "Slow rejecting validation",
      transport: {
        input: { prompt: "Slow rejecting validation" },
        kind: "inline",
      },
    });

    stream2.push({ text: "Draft edits", type: "finish" });
    stream2.complete();
    await validating2Reached.promise;
    unsub2();

    await store.cancel();
    rejectGate.reject(new Error("Validation boom"));
    await run2;

    expect(store.getSnapshot().status).toBe("failed");
    expect(
      store.getSnapshot().error?.code,
      "late buildProposal rejection never overwrites cancelled error"
    ).toBe("cancelled");
  });
  it("preserves unexpected builder errors and keeps declared validation failures distinct", async () => {
    const fake = createFakeGateway();
    const store = createCommandStore<string>({ gateway: fake.client });
    const cause = new Error("Gateway unavailable", {
      cause: new Error("Offline"),
    });
    const request: CommandSubmitRequest<string> = {
      base: baseSnapshot,
      buildProposal: () => {
        throw cause;
      },
      prompt: "Rewrite",
      transport: { input: { prompt: "Rewrite" }, kind: "inline" },
    };
    const stream = fake.queueAiStream();
    stream.push({ text: "result", type: "finish" });
    stream.complete();
    await store.submit(request);
    expect(store.getSnapshot().error).toMatchObject({
      cause,
      code: "proposal-failed",
    });
    expect(store.getSnapshot().error?.cause).toBe(cause);
    await store.rerun(() => {
      throw cause;
    });
    expect(store.getSnapshot().error).toMatchObject({
      cause,
      code: "preparation-failed",
    });
    const invalid = fake.queueAiStream();
    invalid.push({ text: "invalid", type: "finish" });
    invalid.complete();
    await store.submit({
      ...request,
      buildProposal: () => ({
        code: "invalid-proposal",
        kind: "failed",
        message: "Invalid edit",
      }),
    });
    expect(store.getSnapshot().error?.code).toBe("invalid-proposal");
  });
});
