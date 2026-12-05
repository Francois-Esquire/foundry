import { describe, expect, it } from "vitest";
import { createDocumentCommands } from "../agentic/document-commands";
import { parseBlocks } from "../document/blocks";
import { diffStats } from "../document/diff";
import { createDocumentEditorSession } from "../editor/session";
import { setupMarkdownGateway } from "./helpers";

function waitForSession(
  session: ReturnType<typeof createDocumentEditorSession>,
  predicate: () => boolean
): Promise<void> {
  if (predicate()) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const unsubscribe = session.subscribe(() => {
      if (predicate()) {
        unsubscribe();
        resolve();
      }
    });
  });
}

describe("Documents domain sweep", () => {
  it("sweeps open, edit, inline aiStream, sweeping agentRun with blocks + companion, references, watch guard, saveAsCopy, and fenced save", async () => {
    const { doc, fake, refs, saves } = setupMarkdownGateway();
    const watchStream = fake.queueWatchStream();
    refs.set("ref-1", {
      name: "Style Guide.md",
      text: "# Style Guide\n\nPrefer crisp active voice.",
    });
    fake.handlers.files = (raw) => {
      const { cursor } = raw as { cursor?: string };
      if (!cursor) {
        return {
          items: [
            {
              artifactId: doc.artifactId,
              contentId: doc.contentId,
              entry: null,
              name: doc.name,
              type: "text/markdown",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
          next: "page-2",
        };
      }
      return {
        items: [
          {
            artifactId: "ref-1",
            contentId: "cnt-ref-1",
            entry: null,
            name: "Style Guide.md",
            type: "text/markdown",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        next: null,
      };
    };

    let commands!: ReturnType<typeof createDocumentCommands>;
    const session = createDocumentEditorSession({
      gateway: fake.client,
      initialBinding: doc.binding,
      isCommandActiveOrProposed: () => commands.isBusyOrUndecided(),
      onBaseChanged: (snap) => commands.markStaleIfChanged(snap),
      reconnectDelay: () => Promise.resolve(),
    });
    commands = createDocumentCommands({ gateway: fake.client, session });

    // 1. Open binding & verify fence-aware blocks
    await session.open();
    expect(session.getSnapshot(), "after open").toMatchObject({
      binding: doc.binding,
      dirty: false,
      draftRevision: 1,
      ready: true,
      writable: true,
    });
    const blocks = parseBlocks(session.getSnapshot().draft?.text ?? "");
    expect(
      blocks.map((b) => ({ heading: b.heading, id: b.id })),
      "fence-aware block splitting keeps blank lines inside fenced code together"
    ).toEqual([
      { heading: "Project Plan", id: "b1" },
      { heading: undefined, id: "b2" },
      { heading: undefined, id: "b3" },
      { heading: "Next Steps", id: "b4" },
      { heading: undefined, id: "b5" },
    ]);
    expect(blocks[2]?.text, "fenced code block preserved intact").toContain(
      "const x = 1;\n\nconst y = 2;"
    );

    // 2. Attach reference artifact via paginated list + readReference
    const listed = await session.listReferences();
    expect(
      listed.map((item) => item.artifactId),
      "paginated list"
    ).toEqual([doc.artifactId, "ref-1"]);
    const refLoaded = await session.readReference("ref-1");
    expect(refLoaded?.text, "loaded reference content").toContain(
      "Prefer crisp active voice."
    );

    // 3. Inline selection command via works.ai.stream -> live preview -> discard -> rerun -> accept
    const text0 = session.getSnapshot().draft?.text ?? "";
    const selStart = text0.indexOf("Initial overview paragraph.");
    const selEnd = selStart + "Initial overview paragraph.".length;
    session.setSelection({ end: selEnd, start: selStart });

    const aiStream1 = fake.queueAiStream();
    const inlineRun1 = commands.submit("Tighten the overview");
    aiStream1.push({ text: "Concise ", type: "delta" });
    aiStream1.push({ text: "overview.", type: "delta" });
    aiStream1.push({
      model: "claude-sonnet",
      provider: "anthropic",
      text: "Concise overview.",
      type: "finish",
      usage: { inputTokens: 120, outputTokens: 12, totalTokens: 132 },
    });
    aiStream1.complete();
    await inlineRun1;

    expect(
      fake.aiInputs[0]?.prompt,
      "inline prompt includes reference"
    ).toContain("Style Guide.md");
    expect(commands.getSnapshot(), "inline proposal ready").toMatchObject({
      activeMode: "inline",
      selectedChangeCount: 1,
      status: "proposed",
    });

    // Discard first proposal and confirm Draft untouched
    commands.discard();
    expect(
      session.getSnapshot().draft?.text,
      "discard leaves draft unchanged"
    ).toBe(text0);

    // Run inline edit again and accept into Draft (never auto-saves)
    const aiStream2 = fake.queueAiStream();
    const inlineRun2 = commands.submit("Make overview crisp");
    aiStream2.push({ text: "Crisp project overview.", type: "finish" });
    aiStream2.complete();
    await inlineRun2;

    const inlineAccept = await commands.acceptSelected();
    expect(inlineAccept, "inline accept succeeded").toEqual({ ok: true });
    expect(
      session.getSnapshot().draft?.text,
      "selection replaced in draft"
    ).toContain("Crisp project overview.");
    expect(
      session.getSnapshot().dirty,
      "draft dirty after accept, never auto-saved"
    ).toBe(true);
    expect(saves.length, "no auto-save occurred").toBe(0);

    // 4. Fenced save with expectedContentId + expectedDigest
    const saveAnswer = await session.save();
    expect(saveAnswer?.kind, "save succeeded").toBe("saved");
    expect(saves[0], "fenced save payload").toMatchObject({
      expectedContentId: "cnt-v1",
      expectedDigest: "sha256:v1",
    });
    expect(session.getSnapshot().dirty, "clean after save").toBe(false);

    // 5. Sweeping command via works.agents.run + works.agents.stream with replace, insert, delete, create
    session.setSelection({ end: 0, start: 0 });
    fake.queueAgentRun(() => ({
      execution: "exec-sweep-1",
      retried: false,
      status: "running",
    }));
    const sweepStream = fake.queueAgentStream("exec-sweep-1");
    const sweepRun = commands.submit("Reorganize plan and create checklist");
    const ndjson = [
      "Updating heading, prepending summary, inserting milestone, deleting old tail, and proposing checklist.",
      JSON.stringify({
        after: "start",
        op: "insert",
        text: "> Executive summary",
      }),
      JSON.stringify({
        block: "b1",
        op: "replace",
        text: "# Project Plan v2",
      }),
      JSON.stringify({
        after: "b4",
        op: "insert",
        text: "- Finalize QA",
      }),
      JSON.stringify({
        block: "b5",
        op: "delete",
      }),
      JSON.stringify({
        name: "Launch Checklist",
        op: "create",
        text: "# Launch Checklist\n\n- [ ] Verify build",
      }),
    ].join("\n");
    sweepStream.push({
      delta: ndjson,
      execution: "exec-sweep-1",
      kind: "delta",
    });
    sweepStream.push({
      execution: "exec-sweep-1",
      kind: "status",
      status: "complete",
      text: ndjson,
    });
    sweepStream.complete();
    await sweepRun;

    const sweepState = commands.getSnapshot();
    expect(sweepState.status, "sweeping proposal ready").toBe("proposed");
    expect(sweepState.proposal?.changes.length, "4 document changes").toBe(4);
    expect(sweepState.companions.length, "1 companion artifact").toBe(1);
    expect(sweepState.companions[0]?.path, "safe companion path").toBe(
      "launch-checklist.md"
    );

    // Toggle off the delete change (4th change) so only 3 apply
    const deleteChangeId = sweepState.proposal?.changes[3]?.id ?? "";
    commands.toggleChange(deleteChangeId);
    const updatedStats = diffStats(
      commands.getSnapshot().proposal?.changes ?? []
    );
    expect(updatedStats.selectedCount, "3 of 4 selected").toBe(3);

    // Watch guard: external watch update while proposal is open MUST NOT overwrite Draft
    const watchMarkedNewer = waitForSession(
      session,
      () => session.getSnapshot().draft?.newer?.contentId === "cnt-external"
    );
    watchStream.push({
      contentId: "cnt-external",
      entry: { digest: "sha256:external" },
      kind: "change",
    });
    await watchMarkedNewer;
    expect(
      session.getSnapshot().draft?.newer,
      "watch marked newer without reloading during open proposal"
    ).toEqual({
      contentId: "cnt-external",
      digest: "sha256:external",
    });
    expect(
      session.getSnapshot().draft?.text,
      "draft text untouched under active proposal"
    ).toContain("Crisp project overview.");

    // Create Companion Markdown Artifact
    const createdCompanion = await commands.createCompanion(0);
    expect(createdCompanion?.status, "companion created").toBe("created");
    expect(createdCompanion?.path, "companion path").toBe(
      "launch-checklist.md"
    );

    // Accept selected 3 sweeping changes into Draft
    const sweepAccept = await commands.acceptSelected();
    expect(sweepAccept, "sweeping accept ok").toEqual({ ok: true });
    const afterSweep = session.getSnapshot().draft?.text ?? "";
    expect(afterSweep, "prepended summary").toContain(
      "> Executive summary\n\n# Project Plan v2"
    );
    expect(afterSweep, "inserted milestone").toContain(
      "## Next Steps\n\n- Finalize QA"
    );
    expect(afterSweep, "unchecked delete preserved Ship v1.").toContain(
      "Ship v1."
    );

    // 6. Save copy without losing current Draft work
    const copy = await session.saveAsCopy("Project Plan Backup");
    expect(copy?.path, "saveAsCopy created artifact").toBe(
      "project-plan-backup.md"
    );
    expect(session.getSnapshot().draft?.text, "current draft preserved").toBe(
      afterSweep
    );

    // 7. Watch auto-reloads when idle & clean
    await session.save();
    doc.text = "# External Reload\n\nUpdated elsewhere.";
    doc.contentId = "cnt-v99";
    doc.digest = "sha256:v99";
    const reloaded = waitForSession(
      session,
      () =>
        session.getSnapshot().draft?.text ===
        "# External Reload\n\nUpdated elsewhere."
    );
    watchStream.push({
      contentId: doc.contentId,
      entry: { digest: doc.digest },
      kind: "change",
    });
    await reloaded;
    expect(session.getSnapshot().draft?.text, "auto-reloaded when idle").toBe(
      "# External Reload\n\nUpdated elsewhere."
    );

    session.removeReference("ref-1");
    expect(session.getSnapshot().references.length, "reference removed").toBe(
      0
    );
    session.dispose();
  });
});
