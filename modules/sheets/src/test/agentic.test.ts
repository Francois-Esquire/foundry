import {
  createDeferred,
  createFakeGateway,
} from "@foundry/agentic-kit/testing";
import type { AgentRunResult } from "@foundry/agentic-kit/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { auditWorkbookErrors } from "../agentic/audit";
import { createSheetCommands } from "../agentic/sheet-commands";
import type {
  ReferenceArtifactContent,
  ReferenceArtifactSummary,
  WorkbookHost,
} from "../editor/host";
import { EditorSession } from "../editor/session";
import { WORKBOOK_MIME } from "../workbook/file";
import { Workbook } from "../workbook/workbook";
import { FakeHost, workbookFile } from "./helpers/host";
import { workbooks } from "./helpers/workbooks";

const sessions: EditorSession[] = [];
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
  for (const session of sessions.splice(0)) {
    session.close();
  }
  vi.restoreAllMocks();
});

async function setup(options?: {
  cells?: Record<string, string>;
  extraSheets?: readonly string[];
  references?: readonly (ReferenceArtifactSummary & { text: string })[];
  writable?: boolean;
}) {
  const wb = workbooks.create();
  const initialCells = options?.cells ?? {
    A1: "Item",
    A2: "Rent",
    A3: "Food",
    B1: "Cost",
    B2: "1000",
    B3: "500",
    C1: "=1/0",
  };
  for (const [cell, contents] of Object.entries(initialCells)) {
    wb.enter({ cell, sheet: "Sheet1" }, contents);
  }
  for (const sheetName of options?.extraSheets ?? []) {
    wb.addSheet(sheetName);
  }
  const initialText = wb.toFile();
  wb.close();

  const host: FakeHost & Partial<WorkbookHost> = new FakeHost(initialText);
  host.writable = options?.writable ?? true;

  const copies: Array<{ name: string; text: string }> = [];
  const refList = options?.references ?? [];
  host.createCopy = async (name: string, text: string) => {
    copies.push({ name, text });
    return {
      artifactId: `copy-${String(copies.length)}`,
      name,
      path: `${name.toLowerCase().replace(/\s+/g, "-")}.workbook.json`,
    };
  };
  host.listReferences = async () =>
    refList.map(({ artifactId, mime, name, path }) => ({
      artifactId,
      mime,
      name,
      path,
    }));
  host.readReference = async (
    artifactId: string
  ): Promise<ReferenceArtifactContent> => {
    const found = refList.find((item) => item.artifactId === artifactId);
    if (!found) {
      throw new Error(`Missing reference ${artifactId}`);
    }
    return {
      artifactId: found.artifactId,
      mime: found.mime,
      name: found.name,
      text: found.text,
    };
  };

  const gateway = createFakeGateway();
  const session = new EditorSession(host, workbooks, "binding");
  sessions.push(session);
  await session.start();
  const commands = createSheetCommands(session, gateway.client);
  cleanups.push(commands.connect());
  return { commands, copies, gateway, host, session };
}

