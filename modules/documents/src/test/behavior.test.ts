import { createDeferred } from "@foundry/agentic-kit/testing";
import { GatewayRelayError } from "@foundry/agentic-kit/view";
import { describe, expect, it } from "vitest";
import { createDocumentCommands } from "../agentic/document-commands";
import {
  buildSweepingPrompt,
  MAX_FULL_DOC_CHARS,
  MAX_HOST_PROMPT_CHARS,
} from "../agentic/prompts";
import { createDocumentEditorSession } from "../editor/session";
import { setupMarkdownGateway } from "./helpers";

function createWiredSession(
  initial: Parameters<typeof setupMarkdownGateway>[0] = {}
) {
  const ctx = setupMarkdownGateway(initial);
  let commands!: ReturnType<typeof createDocumentCommands>;
  const session = createDocumentEditorSession({
    gateway: ctx.fake.client,
    initialBinding: ctx.doc.binding,
    isCommandActiveOrProposed: () => commands.isBusyOrUndecided(),
    onBaseChanged: (snap) => commands.markStaleIfChanged(snap),
    reconnectDelay: () => Promise.resolve(),
  });
  commands = createDocumentCommands({ gateway: ctx.fake.client, session });
  return { ...ctx, commands, session };
}

describe("Documents regression behaviors", () => {
  it("marks proposal stale when user types mid-run, blocks accept, and reruns cleanly against latest draft", async () => {
    const { commands, fake, session } = createWiredSession({
      text: "# Title\n\nOriginal line.",
    });
    fake.queueWatchStream();
    await session.open();

    const aiStream1 = fake.queueAiStream();
    session.setSelection({ end: 23, start: 9 });
    const run1 = commands.submit("Rewrite line");
    aiStream1.push({ text: "Updated ", type: "delta" });

    // User types while command is still streaming
    session.edit("# Title\n\nUser typed something new.");

    aiStream1.push({ text: "Updated line.", type: "finish" });
    aiStream1.complete();
    await run1;

    expect(commands.getSnapshot().status, "marked stale on completion").toBe(
      "stale"
    );
    const blocked = await commands.acceptSelected();
    expect(blocked.ok, "stale proposal cannot be accepted").toBe(false);

    // Re-run targets the latest draft revision
    const aiStream2 = fake.queueAiStream();
    session.setSelection({ end: 35, start: 9 });
    const run2 = commands.rerun();
    aiStream2.push({ text: "Polished user text.", type: "finish" });
    aiStream2.complete();
    await run2;

    expect(commands.getSnapshot().status, "rerun is fresh proposed").toBe(
      "proposed"
    );
    expect(await commands.acceptSelected(), "fresh accept succeeds").toEqual({
      ok: true,
    });
    expect(session.getSnapshot().draft?.text).toBe(
      "# Title\n\nPolished user text."
    );
    session.dispose();
  });

  it("enforces read-only binding: rejects Draft edits while allowing Q&A and Companion Artifacts", async () => {
    const { commands, fake, session } = createWiredSession({
      mode: "read",
      text: "# Read Only Spec\n\nImmutable text.",
    });
    fake.queueWatchStream();
    await session.open();

    // 1. Read-only Q&A + Companion Artifact succeeds
    fake.queueAgentRun(() => ({
      execution: "exec-ro-1",
      retried: false,
      status: "running",
    }));
    const roStream = fake.queueAgentStream("exec-ro-1");
    const roRun = commands.submit("Summarize and create notes");
    const roOutput = [
      "This spec defines an immutable document.",
      JSON.stringify({
        name: "Spec Summary",
        op: "create",
        text: "# Spec Summary\n\nKey takeaway.",
      }),
    ].join("\n");
    roStream.push({
      execution: "exec-ro-1",
      kind: "status",
      status: "complete",
      text: roOutput,
    });
    roStream.complete();
    await roRun;

    expect(commands.getSnapshot().status, "answer status on read-only").toBe(
      "answer"
    );
    expect(commands.getSnapshot().companions.length, "companion allowed").toBe(
      1
    );
    const created = await commands.createCompanion(0);
    expect(created?.status, "companion created independently").toBe("created");

    // 2. If model emits a Draft edit op on read-only, domain rejects it
    fake.queueAgentRun(() => ({
      execution: "exec-ro-2",
      retried: false,
      status: "running",
    }));
    const badStream = fake.queueAgentStream("exec-ro-2");
    const badRun = commands.submit("Edit title");
    badStream.push({
      execution: "exec-ro-2",
      kind: "status",
      status: "complete",
      text: JSON.stringify({ block: "b1", op: "replace", text: "# Hacked" }),
    });
    badStream.complete();
    await badRun;

    expect(commands.getSnapshot().status, "read-only draft edit rejected").toBe(
      "failed"
    );
    expect(commands.getSnapshot().error?.code).toBe("read-only");
    expect(session.getSnapshot().draft?.text, "draft untouched").toBe(
      "# Read Only Spec\n\nImmutable text."
    );
    session.dispose();
  });

  it("counts malformed NDJSON lines and invalid block ops without crashing", async () => {
    const { commands, fake, session } = createWiredSession({
      text: "# One\n\nBody paragraph.",
    });
    fake.queueWatchStream();
    await session.open();

    fake.queueAgentRun(() => ({
      execution: "exec-malformed",
      retried: false,
      status: "running",
    }));
    const stream = fake.queueAgentStream("exec-malformed");
    const run = commands.submit("Edit body");
    const mixed = [
      "Making one valid edit.",
      "{not valid json",
      JSON.stringify({ block: "b1", extra: true, op: "replace", text: "nope" }),
      JSON.stringify({ block: "b99", op: "replace", text: "missing block" }),
      JSON.stringify({ block: "b2", op: "replace", text: "Valid body." }),
      JSON.stringify({ block: "b2", op: "delete" }),
    ].join("\n");
    stream.push({
      execution: "exec-malformed",
      kind: "status",
      status: "complete",
      text: mixed,
    });
    stream.complete();
    await run;

    const snap = commands.getSnapshot();
    expect(snap.status, "valid op still produces proposal").toBe("proposed");
    expect(
      snap.proposal?.changes.length,
      "only 1 valid non-overlapping edit"
    ).toBe(1);
    expect(snap.rejectedLines.length, "4 bad lines recorded cleanly").toBe(4);
    session.dispose();
  });

  it("cancels sweeping command by { request } before execution id arrives", async () => {
    const { commands, fake, session } = createWiredSession();
    fake.queueWatchStream();
    await session.open();

    const runGate = createDeferred<{
      readonly execution: string;
      readonly retried: boolean;
      readonly status: string;
    }>();
    fake.queueAgentRun(() => runGate.promise);

    const run = commands.submit("Long sweeping rewrite");
    await Promise.resolve();
    await commands.cancel();

    expect(fake.agentCancels.length, "cancelAgent called once").toBe(1);
    expect(
      fake.agentCancels[0],
      "cancelled by request id before execution arrived"
    ).toMatchObject({
      request: fake.agentRuns[0]?.request,
    });

    runGate.resolve({
      execution: "exec-late",
      retried: false,
      status: "cancelled",
    });
    await run;
    expect(commands.getSnapshot().status, "failed/cancelled settled").toBe(
      "failed"
    );
    session.dispose();
  });

  it("formats unauthorized, capacity-exceeded, and provider-failure errors cleanly", async () => {
    const { commands, fake, session } = createWiredSession();
    fake.queueWatchStream();
    await session.open();

    for (const [code, expectedSnippet] of [
      ["unauthorized", "Works didn't allow this capability"],
      ["capacity-exceeded", "approved token budget"],
      ["provider-failure", "No host AI model is configured"],
    ] as const) {
      fake.queueAgentRun(() => {
        throw new GatewayRelayError(code, code);
      });
      await commands.submit("Check error");
      expect(commands.getSnapshot().error?.code, `code ${code}`).toBe(code);
      expect(commands.getSnapshot().error?.message, `msg ${code}`).toContain(
        expectedSnippet
      );
      commands.discard();
    }
    session.dispose();
  });

  it("handles save conflict keepMine/takeTheirs and preserves retained request ID on retry", async () => {
    const { doc, fake, saves, session } = createWiredSession({
      text: "# Doc\n\nV1",
    });
    fake.queueWatchStream();
    await session.open();

    // Transient failure retains request ID on retry
    const originalSave = fake.handlers.save;
    let failOnce = true;
    fake.handlers.save = (input) => {
      if (failOnce) {
        failOnce = false;
        saves.push(input as Record<string, unknown>);
        throw new GatewayRelayError("transport-closed", "Disconnected");
      }
      return originalSave ? originalSave(input) : { kind: "failed" };
    };

    session.edit("# Doc\n\nV2");
    expect(await session.save(), "first save fails").toBeNull();
    const retryAnswer = await session.save();
    expect(retryAnswer?.kind, "retry succeeds").toBe("saved");
    expect(saves[1]?.request, "reused retained request id").toBe(
      saves[0]?.request
    );
    expect(saves[1]?.retry, "marked retry: true").toBe(true);

    // Save conflict -> takeTheirs and keepMine
    doc.contentId = "cnt-remote";
    doc.digest = "sha256:remote";
    doc.text = "# Doc\n\nRemote version";

    session.edit("# Doc\n\nMy conflicting edit");
    const conflictAnswer = await session.save();
    expect(conflictAnswer?.kind, "conflict detected").toBe("conflict");
    expect(session.getSnapshot().draft?.conflict?.text).toBe(
      "# Doc\n\nRemote version"
    );

    session.keepMine();
    expect(
      session.getSnapshot().draft?.conflict,
      "conflict cleared"
    ).toBeNull();
    expect(session.getSnapshot().draft?.text, "kept local edits").toBe(
      "# Doc\n\nMy conflicting edit"
    );
    expect((await session.save())?.kind, "save after keepMine succeeds").toBe(
      "saved"
    );

    // Trigger conflict again and test takeTheirs
    doc.contentId = "cnt-remote-2";
    doc.digest = "sha256:remote-2";
    doc.text = "# Doc\n\nTheir winning version";
    session.edit("# Doc\n\nDiscardable edit");
    await session.save();
    session.takeTheirs();
    expect(session.getSnapshot().draft?.text, "took theirs").toBe(
      "# Doc\n\nTheir winning version"
    );
    expect(session.getSnapshot().dirty, "clean after takeTheirs").toBe(false);
    session.dispose();
  });

  it("falls back to outline + window for oversized documents and enforces 65,536-char prompt ceiling", () => {
    const section = (i: number) =>
      `## Section ${String(i)}\n\n${"Paragraph content for testing large markdown documents. ".repeat(20)}`;
    const largeDoc = Array.from({ length: 60 }, (_, idx) =>
      section(idx + 1)
    ).join("\n\n");
    expect(largeDoc.length).toBeGreaterThan(MAX_FULL_DOC_CHARS);

    const built = buildSweepingPrompt({
      instruction: "Refine section 1",
      readOnly: false,
      references: [],
      selection: { end: 0, start: 0 },
      text: largeDoc,
    });
    expect(built.truncatedToOutline, "outline fallback enabled").toBe(true);
    expect(built.prompt, "explicit scope notice included").toContain(
      "SCOPE NOTICE"
    );
    expect(built.prompt, "outline included").toContain("Document outline:");
    expect(built.prompt.length, "respects host ceiling").toBeLessThanOrEqual(
      MAX_HOST_PROMPT_CHARS
    );

    // Exceeding ceiling in instruction itself throws explicitly instead of silently truncating
    expect(() =>
      buildSweepingPrompt({
        instruction: "x".repeat(MAX_HOST_PROMPT_CHARS + 100),
        readOnly: false,
        references: [],
        selection: { end: 0, start: 0 },
        text: "# Small",
      })
    ).toThrow("65536");
  });
});
