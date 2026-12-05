import {
  type CommandBuildResult,
  type CompanionArtifactDraft,
  createCommandStore,
  isActiveCommandStatus,
  type ProposalBase,
  parseEditScript,
} from "@foundry/agentic-kit/command";
import { createArtifactEntryClient } from "@foundry/agentic-kit/draft";
import { GatewayRelayError } from "@foundry/agentic-kit/view";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createFakeGateway } from "./helpers/gateway";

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

function buildParsedProposal(
  text: string,
  companions?: readonly CompanionArtifactDraft[]
): CommandBuildResult<readonly SampleEdit[]> {
  const parsed = parseEditScript(text, sampleEditSchema);
  if (parsed.kind === "invalid-fence") {
    return {
      code: "invalid-proposal",
      kind: "failed",
      message: "Invalid fenced JSON",
      rejectedLines: parsed.rejectedLines,
    };
  }
  return {
    ...(companions ? { companions } : {}),
    kind: "proposal",
    narration: parsed.narration,
    proposal: parsed.edits,
    rejectedLines: parsed.rejectedLines,
  };
}

describe("CommandStore lifecycle and companions", () => {
  it("sweeps inline stream, sweeping agent run, companion artifacts, and acceptance", async () => {
    const fake = createFakeGateway();
    const artifacts = createArtifactEntryClient(fake.client);
    const store = createCommandStore<readonly SampleEdit[]>({
      artifacts,
      gateway: fake.client,
    });

    expect(isActiveCommandStatus("starting")).toBe(true);
    expect(isActiveCommandStatus("running")).toBe(true);
    expect(isActiveCommandStatus("cancelling")).toBe(true);
    expect(isActiveCommandStatus("proposed")).toBe(false);
    expect(store.getSnapshot().transport).toBeNull();

    const aiStream = fake.queueAiStream();
    const accepted: Array<readonly SampleEdit[]> = [];
    const inlineDone = store.submit({
      base: baseSnapshot,
      buildProposal: (text) => buildParsedProposal(text),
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
    expect(store.getSnapshot().transport, "inline transport tracked").toBe(
      "inline"
    );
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
      "strict schema rejects extra"
    ).toBe(1);
    expect(afterInline.usage?.totalTokens, "usage captured").toBe(140);
    expect(store.isBusyOrUndecided(), "undecided proposal is dirty").toBe(true);

    expect(await store.accept(), "accept succeeded").toBe(true);
    expect(accepted.length, "onAccept invoked").toBe(1);
    expect(store.getSnapshot().status, "returns to idle after accept").toBe(
      "idle"
    );
    expect(store.getSnapshot().transport, "idle clears transport").toBeNull();
    expect(store.isBusyOrUndecided(), "idle is clean").toBe(false);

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
      buildProposal: (text) => buildParsedProposal(text, [companionDraft]),
      prompt: "Audit document and write summary",
      transport: {
        input: { prompt: "Audit document and write summary" },
        kind: "sweeping",
      },
    });

    expect(store.getSnapshot().transport, "sweeping transport tracked").toBe(
      "sweeping"
    );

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

    store.updateCompanion(0, { name: "../Executive Summary" });
    expect(store.getSnapshot().companions[0]?.path, "traversal stripped").toBe(
      "executive-summary.md"
    );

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
    if (secondAttempt?.status === "created") {
      expect(secondAttempt.artifactId, "created artifact id").toBe("art-1");
      expect(secondAttempt.evidence, "created evidence").toBe("recorded");
    }

    const createCalls = fake.artifactCalls.filter((c) => c.alias === "create");
    expect(createCalls.length, "two create calls made").toBe(2);
    expect(
      (createCalls[0]?.input as { request: string } | undefined)?.request
    ).toBe(retainedRequest);
    expect(
      (createCalls[1]?.input as { request: string } | undefined)?.request
    ).toBe(retainedRequest);
  });

  it("handles error codes, non-terminal stream close, stale base, read-only refusal, retry/rerun IDs, and pre-run fail", async () => {
    const fake = createFakeGateway();
    const store = createCommandStore<readonly SampleEdit[]>({
      gateway: fake.client,
    });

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

    const eofInline = fake.queueAiStream();
    const inlineDrop = store.submit({
      base: baseSnapshot,
      buildProposal: (text) => buildParsedProposal(text),
      prompt: "Drop inline before finish",
      transport: { input: { prompt: "Drop inline" }, kind: "inline" },
    });
    eofInline.push({
      text: '{"op":"replace","block":"b1","text":"Partial"}\n',
      type: "delta",
    });
    eofInline.complete();
    await inlineDrop;
    expect(store.getSnapshot().status, "inline EOF fails").toBe("failed");
    expect(store.getSnapshot().error?.code).toBe("transport-closed");
    store.discard();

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
    expect(store.getSnapshot().proposal).toBeNull();
    store.discard();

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
    expect(store.getSnapshot().status, "mid-run mutation marks stale").toBe(
      "stale"
    );
    expect(await store.accept(), "cannot accept stale proposal").toBe(false);
    store.discard();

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
    expect(store.getSnapshot().status).toBe("failed");
    expect(store.getSnapshot().error?.code).toBe("read-only");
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
    expect(store.getSnapshot().status).toBe("answer");
    expect(store.getSnapshot().companions.length).toBe(1);
    store.discard();

    const runsBeforeRetry = fake.agentRuns.length;
    fake.queueAgentRun(() => ({
      execution: "exec-r1",
      retried: false,
      status: "running",
    }));
    const s1 = fake.queueAgentStream("exec-r1");
    const firstSweep = store.submit({
      base: baseSnapshot,
      buildProposal: (text) => buildParsedProposal(text),
      prompt: "Audit with retry",
      transport: { input: { prompt: "Audit with retry" }, kind: "sweeping" },
    });
    const allocatedRequest = store.getSnapshot().request;
    s1.error("transport-closed", "Disconnected");
    await firstSweep;
    expect(store.getSnapshot().request).toBe(allocatedRequest);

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
    expect(fake.agentRuns[runsBeforeRetry]?.request).toBe(allocatedRequest);
    expect(fake.agentRuns[runsBeforeRetry + 1]?.request).toBe(allocatedRequest);

    store.markStale("Workbook reloaded from disk");
    fake.queueAgentRun(() => ({
      execution: "exec-fresh",
      retried: false,
      status: "running",
    }));
    const s3 = fake.queueAgentStream("exec-fresh");
    const freshBase: ProposalBase = { ...baseSnapshot, draftRevision: 9 };
    const rerunDone = store.rerun(() => ({
      base: freshBase,
      buildProposal: (text) => buildParsedProposal(text),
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
    expect(fake.agentRuns[runsBeforeRetry + 2]?.request).not.toBe(
      allocatedRequest
    );
    expect(store.getSnapshot().base?.draftRevision).toBe(9);

    store.fail("too-large", "Workbook exceeds size limit", {
      prompt: "Huge edit",
    });
    expect(store.getSnapshot().status).toBe("failed");
    expect(store.getSnapshot().request).toBeNull();
    expect(store.getSnapshot().transport).toBeNull();
    const runCountBefore = fake.agentRuns.length;
    await store.retry();
    expect(fake.agentRuns.length).toBe(runCountBefore);
  });

  it("handles updateProposal, refused accept, and preserves undecided companions after accept", async () => {
    const fake = createFakeGateway();
    const store = createCommandStore<readonly SampleEdit[]>({
      gateway: fake.client,
    });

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

    store.updateProposal((edits) => edits.slice(0, 1));
    expect(store.getSnapshot().proposal?.length).toBe(1);

    const refused = await store.accept(() => ({
      ok: false,
      reason: "Block b1 was edited concurrently",
    }));
    expect(refused).toBe(false);
    expect(store.getSnapshot().status).toBe("stale");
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
    expect(acceptedWithPendingCompanion).toBe(true);
    expect(store.getSnapshot().status).toBe("answer");
    expect(store.getSnapshot().companions.length).toBe(1);
    expect(store.isBusyOrUndecided()).toBe(true);
  });
});
