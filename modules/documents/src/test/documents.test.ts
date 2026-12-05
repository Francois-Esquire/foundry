import { createDeferred } from "@foundry/agentic-kit/testing";
import { GatewayRelayError } from "@foundry/agentic-kit/view";
import { describe, expect, it } from "vitest";
import { createDocumentCommands } from "../agentic/document-commands";
import {
  buildInlinePrompt,
  buildSweepingPrompt,
  MAX_FULL_DOC_CHARS,
  MAX_HOST_PROMPT_CHARS,
} from "../agentic/prompts";
import { documentOutline, parseBlocks } from "../document/blocks";
import {
  applyDocumentChanges,
  resolveDocumentChanges,
} from "../document/change";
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
      isCommandActiveOrProposed: () => commands.store.isBusyOrUndecided(),
      onBaseChanged: (snap) => commands.store.markStaleIfChanged(snap),
      onExternalChange: (reason) => commands.store.markStale(reason),
      reconnectDelay: () => Promise.resolve(),
    });
    commands = createDocumentCommands({ gateway: fake.client, session });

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

    const listed = await session.listReferences();
    expect(
      listed.map((item) => item.artifactId),
      "paginated list"
    ).toEqual([doc.artifactId, "ref-1"]);
    const refLoaded = await session.readReference("ref-1");
    expect(refLoaded?.text, "loaded reference content").toContain(
      "Prefer crisp active voice."
    );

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
    expect(commands.store.getSnapshot(), "inline proposal ready").toMatchObject(
      {
        proposal: { mode: "inline" },
        status: "proposed",
        transport: "inline",
      }
    );
    expect(
      commands.store
        .getSnapshot()
        .proposal?.changes.filter((change) => change.selected).length,
      "1 selected inline change"
    ).toBe(1);

    commands.store.discard();
    expect(
      session.getSnapshot().draft?.text,
      "discard leaves draft unchanged"
    ).toBe(text0);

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

    const saveAnswer = await session.save();
    expect(saveAnswer?.kind, "save succeeded").toBe("saved");
    expect(saves[0], "fenced save payload").toMatchObject({
      expectedContentId: "cnt-v1",
      expectedDigest: "sha256:v1",
    });
    expect(session.getSnapshot().dirty, "clean after save").toBe(false);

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

    const sweepState = commands.store.getSnapshot();
    expect(sweepState.status, "sweeping proposal ready").toBe("proposed");
    expect(sweepState.transport, "sweeping transport").toBe("sweeping");
    expect(sweepState.proposal?.changes.length, "4 document changes").toBe(4);
    expect(sweepState.companions.length, "1 companion artifact").toBe(1);
    expect(sweepState.companions[0]?.path, "safe companion path").toBe(
      "launch-checklist.md"
    );

    const deleteChangeId = sweepState.proposal?.changes[3]?.id ?? "";
    commands.toggleChange(deleteChangeId);
    const updatedStats = diffStats(
      commands.store.getSnapshot().proposal?.changes ?? []
    );
    expect(updatedStats.selectedCount, "3 of 4 selected").toBe(3);

    const createdCompanion = await commands.store.createCompanion(0);
    expect(createdCompanion?.status, "companion created").toBe("created");
    if (createdCompanion?.status === "created") {
      expect(createdCompanion.artifactId, "companion artifact id").toBeTruthy();
    }
    expect(createdCompanion?.path, "companion path").toBe(
      "launch-checklist.md"
    );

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

    const copy = await session.saveAsCopy("Project Plan Backup");
    expect(copy?.path, "saveAsCopy created artifact").toBe(
      "project-plan-backup.md"
    );
    expect(session.getSnapshot().draft?.text, "current draft preserved").toBe(
      afterSweep
    );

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

  it("applies replace b1 and insert after:start cleanly in either emission order", () => {
    const baseText = "# Original Title\n\nBody paragraph.";
    const replaceOp = {
      block: "b1",
      op: "replace" as const,
      text: "# Updated Title",
    };
    const insertStartOp = {
      after: "start",
      op: "insert" as const,
      text: "> Opening callout",
    };

    const replaceFirst = resolveDocumentChanges(baseText, [
      replaceOp,
      insertStartOp,
    ]);
    const insertFirst = resolveDocumentChanges(baseText, [
      insertStartOp,
      replaceOp,
    ]);

    expect(replaceFirst.errors, "replace-first has no errors").toEqual([]);
    expect(insertFirst.errors, "insert-first has no errors").toEqual([]);

    const expected = "> Opening callout\n\n# Updated Title\n\nBody paragraph.";
    expect(
      applyDocumentChanges(baseText, replaceFirst.changes),
      "replace then insert after:start does not corrupt opening text"
    ).toBe(expected);
    expect(
      applyDocumentChanges(baseText, insertFirst.changes),
      "insert after:start then replace matches"
    ).toBe(expected);
  });

  it("enforces prompt limits with truncated references, giant blocks, giant headings, huge outlines, and rejects outline-only edits", async () => {
    const refText = "Reference details. ".repeat(5000);
    const bigReference = {
      bytes: refText.length,
      id: "ref-big",
      name: "Large Reference.md",
      text: refText,
    };

    const inlineBuilt = buildInlinePrompt({
      instruction: "Rewrite selection concisely",
      readOnly: false,
      references: [bigReference],
      selection: { end: 18, start: 0 },
      text: "Selected sentence. Following text.",
    });
    expect(
      inlineBuilt.prompt.length,
      "inline prompt with truncated reference never exceeds host ceiling"
    ).toBeLessThanOrEqual(MAX_HOST_PROMPT_CHARS);
    expect(inlineBuilt.prompt, "truncated reference notice present").toContain(
      "[Reference truncated to fit host prompt limit]"
    );

    const sweepingWithRef = buildSweepingPrompt({
      instruction: "Polish heading",
      readOnly: false,
      references: [bigReference],
      selection: { end: 0, start: 0 },
      text: `# Title\n\n${"Body text. ".repeat(4000)}`,
    });
    expect(
      sweepingWithRef.prompt.length,
      "sweeping prompt with truncated reference never exceeds host ceiling"
    ).toBeLessThanOrEqual(MAX_HOST_PROMPT_CHARS);

    const giantParagraph = "A".repeat(70_000);
    const giantParaBuilt = buildSweepingPrompt({
      instruction: "Summarize paragraph",
      readOnly: false,
      references: [bigReference],
      selection: { end: 100, start: 0 },
      text: giantParagraph,
    });
    expect(
      giantParaBuilt.prompt.length,
      "giant single paragraph fits within host ceiling"
    ).toBeLessThanOrEqual(MAX_HOST_PROMPT_CHARS);
    expect(
      giantParaBuilt.editableBlockIds?.size,
      "truncated giant block is not marked editable"
    ).toBe(0);

    const giantHeadingDoc = `# ${"H".repeat(70_000)}\n\nShort body.`;
    const giantHeadingBlocks = parseBlocks(giantHeadingDoc);
    const headingOutline = documentOutline(giantHeadingBlocks);
    for (const line of headingOutline.split("\n")) {
      expect(
        line.length,
        "outline entry capped at 120 chars"
      ).toBeLessThanOrEqual(120);
    }
    const giantHeadingBuilt = buildSweepingPrompt({
      instruction: "Summarize",
      readOnly: false,
      references: [],
      selection: { end: 0, start: 0 },
      text: giantHeadingDoc,
    });
    expect(
      giantHeadingBuilt.prompt.length,
      "giant heading prompt fits within host ceiling"
    ).toBeLessThanOrEqual(MAX_HOST_PROMPT_CHARS);

    const manyBlocksDoc = Array.from(
      { length: 1500 },
      (_, idx) =>
        `## Heading ${String(idx + 1)}\n\nShort line ${String(idx + 1)}.`
    ).join("\n\n");
    expect(manyBlocksDoc.length).toBeGreaterThan(MAX_FULL_DOC_CHARS);
    const manyBlocksBuilt = buildSweepingPrompt({
      instruction: "Improve middle section",
      readOnly: false,
      references: [],
      selection: {
        end: Math.floor(manyBlocksDoc.length / 2),
        start: Math.floor(manyBlocksDoc.length / 2),
      },
      text: manyBlocksDoc,
    });
    expect(
      manyBlocksBuilt.prompt.length,
      "1500-block outline + window fits within host ceiling"
    ).toBeLessThanOrEqual(MAX_HOST_PROMPT_CHARS);
    expect(manyBlocksBuilt.prompt, "outline truncated cleanly").toContain(
      "more blocks omitted"
    );

    const { commands, fake, session } = (() => {
      const ctx = setupMarkdownGateway({ text: manyBlocksDoc });
      let cmd!: ReturnType<typeof createDocumentCommands>;
      const sess = createDocumentEditorSession({
        gateway: ctx.fake.client,
        initialBinding: ctx.doc.binding,
        isCommandActiveOrProposed: () => cmd.store.isBusyOrUndecided(),
        onBaseChanged: (snap) => cmd.store.markStaleIfChanged(snap),
        onExternalChange: (reason) => cmd.store.markStale(reason),
        reconnectDelay: () => Promise.resolve(),
      });
      cmd = createDocumentCommands({ gateway: ctx.fake.client, session: sess });
      return { ...ctx, commands: cmd, session: sess };
    })();
    fake.queueWatchStream();
    await session.open();
    const midOffset = Math.floor(manyBlocksDoc.length / 2);
    session.setSelection({ end: midOffset, start: midOffset });

    const expectedWindow = buildSweepingPrompt({
      instruction: "Edit window and out-of-window blocks",
      readOnly: false,
      references: [],
      selection: { end: midOffset, start: midOffset },
      text: manyBlocksDoc,
    });
    const [inWindowBlockId] = [...(expectedWindow.editableBlockIds ?? [])];
    expect(inWindowBlockId, "has editable window block").toBeTruthy();
    expect(
      expectedWindow.editableBlockIds?.has("b1"),
      "b1 is outline-only when centered at middle"
    ).toBe(false);

    fake.queueAgentRun(() => ({
      execution: "exec-window-guard",
      retried: false,
      status: "running",
    }));
    const guardStream = fake.queueAgentStream("exec-window-guard");
    const guardRun = commands.submit("Edit window and out-of-window blocks", {
      scope: "document",
    });
    const guardScript = [
      JSON.stringify({
        block: "b1",
        op: "replace",
        text: "# Rewritten unseen heading",
      }),
      JSON.stringify({
        after: "b1",
        op: "insert",
        text: "Inserted after unseen block",
      }),
      JSON.stringify({
        after: "start",
        op: "insert",
        text: "Inserted at unseen start",
      }),
      JSON.stringify({
        block: inWindowBlockId,
        op: "replace",
        text: "Updated visible window block.",
      }),
    ].join("\n");
    guardStream.push({
      execution: "exec-window-guard",
      kind: "status",
      status: "complete",
      text: guardScript,
    });
    guardStream.complete();
    await guardRun;

    const guardSnap = commands.store.getSnapshot();
    expect(guardSnap.status, "valid in-window op still proposes").toBe(
      "proposed"
    );
    expect(
      guardSnap.proposal?.changes.length,
      "only the in-window change accepted"
    ).toBe(1);
    expect(guardSnap.rejectedLines.length, "3 outline-only ops rejected").toBe(
      3
    );
    expect(
      guardSnap.rejectedLines.every((entry) =>
        entry.reason.includes("outside the editable window")
      ),
      "rejection reasons explain editable window boundary"
    ).toBe(true);
    session.dispose();
  });

  it("guards dirty createNew, clears references on open, deduplicates concurrent reference attaches, and keeps retained save request during in-flight edits", async () => {
    const { fake, refs, saves } = setupMarkdownGateway({
      binding: "bind-doc-a",
      name: "DocA.md",
      text: "# Doc A\n\nOriginal.",
    });
    refs.set("ref-dup", {
      name: "Shared.md",
      text: "# Shared\n\nReference body.",
    });

    const session = createDocumentEditorSession({
      gateway: fake.client,
      initialBinding: "bind-doc-a",
      reconnectDelay: () => Promise.resolve(),
    });

    fake.queueWatchStream();
    await session.open("bind-doc-a");

    const readGate = createDeferred<{
      bytes: number;
      data: string;
      digest: string;
      mime: string;
      next: null;
      offset: number;
    }>();
    const originalRead = fake.handlers.read;
    let delayedRefReads = 0;
    fake.handlers.read = (raw) => {
      const input = raw as { artifactId?: string };
      if (input.artifactId === "ref-dup") {
        delayedRefReads += 1;
        return readGate.promise;
      }
      return originalRead
        ? originalRead(raw)
        : Promise.reject(new Error("no read"));
    };

    const firstAttach = session.readReference("ref-dup", "Shared.md");
    const secondAttach = session.readReference("ref-dup", "Shared.md");
    readGate.resolve({
      bytes: 25,
      data: btoa("# Shared\n\nReference body."),
      digest: "sha256:ref-dup",
      mime: "text/markdown",
      next: null,
      offset: 0,
    });
    await Promise.all([firstAttach, secondAttach]);
    expect(delayedRefReads, "both concurrent clicks ran read").toBe(2);
    expect(
      session.getSnapshot().references.length,
      "reference attached only once"
    ).toBe(1);

    let createCalls = 0;
    fake.handlers.create = () => {
      createCalls += 1;
      return {
        artifactId: "art-new",
        binding: "bind-new",
        bytes: 12,
        contentId: "cnt-new",
        digest: "sha256:new",
        evidence: "recorded",
        mode: "write",
        path: "new.md",
        retried: false,
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
    };

    session.edit("# Doc A\n\nUnsaved edits.");
    expect(
      await session.createNew("Should Not Discard"),
      "createNew refuses while dirty without force"
    ).toBeNull();
    expect(createCalls, "no artifact created when dirty").toBe(0);
    expect(
      session.getSnapshot().statusMessage,
      "clear dirty warning status message"
    ).toContain("Save or discard unsaved changes");
    expect(session.getSnapshot().draft?.text, "dirty draft untouched").toBe(
      "# Doc A\n\nUnsaved edits."
    );

    const inFlightSave = createDeferred<never>();
    const originalSave = fake.handlers.save;
    let interceptSave = true;
    fake.handlers.save = (raw) => {
      if (interceptSave) {
        interceptSave = false;
        saves.push(raw as Record<string, unknown>);
        return inFlightSave.promise;
      }
      return originalSave
        ? originalSave(raw)
        : Promise.reject(new Error("no save"));
    };

    const firstSave = session.save();
    expect(session.getSnapshot().saving, "save in flight").toBe(true);
    session.edit("# Doc A\n\nTyped while saving.");
    inFlightSave.reject(
      new GatewayRelayError("transport-closed", "Disconnected mid-save")
    );
    expect(await firstSave, "uncertain save returns null").toBeNull();

    const retrySave = await session.save();
    expect(retrySave?.kind, "retry save succeeds").toBe("saved");
    expect(
      saves[1]?.request,
      "edit during in-flight save preserved retained request ID"
    ).toBe(saves[0]?.request);
    expect(saves[1]?.retry, "retry marked true").toBe(true);

    fake.queueWatchStream();
    await session.open("bind-doc-a");
    expect(
      session.getSnapshot().references,
      "opening a document clears previous references"
    ).toEqual([]);

    session.dispose();
  });
});
