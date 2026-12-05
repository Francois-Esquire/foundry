import type {
  BoundArtifact,
  CreatedArtifact,
  SaveAnswer,
} from "@foundry/agentic-kit/draft";
import { createDeferred } from "@foundry/agentic-kit/testing";
import {
  type AgentRunResult,
  GatewayRelayError,
} from "@foundry/agentic-kit/view";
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
    isCommandActiveOrProposed: () => commands.store.isBusyOrUndecided(),
    onBaseChanged: (snap) => commands.store.markStaleIfChanged(snap),
    onExternalChange: (reason) => commands.store.markStale(reason),
    reconnectDelay: () => Promise.resolve(),
  });
  commands = createDocumentCommands({ gateway: ctx.fake.client, session });
  return { ...ctx, commands, session };
}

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

    session.edit("# Title\n\nUser typed something new.");

    aiStream1.push({ text: "Updated line.", type: "finish" });
    aiStream1.complete();
    await run1;

    expect(
      commands.store.getSnapshot().status,
      "marked stale on completion"
    ).toBe("stale");
    const blocked = await commands.acceptSelected();
    expect(blocked.ok, "stale proposal cannot be accepted").toBe(false);

    const aiStream2 = fake.queueAiStream();
    session.setSelection({ end: 35, start: 9 });
    const run2 = commands.rerun();
    aiStream2.push({ text: "Polished user text.", type: "finish" });
    aiStream2.complete();
    await run2;

    expect(commands.store.getSnapshot().status, "rerun is fresh proposed").toBe(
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

    expect(
      commands.store.getSnapshot().status,
      "answer status on read-only"
    ).toBe("answer");
    expect(
      commands.store.getSnapshot().companions.length,
      "companion allowed"
    ).toBe(1);
    const created = await commands.store.createCompanion(0);
    expect(created?.status, "companion created independently").toBe("created");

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

    expect(
      commands.store.getSnapshot().status,
      "read-only draft edit rejected"
    ).toBe("failed");
    expect(commands.store.getSnapshot().error?.code).toBe("read-only");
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

    const snap = commands.store.getSnapshot();
    expect(snap.status, "valid op still produces proposal").toBe("proposed");
    expect(
      snap.proposal?.changes.length,
      "only 1 valid non-overlapping edit"
    ).toBe(1);
    expect(snap.rejectedLines.length, "4 bad lines recorded cleanly").toBe(4);
    session.dispose();
  });

  it("fails malformed fenced JSON at start or after prose as invalid-proposal instead of an answer", async () => {
    const { commands, fake, session } = createWiredSession({
      text: "# One\n\nBody paragraph.",
    });
    fake.queueWatchStream();
    await session.open();

    const cases = [
      {
        execution: "exec-fence-start",
        label: "broken fenced JSON at start",
        text: ["```json", "{not valid json", "```"].join("\n"),
      },
      {
        execution: "exec-fence-prose",
        label: "unclosed fenced JSON after prose",
        text: [
          "Here are the edits to apply:",
          "```json",
          JSON.stringify({ block: "b2", op: "replace", text: "Updated." }),
        ].join("\n"),
      },
      {
        execution: "exec-fence-schema",
        label: "invalid schema inside fenced JSON after prose",
        text: [
          "Applying requested update.",
          "```json",
          JSON.stringify({
            block: "b2",
            extra: true,
            op: "replace",
            text: "Updated.",
          }),
          "```",
        ].join("\n"),
      },
    ];

    for (const item of cases) {
      fake.queueAgentRun(() => ({
        execution: item.execution,
        retried: false,
        status: "running",
      }));
      const stream = fake.queueAgentStream(item.execution);
      const run = commands.submit("Edit body");
      stream.push({
        execution: item.execution,
        kind: "status",
        status: "complete",
        text: item.text,
      });
      stream.complete();
      await run;

      const snap = commands.store.getSnapshot();
      expect(snap.status, `${item.label} fails rather than answer`).toBe(
        "failed"
      );
      expect(snap.error?.code, `${item.label} error code`).toBe(
        "invalid-proposal"
      );
      expect(
        snap.rejectedLines.length,
        `${item.label} preserves rejectedLines`
      ).toBeGreaterThan(0);
      expect(snap.answer, `${item.label} does not produce answer`).toBeNull();
      commands.store.discard();
    }
    session.dispose();
  });

  it("cancels sweeping command by { request } before execution id arrives", async () => {
    const { commands, fake, session } = createWiredSession();
    fake.queueWatchStream();
    await session.open();

    const runStarted = createDeferred<void>();
    const runGate = createDeferred<AgentRunResult>();
    fake.queueAgentRun(() => {
      runStarted.resolve();
      return runGate.promise;
    });

    const run = commands.submit("Long sweeping rewrite");
    await runStarted.promise;
    await commands.store.cancel();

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
    expect(
      commands.store.getSnapshot().status,
      "failed/cancelled settled"
    ).toBe("failed");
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
      expect(commands.store.getSnapshot().error?.code, `code ${code}`).toBe(
        code
      );
      expect(
        commands.store.getSnapshot().error?.message,
        `msg ${code}`
      ).toContain(expectedSnippet);
      commands.store.discard();
    }
    session.dispose();
  });

  it("handles save conflict keepMine/takeTheirs and preserves retained request ID on retry", async () => {
    const { doc, fake, saves, session } = createWiredSession({
      text: "# Doc\n\nV1",
    });
    fake.queueWatchStream();
    await session.open();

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

  it("discards late save/createNew/saveAsCopy responses after switching documents and retains create request IDs on retry", async () => {
    const { fake, session } = createWiredSession({
      binding: "bind-a",
      contentId: "cnt-a1",
      digest: "sha256:a1",
      name: "DocA.md",
      path: "doc-a.md",
      text: "# Doc A\n\nOriginal A.",
    });

    const docs = new Map<
      string,
      {
        readonly artifactId: string;
        readonly binding: string;
        readonly contentId: string;
        readonly digest: string;
        readonly name: string;
        readonly path: string;
        readonly text: string;
      }
    >([
      [
        "bind-a",
        {
          artifactId: "art-a",
          binding: "bind-a",
          contentId: "cnt-a1",
          digest: "sha256:a1",
          name: "DocA.md",
          path: "doc-a.md",
          text: "# Doc A\n\nOriginal A.",
        },
      ],
      [
        "bind-b",
        {
          artifactId: "art-b",
          binding: "bind-b",
          contentId: "cnt-b1",
          digest: "sha256:b1",
          name: "DocB.md",
          path: "doc-b.md",
          text: "# Doc B\n\nOriginal B.",
        },
      ],
      [
        "bind-c",
        {
          artifactId: "art-c",
          binding: "bind-c",
          contentId: "cnt-c1",
          digest: "sha256:c1",
          name: "DocC.md",
          path: "doc-c.md",
          text: "# Doc C\n\nOriginal C.",
        },
      ],
    ]);

    fake.handlers.binding = (raw): BoundArtifact => {
      const { binding } = raw as { binding: string };
      const entry = docs.get(binding);
      if (!entry) {
        throw new Error(`Unknown binding ${binding}`);
      }
      return {
        artifactId: entry.artifactId,
        binding: entry.binding,
        contentId: entry.contentId,
        entry: {
          bytes: entry.text.length,
          digest: entry.digest,
          mime: "text/markdown",
          path: entry.path,
        },
        mode: "write",
        name: entry.name,
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
    };
    fake.handlers.read = (raw) => {
      const { binding } = raw as { binding: string };
      const entry = docs.get(binding);
      if (!entry) {
        throw new Error(`Unknown binding ${binding}`);
      }
      return {
        bytes: entry.text.length,
        data: btoa(entry.text),
        digest: entry.digest,
        mime: "text/markdown",
        next: null,
        offset: 0,
      };
    };

    fake.queueWatchStream();
    await session.open("bind-a");
    session.edit("# Doc A\n\nEdited A.");

    const lateSaveGate = createDeferred<SaveAnswer>();
    fake.handlers.save = () => lateSaveGate.promise;
    const lateSave = session.save();
    expect(session.getSnapshot().saving, "save A in flight").toBe(true);

    fake.queueWatchStream();
    await session.open("bind-b");
    expect(session.getSnapshot(), "switched cleanly to Doc B").toMatchObject({
      binding: "bind-b",
      dirty: false,
      saving: false,
      statusMessage: "Saved",
    });

    lateSaveGate.resolve({
      bytes: 19,
      contentId: "cnt-a2",
      digest: "sha256:a2",
      evidence: "recorded",
      kind: "saved",
      retried: false,
      updatedAt: "2026-01-01T00:02:00.000Z",
    });
    expect(await lateSave, "late save settlement discarded").toBeNull();
    expect(
      session.getSnapshot(),
      "Doc B untouched after late Doc A save"
    ).toMatchObject({
      binding: "bind-b",
      dirty: false,
      draft: {
        base: { contentId: "cnt-b1", digest: "sha256:b1" },
        text: "# Doc B\n\nOriginal B.",
      },
      saving: false,
      statusMessage: "Saved",
    });

    const lateSaveOnNewGate = createDeferred<SaveAnswer>();
    fake.handlers.save = () => lateSaveOnNewGate.promise;
    session.edit("# Doc B\n\nEdited B.");
    const lateSaveBeforeNew = session.save();

    const createInputs: Record<string, unknown>[] = [];
    let failCreateOnce = true;
    fake.handlers.create = (raw): CreatedArtifact => {
      const input = raw as Record<string, unknown>;
      createInputs.push(input);
      if (failCreateOnce) {
        failCreateOnce = false;
        throw new GatewayRelayError("transport-closed", "Disconnected");
      }
      docs.set("bind-new", {
        artifactId: "art-new",
        binding: "bind-new",
        contentId: "cnt-new-1",
        digest: "sha256:new-1",
        name: String(input.name),
        path: String(input.path),
        text: String(input.content),
      });
      return {
        artifactId: "art-new",
        binding: "bind-new",
        bytes: String(input.content).length,
        contentId: "cnt-new-1",
        digest: "sha256:new-1",
        evidence: "recorded",
        mode: "write",
        path: String(input.path),
        retried: false,
        updatedAt: "2026-01-01T00:03:00.000Z",
      };
    };

    expect(
      await session.createNew("Fresh Note", { force: true }),
      "transient createNew fails"
    ).toBeNull();
    fake.queueWatchStream();
    const created = await session.createNew("Fresh Note", { force: true });
    expect(created?.binding, "createNew retry succeeded").toBe("bind-new");
    expect(createInputs[1]?.request, "createNew retained request ID").toBe(
      createInputs[0]?.request
    );

    lateSaveOnNewGate.reject(new Error("late failure from Doc B"));
    expect(
      await lateSaveBeforeNew,
      "late save rejection discarded after createNew"
    ).toBeNull();
    expect(
      session.getSnapshot(),
      "new document untouched after late save failure"
    ).toMatchObject({
      binding: "bind-new",
      draft: {
        base: { contentId: "cnt-new-1", digest: "sha256:new-1" },
        text: "# Fresh Note\n",
      },
      saving: false,
      statusMessage: "Saved",
    });

    const copyInputs: Record<string, unknown>[] = [];
    let failCopyOnce = true;
    fake.handlers.create = (raw): CreatedArtifact => {
      const input = raw as Record<string, unknown>;
      copyInputs.push(input);
      if (failCopyOnce) {
        failCopyOnce = false;
        throw new GatewayRelayError("transport-closed", "Disconnected");
      }
      return {
        artifactId: "art-copy",
        binding: null,
        bytes: String(input.content).length,
        contentId: "cnt-copy-1",
        digest: "sha256:copy-1",
        evidence: "recorded",
        mode: "write",
        path: String(input.path),
        retried: false,
        updatedAt: "2026-01-01T00:04:00.000Z",
      };
    };

    expect(
      await session.saveAsCopy("Fresh Backup"),
      "transient saveAsCopy fails"
    ).toBeNull();
    const copied = await session.saveAsCopy("Fresh Backup");
    expect(copied?.path, "saveAsCopy retry succeeded").toBe("fresh-backup.md");
    expect(copyInputs[1]?.request, "saveAsCopy retained request ID").toBe(
      copyInputs[0]?.request
    );

    const lateCopyGate = createDeferred<CreatedArtifact>();
    fake.handlers.create = () => lateCopyGate.promise;
    const lateCopy = session.saveAsCopy("Late Copy");
    fake.queueWatchStream();
    await session.open("bind-c");
    lateCopyGate.resolve({
      artifactId: "art-late-copy",
      binding: null,
      bytes: 12,
      contentId: "cnt-lc",
      digest: "sha256:lc",
      evidence: "recorded",
      mode: "write",
      path: "late-copy.md",
      retried: false,
      updatedAt: "2026-01-01T00:05:00.000Z",
    });
    expect(await lateCopy, "late saveAsCopy discarded after switch").toBeNull();
    expect(session.getSnapshot().statusMessage, "Doc C status intact").toBe(
      "Saved"
    );
    session.dispose();
  });

  it("invalidates pending proposals on external watch, blocks accept while newer is unresolved, and rechecks command protection before auto-reload", async () => {
    const { commands, doc, fake, session } = createWiredSession({
      text: "# Spec\n\nOriginal paragraph.",
    });
    const watchStream = fake.queueWatchStream();
    await session.open();

    const aiStream = fake.queueAiStream();
    session.setSelection({ end: 27, start: 8 });
    const run = commands.submit("Tighten paragraph");
    aiStream.push({ text: "Tighter paragraph.", type: "finish" });
    aiStream.complete();
    await run;

    expect(commands.store.getSnapshot().status, "proposal ready").toBe(
      "proposed"
    );
    const proposalBase = commands.store.getSnapshot().proposal?.base;
    const proposalChanges =
      commands.store.getSnapshot().proposal?.changes ?? [];

    doc.contentId = "cnt-v2";
    doc.digest = "sha256:v2";
    doc.text = "# Spec\n\nExternally updated paragraph.";
    const newerObserved = waitForSession(
      session,
      () => session.getSnapshot().draft?.newer?.contentId === "cnt-v2"
    );
    watchStream.push({
      contentId: "cnt-v2",
      entry: { digest: "sha256:v2" },
      kind: "change",
    });
    await newerObserved;

    expect(
      commands.store.getSnapshot().status,
      "watch immediately marked pending proposal stale"
    ).toBe("stale");
    expect(
      session.getSnapshot().draft?.text,
      "draft preserved during active/stale proposal"
    ).toBe("# Spec\n\nOriginal paragraph.");
    expect(
      (await commands.acceptSelected()).ok,
      "acceptSelected blocked while proposal stale / newer unresolved"
    ).toBe(false);
    expect(
      proposalBase
        ? session.acceptChanges(proposalBase, proposalChanges).ok
        : false,
      "session.acceptChanges directly rejects unresolved draft.newer"
    ).toBe(false);

    await session.reload();
    expect(
      session.getSnapshot().draft?.text,
      "explicit reload loads v2 even while proposal was stale"
    ).toBe("# Spec\n\nExternally updated paragraph.");
    expect(
      session.getSnapshot().draft?.newer,
      "newer cleared after reload"
    ).toBeNull();
    commands.store.discard();

    const reloadGate = createDeferred<BoundArtifact>();
    const originalBinding = fake.handlers.binding;
    let interceptNextBinding = true;
    fake.handlers.binding = (raw) => {
      if (interceptNextBinding) {
        interceptNextBinding = false;
        return reloadGate.promise;
      }
      return originalBinding
        ? originalBinding(raw)
        : Promise.reject(new Error("no binding"));
    };

    doc.contentId = "cnt-v3";
    doc.digest = "sha256:v3";
    doc.text = "# Spec\n\nThird external version.";
    const watchStartedReload = waitForSession(
      session,
      () => session.getSnapshot().draft?.newer?.contentId === "cnt-v3"
    );
    watchStream.push({
      contentId: "cnt-v3",
      entry: { digest: "sha256:v3" },
      kind: "change",
    });
    await watchStartedReload;

    fake.queueAgentRun(() => ({
      execution: "exec-mid-reload",
      retried: false,
      status: "running",
    }));
    const midStream = fake.queueAgentStream("exec-mid-reload");
    const midRun = commands.submit("Summarize spec", { scope: "document" });
    await Promise.resolve();

    reloadGate.resolve({
      artifactId: doc.artifactId,
      binding: doc.binding,
      contentId: doc.contentId,
      entry: {
        bytes: doc.text.length,
        digest: doc.digest,
        mime: "text/markdown",
        path: doc.path,
      },
      mode: "write",
      name: doc.name,
      updatedAt: "2026-01-01T00:05:00.000Z",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(
      session.getSnapshot().draft?.text,
      "auto-reload rechecked command protection and did not clobber draft"
    ).toBe("# Spec\n\nExternally updated paragraph.");
    expect(
      session.getSnapshot().draft?.newer?.contentId,
      "newer retained for manual reload"
    ).toBe("cnt-v3");

    midStream.push({
      execution: "exec-mid-reload",
      kind: "status",
      status: "complete",
      text: JSON.stringify({ block: "b2", op: "replace", text: "Clobbered?" }),
    });
    midStream.complete();
    await midRun;
    expect(
      commands.store.getSnapshot().status,
      "mid-reload command marked stale on completion"
    ).toBe("stale");
    session.dispose();
  });

  it("distinguishes Retry (same request ID) from Re-run (fresh request ID + latest draft) and ensures pre-run failure never replays prior run", async () => {
    const { commands, fake, session } = createWiredSession({
      text: "# Plan\n\nAlpha version.",
    });
    fake.queueWatchStream();
    await session.open();

    fake.queueAgentRun(() => {
      throw new GatewayRelayError("transport-closed", "Temporary glitch");
    });
    await commands.submit("Polish plan", { scope: "document" });
    expect(commands.store.getSnapshot().status, "transient failure").toBe(
      "failed"
    );
    const failedRequestId = fake.agentRuns[0]?.request;
    expect(failedRequestId, "request id recorded").toBeTruthy();

    fake.queueAgentRun(() => ({
      execution: "exec-retry-ok",
      retried: true,
      status: "running",
    }));
    const retryStream = fake.queueAgentStream("exec-retry-ok");
    const retryRun = commands.store.retry();
    retryStream.push({
      execution: "exec-retry-ok",
      kind: "status",
      status: "complete",
      text: JSON.stringify({ block: "b2", op: "replace", text: "Beta." }),
    });
    retryStream.complete();
    await retryRun;

    expect(fake.agentRuns[1]?.request, "Retry reused same request ID").toBe(
      failedRequestId
    );
    expect(
      commands.store.getSnapshot().status,
      "proposal ready after retry"
    ).toBe("proposed");

    session.edit("# Plan\n\nGamma latest manual edit.");
    expect(
      commands.store.getSnapshot().status,
      "edit made proposal stale"
    ).toBe("stale");

    fake.queueAgentRun(() => ({
      execution: "exec-rerun-fresh",
      retried: false,
      status: "running",
    }));
    const rerunStream = fake.queueAgentStream("exec-rerun-fresh");
    const rerunPromise = commands.rerun();
    rerunStream.push({
      execution: "exec-rerun-fresh",
      kind: "status",
      status: "complete",
      text: JSON.stringify({
        block: "b2",
        op: "replace",
        text: "Gamma polished.",
      }),
    });
    rerunStream.complete();
    await rerunPromise;

    const [, , rerunInput] = fake.agentRuns;
    expect(rerunInput?.request, "Re-run allocated fresh request ID").not.toBe(
      failedRequestId
    );
    expect(
      rerunInput?.prompt,
      "Re-run rebuilt prompt against latest document text"
    ).toContain("Gamma latest manual edit.");

    const runCountBeforeInvalid = fake.agentRuns.length;
    await commands.submit("x".repeat(MAX_HOST_PROMPT_CHARS + 100), {
      scope: "document",
    });
    expect(
      commands.store.getSnapshot().status,
      "pre-run error fails command"
    ).toBe("failed");
    expect(
      commands.store.getSnapshot().error?.code,
      "invalid-input error code"
    ).toBe("invalid-input");
    expect(
      commands.store.getSnapshot().request,
      "pre-run failure has no request"
    ).toBeNull();

    await commands.store.retry();
    expect(
      fake.agentRuns.length,
      "retry after pre-run failure never replays an older run"
    ).toBe(runCountBeforeInvalid);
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