describe("Agentic Sheets domain sweep", () => {
  it("runs inline formula preview + discard, sweeping summary tab + off-grid preview + companion report + atomic accept + save + copy", async () => {
    const { commands, copies, gateway, host, session } = await setup({
      references: [
        {
          artifactId: "ref-notes",
          mime: "text/markdown",
          name: "Budget Policy.md",
          path: "budget-policy.md",
          text: "# Policy\nInclude a 10% contingency reserve.",
        },
      ],
    });

    const initialView = session.getSnapshot().workbook;
    expect(initialView).toBeDefined();
    if (initialView) {
      const audit = auditWorkbookErrors(initialView);
      expect(audit.totalErrors, "initial formula error count").toBe(1);
      expect(audit.errors[0]).toMatchObject({
        cell: "C1",
        error: "#DIV/0!",
        sheet: "Sheet1",
      });
    }

    const inlineStream = gateway.queueAiStream();
    const inlineRun = commands.submit({
      instruction: "Add a total formula in B4",
      scope: { end: "B4", kind: "range", sheet: "Sheet1", start: "B2" },
    });
    inlineStream.push({
      text: "Computing range sum.\n",
      type: "delta",
    });
    inlineStream.push({
      text: [
        "Computing range sum.",
        '{"kind":"set-cell","sheet":"Sheet1","cell":"B4","contents":"=SUM(B2:B3)"}',
      ].join("\n"),
      type: "finish",
    });
    inlineStream.complete();
    await inlineRun;

    const inlineSnap = commands.store.getSnapshot();
    expect(inlineSnap.status, "inline proposal ready").toBe("proposed");
    expect(inlineSnap.transport, "inline transport recorded").toBe("inline");
    expect(inlineSnap.proposal?.prepared.preview.totalCellsChanged).toBe(1);
    const b4Change = inlineSnap.proposal?.prepared.preview.cellChanges.find(
      (c) => c.cell === "B4"
    );
    expect(b4Change?.afterValue, "inline calculated B4 value").toEqual({
      kind: "number",
      value: 1500,
    });
    expect(session.getSnapshot().dirty, "draft untouched before accept").toBe(
      false
    );

    const closeSpy = vi.spyOn(Workbook.prototype, "close");
    commands.store.discard();
    expect(closeSpy, "discarded candidate closed").toHaveBeenCalledTimes(1);
    expect(session.getSnapshot().contentRevision, "revision unchanged").toBe(1);

    const refs = await session.listReferences();
    expect(refs).toHaveLength(1);
    const loadedRef = await session.readReference("ref-notes");

    const agentStream = gateway.queueAgentStream("exec-sweep");
    gateway.queueAgentRun(() => ({
      execution: "exec-sweep",
      retried: false,
      status: "queued",
    }));

    const sweepRun = commands.submit({
      instruction: "Create a Summary tab and audit report",
      references: [loadedRef],
      scope: { kind: "workbook" },
    });

    await vi.waitFor(() => expect(gateway.agentRuns).toHaveLength(1));
    expect(gateway.agentRuns[0]?.prompt).toContain("Budget Policy");
    expect(gateway.agentRuns[0]?.prompt).toContain("#DIV/0!");

    agentStream.push({ execution: "exec-sweep", kind: "step", step: 1 });
    agentStream.push({
      delta: "Building Summary tab and resolving C1 error.\n",
      execution: "exec-sweep",
      kind: "delta",
    });
    agentStream.push({
      execution: "exec-sweep",
      kind: "status",
      status: "complete",
      text: [
        "Building Summary tab and resolving C1 error.",
        '{"kind":"set-cell","sheet":"Sheet1","cell":"C1","contents":"=B2+B3"}',
        '{"kind":"set-cell","sheet":"Sheet1","cell":"AA105","contents":"=C1*0.1"}',
        '{"kind":"add-sheet","name":"Summary"}',
        '{"kind":"set-cell","sheet":"Summary","cell":"A1","contents":"Total"}',
        '{"kind":"set-cell","sheet":"Summary","cell":"B1","contents":"=SUM(Sheet1!B2:B3)"}',
        '{"kind":"create","name":"Formula Audit.md","mime":"text/markdown","content":"# Audit\\nFixed Sheet1!C1 #DIV/0!."}',
      ].join("\n"),
    });
    agentStream.complete();
    await sweepRun;

    const sweepSnap = commands.store.getSnapshot();
    expect(sweepSnap.status, "sweeping proposal ready").toBe("proposed");
    expect(sweepSnap.transport, "sweeping transport recorded").toBe("sweeping");
    const preview = sweepSnap.proposal?.prepared.preview;
    expect(preview?.structureChanges).toEqual([
      { kind: "added", sheet: "Summary" },
    ]);
    expect(preview?.offGridCount, "off-grid cell counted").toBe(1);
    expect(
      preview?.cellChanges.find((c) => c.cell === "AA105"),
      "off-grid cell flagged"
    ).toMatchObject({
      afterValue: { kind: "number", value: 150 },
      offGrid: true,
    });
    expect(preview?.resolvedErrors, "C1 error resolved").toHaveLength(1);
    expect(preview?.newErrors, "zero new errors").toHaveLength(0);
    expect(
      preview?.cellChanges.find((c) => c.sheet === "Summary" && c.cell === "B1")
        ?.afterValue
    ).toEqual({ kind: "number", value: 1500 });
    expect(sweepSnap.companions).toHaveLength(1);

    const createdCompanion = await commands.store.createCompanion(0);
    expect(createdCompanion).toMatchObject({
      artifactId: "art-1",
      name: "Formula Audit.md",
      status: "created",
    });

    let publishCount = 0;
    const unsub = session.subscribe(() => {
      publishCount += 1;
    });
    const accepted = await commands.accept();
    unsub();
    expect(accepted, "proposal accepted").toBe(true);
    expect(publishCount, "single atomic publish").toBe(1);
    expect(
      session.getSnapshot().contentRevision,
      "revision incremented once"
    ).toBe(2);
    expect(session.getSnapshot().dirty, "draft dirty after accept").toBe(true);
    expect(
      session.getSnapshot().workbook?.value({ cell: "B1", sheet: "Summary" })
    ).toEqual({ kind: "number", value: 1500 });

    await session.save();
    expect(host.saves, "fenced save recorded").toHaveLength(1);
    expect(session.getSnapshot().dirty, "clean after save").toBe(false);

    const copy = await session.saveAsCopy("Budget Snapshot");
    expect(copy.name).toBe("Budget Snapshot");
    expect(copies).toHaveLength(1);
    expect(session.getSnapshot().binding, "active binding unchanged").toBe(
      "binding"
    );
  });
});

