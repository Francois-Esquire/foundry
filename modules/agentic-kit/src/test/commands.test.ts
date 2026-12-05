import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type CompanionArtifactDraft,
  createCommandStore,
  type ProposalBase,
  parseEditScript,
} from "../command/index";
import {
  answered,
  createArtifactEntryClient,
  dirty,
  edit,
  keepMine,
  observed,
  opened,
  reloaded,
  safeRelativePath,
  takeTheirs,
} from "../draft/index";
import { GatewayRelayError } from "../view/gateway";
import { createDeferred, createFakeGateway } from "./helpers/gateway";

const sampleEditSchema = z.strictObject({
  block: z.string().min(1),
  op: z.literal("replace"),
  text: z.string(),
});

type SampleEdit = z.infer<typeof sampleEditSchema>;

const baseSnapshot: ProposalBase = {
  binding: "bind-1",
  contentId: "cnt-1",
  draftRevision: 1,
  savedDigest: "sha256:v1",
  scopeLabel: "Selection (42 chars)",
  token: "tok-1",
};

describe("command lifecycle, strict script parser, draft, and artifact client", () => {
  it("sweeps inline stream, sweeping agent run, companion artifacts, and acceptance", async () => {
    const fake = createFakeGateway();
    const artifacts = createArtifactEntryClient(fake.client);
    const store = createCommandStore<readonly SampleEdit[]>({
      artifacts,
      gateway: fake.client,
    });

    // 1. Inline stream -> proposed -> accept
    const aiStream = fake.queueAiStream();
    const accepted: Array<readonly SampleEdit[]> = [];
    const inlineDone = store.submit({
      base: baseSnapshot,
      buildProposal(text) {
        const parsed = parseEditScript(text, sampleEditSchema);
        return {
          kind: "proposal",
          narration: parsed.narration,
          proposal: parsed.edits,
          rejectedLines: parsed.rejectedLines,
        };
      },
      onAccept(proposal) {
        accepted.push(proposal);
      },
      prompt: "Tighten the opening paragraph",
      transport: {
        input: { prompt: "Tighten the opening paragraph" },
        kind: "inline",
      },
    });

    expect(store.getSnapshot().status, "starting inline").toBe("starting");
    expect(store.isBusyOrUndecided(), "busy during starting").toBe(true);

    aiStream.push({
      text: "Reviewing opening paragraph...\n",
      type: "delta",
    });
    aiStream.push({
      text: '{"op":"replace","block":"b1","text":"Crisp opening."}\n',
      type: "delta",
    });
    aiStream.push({
      text: '{"op":"replace","block":"b1","extra":true}\n',
      type: "delta",
    });
    aiStream.push({
      finishReason: "stop",
      model: "claude-sonnet",
      provider: "anthropic",
      text: "",
      type: "finish",
      usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
    });
    aiStream.complete();
    await inlineDone;

    const afterInline = store.getSnapshot();
    expect(afterInline.status, "inline proposed").toBe("proposed");
    expect(afterInline.phase, "inline phase ready").toBe("ready");
    expect(afterInline.narration, "narration captured").toEqual([
      "Reviewing opening paragraph...",
    ]);
    expect(afterInline.proposal, "valid edit parsed").toEqual([
      { block: "b1", op: "replace", text: "Crisp opening." },
    ]);
    expect(
      afterInline.rejectedLines.length,
      "strict schema rejects extra key"
    ).toBe(1);
    expect(afterInline.usage?.totalTokens, "usage captured").toBe(140);
    expect(store.isBusyOrUndecided(), "undecided proposal is dirty").toBe(true);

    const didAccept = await store.accept();
    expect(didAccept, "accept succeeded").toBe(true);
    expect(accepted.length, "onAccept invoked").toBe(1);
    expect(store.getSnapshot().status, "returns to idle after accept").toBe(
      "idle"
    );
    expect(store.isBusyOrUndecided(), "idle is clean").toBe(false);

    // 2. Sweeping agent run -> queued -> step -> streaming -> complete -> companion create & retry
    fake.queueAgentRun(() => ({
      execution: "exec-sweep-1",
      retried: false,
      status: "queued",
    }));
    const agentStream = fake.queueAgentStream("exec-sweep-1");

    const companionDraft: CompanionArtifactDraft = {
      content: "# Summary\nAll numbers verified.",
      mime: "text/markdown",
      name: "Q4 / Audit Report!",
    };

    const sweepDone = store.submit({
      base: { ...baseSnapshot, scopeLabel: "Whole document" },
      buildProposal(text) {
        const parsed = parseEditScript(text, sampleEditSchema);
        return {
          companions: [companionDraft],
          kind: "proposal",
          narration: parsed.narration,
          proposal: parsed.edits,
          rejectedLines: parsed.rejectedLines,
        };
      },
      prompt: "Audit document and write summary",
      transport: {
        input: { prompt: "Audit document and write summary" },
        kind: "sweeping",
      },
    });

    agentStream.push({
      execution: "exec-sweep-1",
      kind: "status",
      status: "queued",
    });
    agentStream.push({
      execution: "exec-sweep-1",
      kind: "step",
      step: 1,
      toolName: "analyze",
    });
    agentStream.push({
      delta: "Auditing sections\n",
      execution: "exec-sweep-1",
      kind: "delta",
    });
    agentStream.push({
      delta: '{"op":"replace","block":"b2","text":"Verified."}\n',
      execution: "exec-sweep-1",
      kind: "delta",
    });
    agentStream.push({
      execution: "exec-sweep-1",
      kind: "status",
      model: "gpt-5",
      provider: "openai",
      status: "complete",
      usage: { inputTokens: 300, outputTokens: 120, totalTokens: 420 },
    });
    agentStream.complete();
    await sweepDone;

    const afterSweep = store.getSnapshot();
    expect(afterSweep.status, "sweeping proposed").toBe("proposed");
    expect(afterSweep.steps, "step recorded").toEqual([
      { step: 1, toolName: "analyze" },
    ]);
    expect(afterSweep.companions[0]?.path, "safe generated path").toBe(
      "q4-audit-report.md"
    );

    // Rename companion updates safe relative path
    store.updateCompanion(0, { name: "../Executive Summary" });
    expect(store.getSnapshot().companions[0]?.path, "traversal stripped").toBe(
      "executive-summary.md"
    );

    // First companion create fails transiently -> status uncertain/failed; retry reuses SAME request ID!
    const retainedRequest = store.getSnapshot().companions[0]?.request;
    const originalCreate = fake.handlers.create;
    let failOnce = true;
    fake.handlers.create = (input) => {
      if (failOnce) {
        failOnce = false;
        throw new GatewayRelayError("transport-closed", "Lost connection");
      }
      return originalCreate?.(input) as never;
    };

    const firstAttempt = await store.createCompanion(0);
    expect(firstAttempt?.status, "transient failure marks uncertain").toBe(
      "uncertain"
    );
    const secondAttempt = await store.createCompanion(0);
    expect(secondAttempt?.status, "retry succeeds").toBe("created");
    expect(secondAttempt?.artifactId, "created artifact id").toBe("art-1");

    const createCalls = fake.artifactCalls.filter((c) => c.alias === "create");
    expect(createCalls.length, "two create calls made").toBe(2);
    const [firstCall, secondCall] = createCalls;
    expect(
      (firstCall?.input as { request: string } | undefined)?.request,
      "first create used retained request"
    ).toBe(retainedRequest);
    expect(
      (secondCall?.input as { request: string } | undefined)?.request,
      "retry reused exact same request ID"
    ).toBe(retainedRequest);
  });

  it("cancels sweeping run by request ID while starting and by execution ID while running", async () => {
    const fake = createFakeGateway();
    const store = createCommandStore<string>({ gateway: fake.client });

    // Stop while starting (runAgent still pending -> cancels by { request })
    const startGate = createDeferred<{
      execution: string;
      retried: boolean;
      status: "queued";
    }>();
    fake.queueAgentRun((_input, signal) => {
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

    await Promise.resolve();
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

    // Stop while running (execution known -> cancels by { execution })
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

  it("handles error codes, non-terminal stream close, stale base, read-only refusal, and fenced JSON", async () => {
    const fake = createFakeGateway();
    const store = createCommandStore<readonly SampleEdit[]>({
      gateway: fake.client,
    });

    // 1. Friendly error messages: unauthorized, capacity-exceeded, provider-failure
    for (const [code, expectedMessage] of [
      ["unauthorized", "Works didn't allow this capability"],
      [
        "capacity-exceeded",
        "Request exceeded this module's approved token budget",
      ],
      ["provider-failure", "No host AI model is configured in Works Settings"],
    ] as const) {
      const stream = fake.queueAiStream();
      const done = store.submit({
        base: baseSnapshot,
        buildProposal: () => ({ kind: "proposal", proposal: [] }),
        prompt: "Test error",
        transport: { input: { prompt: "Test error" }, kind: "inline" },
      });
      stream.error(code);
      await done;
      expect(
        store.getSnapshot().error?.message,
        `error message for ${code}`
      ).toBe(expectedMessage);
      store.discard();
    }

    // 2. Non-terminal sweeping stream close must NOT produce a proposal
    fake.queueAgentRun(() => ({
      execution: "exec-drop",
      retried: false,
      status: "running",
    }));
    const droppedStream = fake.queueAgentStream("exec-drop");
    const droppedRun = store.submit({
      base: baseSnapshot,
      buildProposal: () => ({ kind: "proposal", proposal: [] }),
      prompt: "Drop mid-stream",
      transport: { input: { prompt: "Drop mid-stream" }, kind: "sweeping" },
    });
    droppedStream.push({
      delta: '{"op":"replace","block":"b1","text":"Partial"}',
      execution: "exec-drop",
      kind: "delta",
    });
    droppedStream.complete();
    await droppedRun;
    expect(store.getSnapshot().status, "non-terminal close fails").toBe(
      "failed"
    );
    expect(store.getSnapshot().proposal, "no proposal on drop").toBeNull();
    store.discard();

    // 3. Stale base invalidation (both mid-run and post-proposal)
    const staleStream = fake.queueAiStream();
    const staleRun = store.submit({
      base: baseSnapshot,
      buildProposal: () => ({
        kind: "proposal",
        proposal: [{ block: "b1", op: "replace", text: "New" }],
      }),
      prompt: "Edit while user types",
      transport: { input: { prompt: "Edit" }, kind: "inline" },
    });
    store.markStaleIfChanged({
      binding: "bind-1",
      contentId: "cnt-1",
      draftRevision: 2,
      savedDigest: "sha256:v1",
    });
    staleStream.push({ text: "done", type: "finish" });
    staleStream.complete();
    await staleRun;
    expect(
      store.getSnapshot().status,
      "mid-run mutation marks proposal stale"
    ).toBe("stale");
    expect(await store.accept(), "cannot accept stale proposal").toBe(false);
    store.discard();

    // 4. Read-only refusal for Draft edits, while read-only answer + companion succeeds
    const roEditStream = fake.queueAiStream();
    const roEdit = store.submit({
      base: baseSnapshot,
      buildProposal: () => ({
        kind: "proposal",
        proposal: [{ block: "b1", op: "replace", text: "Blocked" }],
      }),
      prompt: "Edit read-only file",
      readOnly: true,
      transport: { input: { prompt: "Edit" }, kind: "inline" },
    });
    roEditStream.push({ text: "ok", type: "finish" });
    roEditStream.complete();
    await roEdit;
    expect(store.getSnapshot().status, "read-only draft edit refused").toBe(
      "failed"
    );
    expect(store.getSnapshot().error?.code, "read-only error code").toBe(
      "read-only"
    );
    store.discard();

    const roAnswerStream = fake.queueAiStream();
    const roAnswer = store.submit({
      base: baseSnapshot,
      buildProposal: () => ({
        answer: "Revenue grew 18% YoY.",
        companions: [
          { content: "# Report", mime: "text/markdown", name: "Audit" },
        ],
        kind: "answer",
      }),
      prompt: "Explain revenue trend",
      readOnly: true,
      transport: { input: { prompt: "Explain" }, kind: "inline" },
    });
    roAnswerStream.push({ text: "Revenue grew 18% YoY.", type: "finish" });
    roAnswerStream.complete();
    await roAnswer;
    expect(store.getSnapshot().status, "read-only answer succeeds").toBe(
      "answer"
    );
    expect(store.getSnapshot().companions.length, "companion preserved").toBe(
      1
    );

    // 5. Strict script parser: fenced JSON object & array + invalid JSON resilience
    const fencedArray = parseEditScript(
      '```json\n[{"op":"replace","block":"b1","text":"A"},{"op":"replace","block":"b2","text":"B"}]\n```',
      sampleEditSchema
    );
    expect(fencedArray.mode).toBe("fenced-json");
    expect(fencedArray.edits.length).toBe(2);

    const fencedObject = parseEditScript(
      '```json\n{"op":"replace","block":"b1","text":"Single"}\n```',
      sampleEditSchema
    );
    expect(fencedObject.edits).toEqual([
      { block: "b1", op: "replace", text: "Single" },
    ]);

    const brokenNdjson = parseEditScript(
      'Note: starting\n{not-json\n{"op":"replace","block":"b1","text":"Good"}',
      sampleEditSchema
    );
    expect(brokenNdjson.narration).toEqual(["Note: starting"]);
    expect(brokenNdjson.edits.length).toBe(1);
    expect(brokenNdjson.rejectedLines.length).toBe(1);
  });

  it("covers Draft contentId fences and ArtifactEntryClient chunked read, save, list, and watch", async () => {
    // Draft with contentId preserved across saved & conflict
    let draft = opened({ contentId: "c1", digest: "d1" }, "hello");
    expect(dirty(draft)).toBe(false);
    draft = edit(draft, "hello world");
    expect(dirty(draft)).toBe(true);

    // Conflict carries new contentId c2
    draft = answered(draft, "hello world", {
      current: { contentId: "c2", digest: "d2", text: "remote text" },
      kind: "conflict",
    });
    expect(draft.conflict, "conflict stores contentId").toEqual({
      contentId: "c2",
      digest: "d2",
      text: "remote text",
    });

    const kept = keepMine(draft);
    expect(kept.base, "keepMine updates contentId & digest").toEqual({
      contentId: "c2",
      digest: "d2",
    });
    expect(kept.text, "keepMine preserves local edits").toBe("hello world");

    const taken = takeTheirs(draft);
    expect(taken.base, "takeTheirs updates contentId & digest").toEqual({
      contentId: "c2",
      digest: "d2",
    });
    expect(taken.text, "takeTheirs adopts remote text").toBe("remote text");

    // Observed + reloaded
    const obs = observed(taken, {
      contentId: "c3",
      entry: { digest: "d3" },
      kind: "change",
    });
    expect(obs.reload, "clean draft requests reload").toEqual({
      contentId: "c3",
      digest: "d3",
    });
    const rel = reloaded(obs.draft, { contentId: "c3", digest: "d3" }, "v3");
    expect(rel.text).toBe("v3");

    // ArtifactEntryClient: chunked read with mid-read digest mutation restart
    const fake = createFakeGateway();
    let readCallCount = 0;
    const v1 = new TextEncoder().encode("ABCD");
    const v2 = new TextEncoder().encode("WXYZ");
    const toB64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

    fake.handlers.read = (raw) => {
      const { offset } = raw as { offset: number };
      readCallCount += 1;
      if (readCallCount === 1) {
        return {
          bytes: 4,
          data: toB64(v1.slice(0, 2)),
          digest: "d1",
          mime: "text/markdown",
          next: 2,
          offset: 0,
        };
      }
      if (readCallCount === 2) {
        // Digest changed mid-read -> forces restart!
        return {
          bytes: 4,
          data: toB64(v2.slice(2, 4)),
          digest: "d2",
          mime: "text/markdown",
          next: null,
          offset: 2,
        };
      }
      const slice = offset === 0 ? v2.slice(0, 2) : v2.slice(2, 4);
      return {
        bytes: 4,
        data: toB64(slice),
        digest: "d2",
        mime: "text/markdown",
        next: offset === 0 ? 2 : null,
        offset,
      };
    };

    fake.handlers.save = () => ({
      contentId: "c2",
      digest: "d3",
      evidence: "recovery-required",
      kind: "saved",
    });

    fake.handlers.files = () => ({
      items: [
        {
          artifactId: "a1",
          contentId: "c1",
          entry: {
            bytes: 10,
            digest: "d1",
            mime: "text/markdown",
            path: "a.md",
          },
          name: "Doc A",
          type: "text/markdown",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      next: "cursor-2",
    });

    const artifacts = createArtifactEntryClient(fake.client);
    const readResult = await artifacts.readAll({ binding: "b1" });
    expect(readResult.text, "restarted read succeeds with v2").toBe("WXYZ");
    expect(readResult.digest).toBe("d2");

    const saveAns = await artifacts.save({
      expectedContentId: "c1",
      expectedDigest: "d2",
      request: "save-req-1",
      retry: true,
      target: { binding: "b1" },
      text: "WXYZ!",
    });
    expect(saveAns, "recovery-required preserved on save").toMatchObject({
      contentId: "c2",
      digest: "d3",
      evidence: "recovery-required",
      kind: "saved",
    });

    const page = await artifacts.list();
    expect(page.items.length).toBe(1);
    expect(page.next).toBe("cursor-2");

    // Watch with transient reconnect (injectable delay) -> terminal unauthorized stops loop
    const s1 = fake.queueWatchStream();
    const s2 = fake.queueWatchStream();
    const seenEvents: unknown[] = [];
    const watchCtrl = new AbortController();
    let delayCalls = 0;

    const watchDone = artifacts.watch(
      { binding: "b1" },
      { contentId: "c1", digest: "d1" },
      (ev) => seenEvents.push(ev),
      {
        async reconnectDelay() {
          delayCalls += 1;
        },
        signal: watchCtrl.signal,
      }
    );

    s1.push({ contentId: "c2", entry: { digest: "d2" }, kind: "change" });
    s1.error("transport-closed", "dropped");
    s2.error("unauthorized", "revoked");
    await watchDone;

    expect(delayCalls, "reconnected once using injectable delay").toBe(1);
    expect(
      seenEvents,
      "watch delivered change, transient error, terminal error"
    ).toEqual([
      { contentId: "c2", entry: { digest: "d2" }, kind: "change" },
      {
        code: "transport-closed",
        kind: "unavailable",
        message: "Live updates are disconnected. Reconnecting…",
        terminal: false,
      },
      {
        code: "unauthorized",
        kind: "unavailable",
        message: "Live updates are unavailable: access was denied.",
        terminal: true,
      },
    ]);

    expect(safeRelativePath("My / Weird..File.md", "text/markdown")).toBe(
      "my-weird-file.md"
    );
  });

  it("enforces strict fenced JSON, inline finish requirement, retry/rerun request IDs, and pre-run fail", async () => {
    const truncated = parseEditScript(
      '```json\n[\n{"op":"replace","block":"b1","text":"Partial"}',
      sampleEditSchema
    );
    expect(truncated.mode, "truncated fence stays fenced-json").toBe(
      "fenced-json"
    );
    expect(truncated.invalidFencedJson, "truncated fence flagged invalid").toBe(
      true
    );
    expect(truncated.edits, "truncated fence accepts zero edits").toEqual([]);
    expect(truncated.narration, "truncated fence has no narration").toEqual([]);
    expect(
      truncated.rejectedLines.length,
      "truncated fence records rejection"
    ).toBeGreaterThan(0);

    const partialInvalidFence = parseEditScript(
      '```json\n[{"op":"replace","block":"b1","text":"Ok"},{"op":"replace","block":"b2","bad":1}]\n```',
      sampleEditSchema
    );
    expect(
      partialInvalidFence.invalidFencedJson,
      "schema failure in fenced array invalidates whole envelope"
    ).toBe(true);
    expect(
      partialInvalidFence.edits,
      "zero edits accepted when fenced array fails schema"
    ).toEqual([]);
    expect(partialInvalidFence.rejectedLines.length).toBe(1);

    const fake = createFakeGateway();
    const store = createCommandStore<readonly SampleEdit[]>({
      gateway: fake.client,
    });

    const eofInline = fake.queueAiStream();
    const inlineRun = store.submit({
      base: baseSnapshot,
      buildProposal: (text) => ({
        kind: "proposal",
        proposal: parseEditScript(text, sampleEditSchema).edits,
      }),
      prompt: "Drop inline before finish",
      transport: { input: { prompt: "Drop inline" }, kind: "inline" },
    });
    eofInline.push({
      text: '{"op":"replace","block":"b1","text":"Partial"}\n',
      type: "delta",
    });
    eofInline.complete();
    await inlineRun;

    expect(store.getSnapshot().status, "inline EOF without finish fails").toBe(
      "failed"
    );
    expect(
      store.getSnapshot().error?.code,
      "inline EOF yields transport-closed"
    ).toBe("transport-closed");
    expect(
      store.getSnapshot().proposal,
      "no proposal on inline EOF"
    ).toBeNull();
    store.discard();

    fake.queueAgentRun(() => ({
      execution: "exec-r1",
      retried: false,
      status: "running",
    }));
    const s1 = fake.queueAgentStream("exec-r1");
    const firstSweep = store.submit({
      base: baseSnapshot,
      buildProposal: (text) => ({
        kind: "proposal",
        proposal: parseEditScript(text, sampleEditSchema).edits,
      }),
      prompt: "Audit with retry",
      transport: { input: { prompt: "Audit with retry" }, kind: "sweeping" },
    });
    const allocatedRequest = store.getSnapshot().request;
    expect(allocatedRequest, "request allocated on submit").toBeTruthy();
    s1.error("transport-closed", "Disconnected");
    await firstSweep;

    expect(store.getSnapshot().status).toBe("failed");
    expect(store.getSnapshot().request, "failed run retains request ID").toBe(
      allocatedRequest
    );

    fake.queueAgentRun(() => ({
      execution: "exec-r1",
      retried: true,
      status: "running",
    }));
    const s2 = fake.queueAgentStream("exec-r1");
    const retryRun = store.retry();
    s2.push({
      delta: '{"op":"replace","block":"b1","text":"Recovered"}\n',
      execution: "exec-r1",
      kind: "delta",
    });
    s2.push({ execution: "exec-r1", kind: "status", status: "complete" });
    s2.complete();
    await retryRun;

    expect(fake.agentRuns[0]?.request, "first run used allocated request").toBe(
      allocatedRequest
    );
    expect(
      fake.agentRuns[1]?.request,
      "retry reused exact retained request ID"
    ).toBe(allocatedRequest);
    expect(store.getSnapshot().status).toBe("proposed");

    store.markStale("Workbook reloaded from disk");
    expect(store.getSnapshot().status).toBe("stale");
    expect(store.getSnapshot().error?.message).toBe(
      "Workbook reloaded from disk"
    );

    fake.queueAgentRun(() => ({
      execution: "exec-fresh",
      retried: false,
      status: "running",
    }));
    const s3 = fake.queueAgentStream("exec-fresh");
    const freshBase: ProposalBase = { ...baseSnapshot, draftRevision: 9 };
    const rerunDone = store.rerun(() => ({
      base: freshBase,
      buildProposal: (text) => ({
        kind: "proposal",
        proposal: parseEditScript(text, sampleEditSchema).edits,
      }),
      prompt: "Audit with retry",
      transport: {
        input: {
          prompt: "Audit with retry (fresh)",
          request: allocatedRequest ?? undefined,
        },
        kind: "sweeping",
      },
    }));
    s3.push({
      delta: '{"op":"replace","block":"b1","text":"Fresh"}\n',
      execution: "exec-fresh",
      kind: "delta",
    });
    s3.push({ execution: "exec-fresh", kind: "status", status: "complete" });
    s3.complete();
    await rerunDone;

    expect(
      fake.agentRuns[2]?.request,
      "rerun allocated brand new request ID"
    ).not.toBe(allocatedRequest);
    expect(store.getSnapshot().base?.draftRevision).toBe(9);

    store.fail("too-large", "Workbook exceeds size limit", {
      prompt: "Huge edit",
    });
    expect(store.getSnapshot().status).toBe("failed");
    expect(
      store.getSnapshot().request,
      "pre-run fail has null request"
    ).toBeNull();
    expect(store.getSnapshot().error).toEqual({
      code: "too-large",
      message: "Workbook exceeds size limit",
    });
    const runCountBefore = fake.agentRuns.length;
    await store.retry();
    expect(
      fake.agentRuns.length,
      "retry after pre-run fail never replays prior command"
    ).toBe(runCountBefore);
  });

  it("fences companion creates across generations, locks names, cancels on discard/dispose, and deepens accept/bound reads", async () => {
    const fake = createFakeGateway();
    const artifacts = createArtifactEntryClient(fake.client);
    const store = createCommandStore<readonly SampleEdit[]>({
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

    const firstAnswerStream = fake.queueAiStream();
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
    firstAnswerStream.push({ text: "ok", type: "finish" });
    firstAnswerStream.complete();
    await firstCmd;

    expect(
      store.isBusyOrUndecided(),
      "answer with pending companion is undecided"
    ).toBe(true);

    const oldCompanionReq = store.getSnapshot().companions[0]?.request ?? "";
    const inFlightCreate = store.createCompanion(oldCompanionReq);
    store.updateCompanion(oldCompanionReq, { name: "Blocked Rename" });
    expect(
      store.getSnapshot().companions[0]?.name,
      "rename locked once create starts"
    ).toBe("Old Notes");

    const secondAnswerStream = fake.queueAiStream();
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
    secondAnswerStream.push({ text: "ok", type: "finish" });
    secondAnswerStream.complete();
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
    const settledOld = await inFlightCreate;
    expect(settledOld, "old generation create dropped").toBeNull();
    expect(
      store.getSnapshot().companions[0]?.status,
      "new command companion untouched"
    ).toBe("pending");
    expect(store.getSnapshot().companions[0]?.name).toBe("New Notes");

    fake.handlers.create = () => {
      throw new GatewayRelayError("transport-closed", "Dropped");
    };
    const uncertainResult = await store.createCompanion(0);
    expect(uncertainResult?.status).toBe("uncertain");
    expect(
      store.isBusyOrUndecided(),
      "uncertain companion keeps store undecided"
    ).toBe(true);
    store.updateCompanion(0, { name: "Rename After Attempt" });
    expect(
      store.getSnapshot().companions[0]?.name,
      "rename locked after first attempt even when uncertain"
    ).toBe("New Notes");
    store.discard();
    expect(store.isBusyOrUndecided()).toBe(false);

    // discard() and dispose() cancel active host runs; dispose() keeps subscribers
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
      buildProposal: () => ({ kind: "proposal", proposal: [] }),
      prompt: "Run to discard",
      transport: {
        input: { prompt: "Run to discard", request: "req-discard" },
        kind: "sweeping",
      },
    });
    await discardStarted.promise;
    store.discard();
    await discardRun;
    expect(fake.agentCancels[0], "discard cancels active host run").toEqual({
      request: "req-discard",
    });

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
      buildProposal: () => ({ kind: "proposal", proposal: [] }),
      prompt: "Run to dispose",
      transport: {
        input: { prompt: "Run to dispose", request: "req-dispose" },
        kind: "sweeping",
      },
    });
    await disposeReady.promise;
    store.dispose();
    await disposeRun;
    expect(fake.agentCancels[1], "dispose cancels active host run").toEqual({
      execution: "exec-dispose",
    });

    // accept(apply) suppresses self-triggered stale invalidation, handles refusal, preserves undecided companions
    const countAfterDispose = notifications;
    const applyStream = fake.queueAiStream();
    const applyRun = store.submit({
      base: baseSnapshot,
      buildProposal: () => ({
        companions: [
          { content: "Appendix", mime: "text/markdown", name: "Appendix" },
        ],
        kind: "proposal",
        proposal: [
          { block: "b1", op: "replace", text: "One" },
          { block: "b2", op: "replace", text: "Two" },
        ],
      }),
      prompt: "Apply edits",
      transport: { input: { prompt: "Apply edits" }, kind: "inline" },
    });
    applyStream.push({ text: "done", type: "finish" });
    applyStream.complete();
    await applyRun;
    expect(
      notifications,
      "dispose preserved external subscribers (StrictMode-safe)"
    ).toBeGreaterThan(countAfterDispose);
    unsub();

    store.updateProposal((edits) => edits.slice(0, 1));
    expect(
      store.getSnapshot().proposal?.length,
      "updateProposal mutated edits"
    ).toBe(1);

    const refused = await store.accept(() => ({
      ok: false,
      reason: "Block b1 was edited concurrently",
    }));
    expect(refused, "refused apply returns false").toBe(false);
    expect(store.getSnapshot().status, "refused apply marks stale").toBe(
      "stale"
    );
    expect(store.getSnapshot().error?.message).toBe(
      "Block b1 was edited concurrently"
    );

    const okStream = fake.queueAiStream();
    const okRun = store.submit({
      base: baseSnapshot,
      buildProposal: () => ({
        companions: [
          { content: "Appendix", mime: "text/markdown", name: "Appendix" },
        ],
        kind: "proposal",
        proposal: [{ block: "b1", op: "replace", text: "Clean" }],
      }),
      prompt: "Apply cleanly",
      transport: { input: { prompt: "Apply cleanly" }, kind: "inline" },
    });
    okStream.push({ text: "done", type: "finish" });
    okStream.complete();
    await okRun;

    const acceptedWithPendingCompanion = await store.accept((_prop, base) => {
      store.markStaleIfChanged({
        binding: base.binding,
        contentId: base.contentId,
        draftRevision: base.draftRevision + 1,
        savedDigest: base.savedDigest,
      });
      return { ok: true };
    });
    expect(
      acceptedWithPendingCompanion,
      "self-triggered stale suppressed during apply"
    ).toBe(true);
    expect(
      store.getSnapshot().status,
      "pending companion kept in answer status after accept"
    ).toBe("answer");
    expect(store.getSnapshot().companions.length).toBe(1);
    expect(store.isBusyOrUndecided()).toBe(true);

    // openBoundEntry / reloadBoundEntry verifies atomic contentId + digest match
    let bindingResolveCount = 0;
    const toB64 = (text: string) => btoa(text);
    fake.handlers.binding = () => {
      bindingResolveCount += 1;
      const version = bindingResolveCount === 1 ? 1 : 2;
      return {
        artifactId: "art-b",
        binding: "bind-atomic",
        contentId: `cnt-${String(version)}`,
        entry: {
          bytes: 2,
          digest: `d-${String(version)}`,
          mime: "text/plain",
          path: "doc.txt",
        },
        mode: "write",
        name: "Doc",
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
    };
    fake.handlers.read = () => ({
      bytes: 2,
      data: toB64("v2"),
      digest: "d-2",
      mime: "text/plain",
      next: null,
      offset: 0,
    });

    const openedBound = await artifacts.openBoundEntry("bind-atomic");
    expect(openedBound.base, "retried until binding + read matched").toEqual({
      contentId: "cnt-2",
      digest: "d-2",
    });
    expect(openedBound.text).toBe("v2");

    const reloadedBound = await artifacts.reloadBoundEntry(
      "bind-atomic",
      "cnt-2"
    );
    expect(reloadedBound.base.contentId).toBe("cnt-2");
  });
});