describe("Agentic Sheets safety and behavioral regressions", () => {
  it("invalidates proposals on manual edit and guards watch against silent auto-reload", async () => {
    const { commands, gateway, host, session } = await setup();

    const firstStream = gateway.queueAiStream();
    const run1 = commands.submit({
      instruction: "Set A2 to 2000",
      scope: { end: "A2", kind: "range", sheet: "Sheet1", start: "A2" },
    });
    firstStream.push({
      text: '{"kind":"set-cell","sheet":"Sheet1","cell":"A2","contents":"2000"}',
      type: "finish",
    });
    firstStream.complete();
    await run1;

    expect(commands.store.getSnapshot().status, "proposed ready").toBe(
      "proposed"
    );

    const closeSpy = vi.spyOn(Workbook.prototype, "close");
    session.apply({
      cell: "B2",
      contents: "1200",
      kind: "enter",
      sheet: "Sheet1",
    });
    expect(commands.store.getSnapshot().status, "stale after manual edit").toBe(
      "stale"
    );
    expect(closeSpy, "stale candidate closed").toHaveBeenCalledTimes(1);

    await session.save();
    const secondStream = gateway.queueAiStream();
    const run2 = commands.submit({
      instruction: "Set B3 to 600",
      scope: { end: "B3", kind: "range", sheet: "Sheet1", start: "B3" },
    });
    secondStream.push({
      text: '{"kind":"set-cell","sheet":"Sheet1","cell":"B3","contents":"600"}',
      type: "finish",
    });
    secondStream.complete();
    await run2;
    expect(commands.store.getSnapshot().status).toBe("proposed");

    host.saveElsewhere(workbookFile({ B2: "9999" }));
    await vi.waitFor(() => expect(session.getSnapshot().newer).toBe(true));
    expect(
      session.getSnapshot().workbook?.contents({ cell: "B2", sheet: "Sheet1" }),
      "watch guard kept live workbook from auto-reloading"
    ).toBe("1200");
    expect(
      commands.store.getSnapshot().status,
      "external watch marks stale"
    ).toBe("stale");
  });

  it("ignores submit and rerun while a command is active without aborting or failing the active run", async () => {
    const { commands, gateway } = await setup();

    const activeStream = gateway.queueAiStream();
    const activeRun = commands.submit({
      instruction: "Set B4 to sum",
      scope: { end: "B4", kind: "range", sheet: "Sheet1", start: "B2" },
    });
    activeStream.push({ text: "Working...\n", type: "delta" });
    await vi.waitFor(() =>
      expect(commands.store.getSnapshot().status).toBe("running")
    );

    const invalidSubmit = await commands.submit({
      instruction: "   ",
      scope: { kind: "workbook" },
    });
    expect(invalidSubmit, "invalid submit refused while active").toBe(false);
    expect(
      commands.store.getSnapshot().status,
      "active run untouched by invalid submit"
    ).toBe("running");

    const secondSubmit = await commands.submit({
      instruction: "Overwrite A1",
      scope: { end: "A1", kind: "range", sheet: "Sheet1", start: "A1" },
    });
    expect(secondSubmit, "second submit refused while active").toBe(false);
    expect(
      commands.store.getSnapshot().status,
      "active run untouched by valid submit"
    ).toBe("running");

    await commands.rerun({ scope: { kind: "workbook" } });
    expect(gateway.aiInputs, "no extra AI calls while active").toHaveLength(1);
    expect(gateway.agentRuns, "no extra agent calls while active").toHaveLength(
      0
    );

    activeStream.push({
      text: '{"kind":"set-cell","sheet":"Sheet1","cell":"B4","contents":"=SUM(B2:B3)"}',
      type: "finish",
    });
    activeStream.complete();
    expect(await activeRun, "original submit resolves true").toBe(true);
    expect(commands.store.getSnapshot().status).toBe("proposed");
    expect(commands.store.getSnapshot().prompt).toBe("Set B4 to sum");
  });

  it("fails cleanly on malformed fenced JSON at start and after prose instead of treating it as a no-op answer", async () => {
    const { commands, gateway } = await setup();

    const fenceAtStart = gateway.queueAiStream();
    const runStart = commands.submit({
      instruction: "Update A2",
      scope: { end: "A2", kind: "range", sheet: "Sheet1", start: "A2" },
    });
    fenceAtStart.push({
      text: "```json\n{not valid json\n```",
      type: "finish",
    });
    fenceAtStart.complete();
    await runStart;

    expect(
      commands.store.getSnapshot().status,
      "malformed fence at start fails"
    ).toBe("failed");
    expect(commands.store.getSnapshot().error?.code).toBe("invalid-proposal");
    expect(commands.store.getSnapshot().rejectedLines).toHaveLength(1);

    const fenceAfterProse = gateway.queueAiStream();
    const runProse = commands.submit({
      instruction: "Update A2",
      scope: { end: "A2", kind: "range", sheet: "Sheet1", start: "A2" },
    });
    fenceAfterProse.push({
      text: [
        "Updating A2 as requested:",
        "```json",
        '{"kind":"set-cell","sheet":"Sheet1","cell":"A2","contents":"2000"',
      ].join("\n"),
      type: "finish",
    });
    fenceAfterProse.complete();
    await runProse;

    expect(
      commands.store.getSnapshot().status,
      "unclosed fence after prose fails"
    ).toBe("failed");
    expect(commands.store.getSnapshot().error?.code).toBe("invalid-proposal");
    expect(commands.store.getSnapshot().rejectedLines).toHaveLength(1);

    const invalidSchemaFence = gateway.queueAiStream();
    const runInvalidSchema = commands.submit({
      instruction: "Update A2",
      scope: { end: "A2", kind: "range", sheet: "Sheet1", start: "A2" },
    });
    invalidSchemaFence.push({
      text: [
        "Applying change:",
        "```json",
        '{"kind":"set-cell","sheet":"Sheet1","cell":"A2","contents":"2000","extra":true}',
        "```",
      ].join("\n"),
      type: "finish",
    });
    invalidSchemaFence.complete();
    await runInvalidSchema;

    expect(
      commands.store.getSnapshot().status,
      "schema-invalid fence after prose fails"
    ).toBe("failed");
    expect(commands.store.getSnapshot().error?.code).toBe("invalid-proposal");
    expect(commands.store.getSnapshot().rejectedLines).toHaveLength(1);
  });

  it("enforces read-only mode: allows audit answer + companion report, rejects workbook edits", async () => {
    const { commands, gateway, session } = await setup({ writable: false });

    const auditStream = gateway.queueAgentStream("exec-ro-1");
    gateway.queueAgentRun(() => ({
      execution: "exec-ro-1",
      retried: false,
      status: "queued",
    }));
    const runAudit = commands.submit({
      instruction: "Explain errors and create a report",
      scope: { kind: "workbook" },
    });
    auditStream.push({
      execution: "exec-ro-1",
      kind: "status",
      status: "complete",
      text: [
        "Cell C1 divides by zero.",
        '{"kind":"create","name":"Audit.md","mime":"text/markdown","content":"# Audit\\nC1 is #DIV/0!"}',
      ].join("\n"),
    });
    auditStream.complete();
    await runAudit;

    expect(
      commands.store.getSnapshot().status,
      "read-only answer allowed"
    ).toBe("answer");
    expect(commands.store.getSnapshot().answer).toContain("divides by zero");
    expect(await commands.store.createCompanion(0)).toMatchObject({
      status: "created",
    });

    const editStream = gateway.queueAiStream();
    const runEdit = commands.submit({
      instruction: "Overwrite A1",
      scope: { end: "A1", kind: "range", sheet: "Sheet1", start: "A1" },
    });
    editStream.push({
      text: '{"kind":"set-cell","sheet":"Sheet1","cell":"A1","contents":"Hacked"}',
      type: "finish",
    });
    editStream.complete();
    await runEdit;

    expect(commands.store.getSnapshot().status, "read-only edit failed").toBe(
      "failed"
    );
    expect(commands.store.getSnapshot().error?.code).toBe("read-only");
    expect(
      session.getSnapshot().workbook?.contents({ cell: "A1", sheet: "Sheet1" })
    ).toBe("Item");
  });

  it("enforces range and sheet command scopes on proposed operations", async () => {
    const { commands, gateway } = await setup({ extraSheets: ["Other"] });

    const outOfRangeStream = gateway.queueAiStream();
    const outOfRangeRun = commands.submit({
      instruction: "Update selection",
      scope: { end: "B2", kind: "range", sheet: "Sheet1", start: "A1" },
    });
    outOfRangeStream.push({
      text: [
        '{"kind":"set-cell","sheet":"Sheet1","cell":"A1","contents":"Ok"}',
        '{"kind":"set-cell","sheet":"Sheet1","cell":"Z99","contents":"Escaped"}',
      ].join("\n"),
      type: "finish",
    });
    outOfRangeStream.complete();
    await outOfRangeRun;

    expect(
      commands.store.getSnapshot().status,
      "Z99 rejected in A1:B2 scope"
    ).toBe("failed");
    expect(commands.store.getSnapshot().error?.code).toBe("out-of-scope");
    expect(commands.store.getSnapshot().error?.message).toContain("Z99");
    expect(commands.store.getSnapshot().rejectedLines).toHaveLength(1);

    const structuralStream = gateway.queueAiStream();
    const structuralRun = commands.submit({
      instruction: "Add a sheet",
      scope: { end: "B2", kind: "range", sheet: "Sheet1", start: "A1" },
    });
    structuralStream.push({
      text: [
        '{"kind":"add-sheet","name":"Injected"}',
        '{"kind":"rename-sheet","sheet":"Sheet1","to":"Renamed"}',
        '{"kind":"remove-sheet","sheet":"Other"}',
      ].join("\n"),
      type: "finish",
    });
    structuralStream.complete();
    await structuralRun;

    expect(
      commands.store.getSnapshot().status,
      "structural ops rejected in range scope"
    ).toBe("failed");
    expect(commands.store.getSnapshot().error?.code).toBe("out-of-scope");
    expect(commands.store.getSnapshot().rejectedLines).toHaveLength(3);

    const crossSheetStream = gateway.queueAgentStream("exec-sheet-reject");
    gateway.queueAgentRun(() => ({
      execution: "exec-sheet-reject",
      retried: false,
      status: "queued",
    }));
    const crossSheetRun = commands.submit({
      instruction: "Edit active sheet only",
      scope: { kind: "sheet", sheet: "Sheet1" },
    });
    crossSheetStream.push({
      execution: "exec-sheet-reject",
      kind: "status",
      status: "complete",
      text: '{"kind":"set-cell","sheet":"Other","cell":"A1","contents":"Cross"}',
    });
    crossSheetStream.complete();
    await crossSheetRun;

    expect(
      commands.store.getSnapshot().status,
      "cross-sheet edit rejected in sheet scope"
    ).toBe("failed");
    expect(commands.store.getSnapshot().error?.code).toBe("out-of-scope");
    expect(commands.store.getSnapshot().error?.message).toContain("Other");

    const validSheetStream = gateway.queueAgentStream("exec-sheet-ok");
    gateway.queueAgentRun(() => ({
      execution: "exec-sheet-ok",
      retried: false,
      status: "queued",
    }));
    const validSheetRun = commands.submit({
      instruction: "Edit active sheet",
      scope: { kind: "sheet", sheet: "Sheet1" },
    });
    validSheetStream.push({
      execution: "exec-sheet-ok",
      kind: "status",
      status: "complete",
      text: '{"kind":"set-cell","sheet":"Sheet1","cell":"Z99","contents":"Allowed"}',
    });
    validSheetStream.complete();
    await validSheetRun;

    expect(
      commands.store.getSnapshot().status,
      "active-sheet edit allowed in sheet scope"
    ).toBe("proposed");
  });

  it("rebuilds prompt against latest workbook with a fresh request ID on stale Re-run, and never replays an earlier command on pre-run failure", async () => {
    const { commands, gateway, session } = await setup();

    const firstStream = gateway.queueAgentStream("exec-stale-1");
    gateway.queueAgentRun(() => ({
      execution: "exec-stale-1",
      retried: false,
      status: "queued",
    }));
    const firstRun = commands.submit({
      instruction: "Summarize total cost",
      scope: { kind: "workbook" },
    });
    firstStream.push({
      execution: "exec-stale-1",
      kind: "status",
      status: "complete",
      text: '{"kind":"set-cell","sheet":"Sheet1","cell":"B4","contents":"=SUM(B2:B3)"}',
    });
    firstStream.complete();
    await firstRun;

    const firstRequestId = gateway.agentRuns[0]?.request;
    expect(firstRequestId).toBeTruthy();
    expect(commands.store.getSnapshot().status).toBe("proposed");

    session.apply({
      cell: "B2",
      contents: "2500",
      kind: "enter",
      sheet: "Sheet1",
    });
    expect(commands.store.getSnapshot().status, "became stale after edit").toBe(
      "stale"
    );

    const rerunStream = gateway.queueAgentStream("exec-stale-2");
    gateway.queueAgentRun(() => ({
      execution: "exec-stale-2",
      retried: false,
      status: "queued",
    }));
    const rerunPromise = commands.rerun();
    await vi.waitFor(() => expect(gateway.agentRuns).toHaveLength(2));

    const [, secondRun] = gateway.agentRuns;
    expect(secondRun?.request, "fresh request ID on Re-run").not.toBe(
      firstRequestId
    );
    expect(
      secondRun?.prompt,
      "prompt rebuilt with fresh workbook cell value"
    ).toContain("B2: 2500");

    rerunStream.push({
      execution: "exec-stale-2",
      kind: "status",
      status: "complete",
      text: '{"kind":"set-cell","sheet":"Sheet1","cell":"B4","contents":"=SUM(B2:B3)"}',
    });
    rerunStream.complete();
    await rerunPromise;

    expect(commands.store.getSnapshot().status).toBe("proposed");
    expect(
      commands.store.getSnapshot().proposal?.prepared.preview.cellChanges[0]
        ?.afterValue
    ).toEqual({ kind: "number", value: 3000 });

    const preRunFailed = await commands.submit({
      instruction: "   ",
      scope: { kind: "workbook" },
    });
    expect(preRunFailed, "empty instruction fails pre-run").toBe(false);
    expect(commands.store.getSnapshot().status).toBe("failed");
    expect(
      commands.store.getSnapshot().request,
      "pre-run failure has no request"
    ).toBeNull();
    expect(commands.store.getSnapshot().error?.code).toBe("invalid-input");

    await commands.store.retry();
    expect(
      gateway.agentRuns,
      "Retry after pre-run failure never replays earlier run"
    ).toHaveLength(2);

    commands.store.discard();
    expect(commands.store.getSnapshot().status, "Dismiss resets to idle").toBe(
      "idle"
    );
  });

  it("cancels by { request } before execution arrives, counts malformed lines, and surfaces toggleOperation errors", async () => {
    const { commands, gateway } = await setup();

    const runGate = createDeferred<AgentRunResult>();
    gateway.queueAgentRun((_input, signal) => {
      signal?.addEventListener("abort", () => {
        runGate.reject(
          Object.assign(new Error("aborted"), { name: "AbortError" })
        );
      });
      return runGate.promise;
    });

    const pendingRun = commands.submit({
      instruction: "Long sweeping update",
      scope: { kind: "workbook" },
    });
    await vi.waitFor(() => expect(gateway.agentRuns).toHaveLength(1));
    const reqId = gateway.agentRuns[0]?.request;
    await commands.store.cancel();
    await pendingRun;

    expect(
      gateway.agentCancels,
      "cancelled by request before execution"
    ).toEqual([{ request: reqId }]);

    const mixedStream = gateway.queueAgentStream("exec-toggle");
    gateway.queueAgentRun(() => ({
      execution: "exec-toggle",
      retried: false,
      status: "queued",
    }));
    const mixedRun = commands.submit({
      instruction: "Add Summary sheet and populate it",
      scope: { kind: "workbook" },
    });
    mixedStream.push({
      execution: "exec-toggle",
      kind: "status",
      status: "complete",
      text: [
        "Creating Summary sheet.",
        "{not valid json",
        '{"kind":"set-cell","sheet":"Sheet1","cell":"B2","contents":"1100","extra":true}',
        `{"kind":"create","name":"Broken.workbook.json","mime":"${WORKBOOK_MIME}","content":"not-json"}`,
        '{"kind":"add-sheet","name":"Summary"}',
        '{"kind":"set-cell","sheet":"Summary","cell":"A1","contents":"=SUM(Sheet1!B2:B3)"}',
      ].join("\n"),
    });
    mixedStream.complete();
    await mixedRun;

    const mixedSnap = commands.store.getSnapshot();
    expect(mixedSnap.status).toBe("proposed");
    expect(
      mixedSnap.rejectedLines,
      "3 malformed/invalid lines counted"
    ).toHaveLength(3);
    expect(
      mixedSnap.companions,
      "broken companion workbook excluded"
    ).toHaveLength(0);

    commands.toggleOperation(0);
    const afterFailedToggle = commands.store.getSnapshot();
    expect(
      afterFailedToggle.proposal?.selectedIndexes,
      "keeps previous valid selection when subset fails"
    ).toEqual([0, 1]);
    expect(
      afterFailedToggle.proposal?.toggleError,
      "surfaces error reason when toggled subset fails"
    ).toContain('There is no sheet named "Summary"');

    const closeSpy = vi.spyOn(Workbook.prototype, "close");
    commands.toggleOperation(1);
    expect(closeSpy, "superseded candidate closed").toHaveBeenCalledTimes(1);
    expect(commands.store.getSnapshot().proposal?.selectedIndexes).toEqual([0]);
    expect(commands.store.getSnapshot().proposal?.toggleError).toBeNull();
  });

  it("explicitly refuses oversized workbooks without truncating or calling the gateway", async () => {
    const hugeCells: Record<string, string> = {};
    for (let row = 1; row <= 400; row += 1) {
      hugeCells[`A${String(row)}`] =
        `Long-entry-row-${String(row)}-${"x".repeat(60)}`;
    }
    const { commands, gateway } = await setup({ cells: hugeCells });

    const submitted = await commands.submit({
      instruction: "Audit the entire workbook",
      scope: { kind: "workbook" },
    });
    expect(submitted, "oversized workbook refused").toBe(false);
    expect(gateway.agentRuns, "zero agent calls").toHaveLength(0);
    expect(gateway.aiInputs, "zero ai calls").toHaveLength(0);
    expect(commands.store.getSnapshot().status).toBe("failed");
    expect(commands.store.getSnapshot().error?.code).toBe("workbook-too-large");
    expect(commands.store.getSnapshot().error?.message).toContain(
      "without truncating"
    );
  });
});
