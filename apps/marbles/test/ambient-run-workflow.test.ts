import { basename } from "node:path";
import {
  agent,
  artifact,
  durable,
  feed,
  observe,
  run,
  schedule,
  step,
  tasks,
  workflow,
  workspace,
} from "@foundry.sh/marbles";
import { Catalog } from "@foundry.sh/marbles/lib";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { releaseEngine, setHost } from "~/authoring/runtime";
import { DatabaseRunStore } from "~/database/runs";
import type { Engine } from "~/lib/engine";
import { startEngine } from "./helpers/engine";
import { openFeed } from "./helpers/feed";
import type { TestMachine } from "./helpers/records";
import { testMachine } from "./helpers/records";
import { temporaryDirectory } from "./helpers/temporary";

const RUN_ID_RE = /^rn-/;

const engines: Engine[] = [];
let machine: TestMachine;

beforeAll(async () => {
  machine = await testMachine();
});

afterAll(() => {
  machine.close();
});

afterEach(async () => {
  const disposed = engines.splice(0);
  await Promise.all(disposed.map((engine) => engine.dispose()));
  for (const engine of disposed) {
    releaseEngine(engine);
  }
});

describe("ambient run, feed, workflow.results, and collapsed domain resources", () => {
  it("exposes failsafe empty-context defaults outside a run and live ambient state inside steps, durable blocks, schedules, and lightweight observers", async () => {
    expect(run.active).toBe(false);
    expect(run.artifact).toBeNull();
    expect(run.id).toBeNull();
    expect(run.path).toBeNull();
    expect(run.signal).toBeNull();
    expect(run.session).toBeNull();
    expect(run.cwd).toBeNull();
    expect(workflow.artifact).toBeNull();
    expect(workflow.id).toBeNull();
    expect(workflow.name).toBeNull();
    expect(workflow.input).toBeNull();
    expect(workflow.results.entries()).toEqual([]);
    expect(workflow.results.byName("missing")).toBeUndefined();
    expect(artifact.id).toBeNull();
    expect(artifact.populated).toBe(false);
    await expect(artifact.files()).resolves.toEqual([]);
    await expect(artifact.read("missing.txt")).resolves.toBeUndefined();
    await expect(artifact.readText("missing.txt")).resolves.toBeUndefined();
    await expect(artifact.latest()).resolves.toBeUndefined();
    await expect(artifact.get()).resolves.toBeNull();
    await expect(artifact.write("a.txt", "hello")).rejects.toThrow(
      "requires an active run"
    );
    expect(() => run.abort("noop")).not.toThrow();
    expect(() => run.stream.write("noop")).not.toThrow();
    expect(() => feed.log("noop")).not.toThrow();
    await expect(run.ask.question({ title: "Outside?" })).rejects.toThrow(
      "requires an active run"
    );
    await expect(run.exec(["echo", "hi"])).rejects.toThrow(
      "requires an active run"
    );
    await expect(feed.post({ title: "Outside" })).rejects.toThrow(
      "requires an active run"
    );
    await expect(
      feed.post({ milestone: true, title: "Outside" })
    ).rejects.toThrow("requires an active run");

    const root = temporaryDirectory("marbles-ambient-");
    const observedTasks: {
      readonly activeInObserver: boolean;
      readonly activeInDurable: boolean;
      readonly durableRunId: string | null;
      readonly idInObserver: string | null;
      readonly type: string;
    }[] = [];
    const observedRuns: string[] = [];
    const logs: string[] = [];

    const helperAgent = agent({ name: "helper", prompt: "Help." });
    const reportArtifact = artifact({ name: "summary", type: "text/plain" });

    const leaf = step("leaf")
      .input(z.object({ label: z.string() }))
      .do(async ({ label }) => {
        const execOut = await run.exec(["sh", "-c", `printf %s ${label}`]);
        return {
          cwd: run.cwd,
          id: run.id,
          stdout: execOut.stdout,
        };
      });

    const main = step("main")
      .input(z.object({ label: z.string() }))
      .do(async ({ label }) => {
        expect(run.active).toBe(true);
        expect(run.id).toMatch(RUN_ID_RE);
        expect(run.signal).toBeInstanceOf(AbortSignal);
        expect(run.session?.id).toBeTruthy();

        feed.log(`starting ${label}`);
        await feed.post({ milestone: true, title: `Started ${label}` });
        const version = await reportArtifact.write({
          "out.txt": `artifact:${label}`,
        });
        await feed.post({
          artifact: version,
          title: "Summary Artifact",
        });
        const latest = await artifact.latest(reportArtifact);
        const readBack = await artifact.readFile(version.id, "out.txt");

        const session = await helperAgent.session();
        const reply = await session.generate(`hi ${label}`);
        const viaStatic = await agent.session(helperAgent);
        const reply2 = await viaStatic.generate("again");

        const childByDef = await run.invoke(leaf, { label });
        const childByName = await run.invoke("leaf", { label: "named" });
        const listed = await run.list({ name: "main" });
        const self = run.id === null ? null : await run.get(run.id);

        const durableInner = await durable("inner", () => ({
          active: run.active,
          id: run.id,
          parentRun: run.id !== null,
        }));

        await tasks.create({ title: `task-${label}` });
        return {
          childByDef,
          childByName,
          durableInner,
          latestText: await latest?.text("out.txt"),
          listedNames: listed.map((item) => item.name),
          readBackContent:
            readBack === null
              ? undefined
              : new TextDecoder().decode(readBack.blob),
          reply: reply.text,
          reply2: reply2.text,
          runId: run.id,
          selfStatus: self?.status,
          workspaceRoot: workspace.current.root,
        };
      });

    const tick = schedule("tick-callback")
      .every("1h")
      .do(() => ({
        active: run.active,
        id: run.id,
      }));

    const onTask = observe(
      tasks,
      async (event) => {
        const activeInObserver = run.active;
        const idInObserver = run.id;
        const inner = await durable(`obs-${event.id}`, () => ({
          active: run.active,
          id: run.id,
        }));
        observedTasks.push({
          activeInDurable: inner.active,
          activeInObserver,
          durableRunId: inner.id,
          idInObserver,
          type: event.type,
        });
      },
      { name: "onTask" }
    );

    const onRun = observe(
      run,
      (event) => {
        observedRuns.push(`${event.type}:${event.data.runId}`);
      },
      { name: "onRun", types: ["run.completed"] }
    );

    const catalog = Catalog.collect([
      helperAgent,
      reportArtifact,
      leaf,
      main,
      tick,
      onTask,
      onRun,
    ]);
    const state = machine.workspace();
    const records = machine.records(state);
    const engine = await startEngine({
      catalog,
      print: (line) => logs.push(line),
      records,
      reply: ({ prompt }) => `ok:${prompt}`,
      root,
      runs: new DatabaseRunStore({
        changes: records.changes,
        database: machine.database.database,
        scope: basename(state),
      }),
      state,
      workspaceId: "ambient-test",
    });
    engines.push(engine);
    setHost(engine, catalog);

    const result = (await run.invoke(main, { label: "alpha" })) as Record<
      string,
      unknown
    >;
    expect(result.reply).toContain("hi alpha");
    expect(result.reply2).toContain("again");
    expect(result.latestText).toBe("artifact:alpha");
    expect(result.readBackContent).toBe("artifact:alpha");
    expect(result.workspaceRoot).toBe(root);
    expect(result.selfStatus).toBe("running");
    expect(result.listedNames).toContain("main");
    expect(result.childByDef).toMatchObject({ stdout: "alpha" });
    expect(result.childByName).toMatchObject({ stdout: "named" });
    expect(result.durableInner).toMatchObject({
      active: true,
      parentRun: true,
    });
    expect(logs.some((line) => line.includes("starting alpha"))).toBe(true);

    const tickTarget = catalog.definitions.get("tick-callback");
    expect(tickTarget).toBeDefined();
    if (tickTarget === undefined) {
      throw new Error("expected tick-callback definition");
    }
    const tickResult = (await engine.execute(tickTarget, {})) as {
      readonly active: boolean;
      readonly id: string | null;
    };
    expect(tickResult.active).toBe(true);
    expect(tickResult.id).toMatch(RUN_ID_RE);

    await expect
      .poll(() => observedTasks.length, { timeout: 5000 })
      .toBeGreaterThanOrEqual(1);
    expect(observedTasks[0]).toMatchObject({
      activeInDurable: true,
      activeInObserver: false,
      idInObserver: null,
      type: "tasks.changed",
    });
    expect(observedTasks[0]?.durableRunId).toMatch(RUN_ID_RE);

    await expect
      .poll(
        () => observedRuns.includes(`run.completed:${String(result.runId)}`),
        { timeout: 5000 }
      )
      .toBe(true);
  });

  it("tracks typed workflow.results durably across DAG steps, repeated invocations, nested workflows, and ask suspensions", async () => {
    const root = temporaryDirectory("marbles-wf-results-");
    const setupSeen: {
      readonly id: string | null;
      readonly input: Readonly<Record<string, unknown>> | null;
      readonly name: string | null;
    }[] = [];

    const build = step("build")
      .input(z.object({ sha: z.string() }))
      .do(({ sha }) => ({
        artifact: `dist-${sha}`,
        files: ["a.js"],
        workflowName: workflow.name,
      }));

    const check = step("check")
      .input(z.object({ target: z.string() }))
      .do(({ target }) => `checked:${target}`);

    const makeAnonymousStep = (label: string) => step().do(() => label);

    const workerA = step("worker-a").do(async () => {
      const local = makeAnonymousStep("from-a");
      await run.invoke(local);
      await run.invoke(local);
      return [...workflow.results.all(local)];
    });

    const workerB = step("worker-b").do(async () => {
      const local = makeAnonymousStep("from-b");
      await run.invoke(local);
      return [...workflow.results.all(local)];
    });

    const innerStep = step("inner-step").do(() => ({
      innerWorkflowName: workflow.name,
      value: 42,
    }));

    const innerWorkflow = workflow("inner-wf").build(() => innerStep());

    const sameNameStep = step("shared-label").do(() => "from-step");
    const sameNameWorkflow = workflow("shared-label").build(() =>
      step().do(() => "from-workflow")()
    );

    const finalize = step("finalize")
      .input(
        z.object({
          a: z.array(z.string()),
          b: z.array(z.string()),
          built: z.object({ artifact: z.string() }),
        })
      )
      .do(async ({ a, b, built }) => {
        const firstCheck = await run.invoke(check, { target: "lint" });
        const secondCheck = await run.invoke(check, { target: "typecheck" });
        const nested = await run.invoke(innerWorkflow);
        await run.invoke(sameNameStep);
        await run.invoke(sameNameWorkflow);

        const approval = await run.ask.approval({ title: "Ship release?" });

        const snapshot = workflow.results.get(build);
        snapshot?.files.push("scratch.js");
        const freshAfterMutation = workflow.results.get(build);

        let invalidTargetError: string | null = null;
        try {
          workflow.results.get({ kind: "step" } as never);
        } catch (error) {
          invalidTargetError =
            error instanceof Error ? error.message : String(error);
        }

        return {
          allChecks: workflow.results.all(check),
          approved: approval.approved,
          builtFromInput: built.artifact,
          builtFromResults: freshAfterMutation,
          byNameBuild: workflow.results.byName("build"),
          checks: [firstCheck, secondCheck],
          entryKeys: workflow.results.entries().map(([key]) => key),
          invalidTargetError,
          latestCheck: workflow.results.get(check),
          nestedResult: workflow.results.get(innerWorkflow),
          nestedValue: nested,
          sameNameStepResult: workflow.results.get(sameNameStep),
          sameNameWorkflowResult: workflow.results.get(sameNameWorkflow),
          wfId: workflow.id,
          wfInput: workflow.input,
          wfName: workflow.name,
          workerAResults: a,
          workerBResults: b,
        };
      });

    const release = workflow("release")
      .input(z.object({ sha: z.string() }))
      .build((input) => {
        setupSeen.push({
          id: workflow.id,
          input: workflow.input,
          name: workflow.name,
        });
        feed.log(`setting up release ${input.sha}`);
        return finalize({
          a: workerA(),
          b: workerB(),
          built: build({}, { sha: input.sha }),
        });
      });

    const catalog = Catalog.collect([
      build,
      check,
      workerA,
      workerB,
      innerStep,
      innerWorkflow,
      finalize,
      release,
    ]);
    const store = openFeed(undefined, {
      id: "wf-results-test",
      root,
    });
    const engine = await startEngine({
      artifacts: store.artifacts,
      askable: true,
      catalog,
      print: () => undefined,
      root,
      workspaceId: "wf-results-test",
    });
    engines.push(engine);
    setHost(engine, catalog);

    const launched = await run.enqueue(release, { sha: "deadbeef" });
    await expect
      .poll(
        async () =>
          (await store.read()).filter((entry) => entry.input?.status === "open")
            .length,
        { timeout: 5000 }
      )
      .toBe(1);
    const open = (await store.read()).find(
      (entry) => entry.input?.status === "open"
    );
    expect(open).toBeDefined();
    if (open === undefined) {
      throw new Error("expected open approval input");
    }
    await engine.answer(open.id, "approve");

    const output = (await launched.result) as Record<string, unknown>;
    expect(setupSeen[0]).toMatchObject({
      input: { sha: "deadbeef" },
      name: "release",
    });
    expect(setupSeen[0]?.id).toMatch(RUN_ID_RE);
    expect(output).toMatchObject({
      allChecks: ["checked:lint", "checked:typecheck"],
      approved: true,
      builtFromInput: "dist-deadbeef",
      builtFromResults: {
        artifact: "dist-deadbeef",
        files: ["a.js"],
        workflowName: "release",
      },
      byNameBuild: {
        artifact: "dist-deadbeef",
        files: ["a.js"],
        workflowName: "release",
      },
      latestCheck: "checked:typecheck",
      nestedResult: { innerWorkflowName: "inner-wf", value: 42 },
      nestedValue: { innerWorkflowName: "inner-wf", value: 42 },
      sameNameStepResult: "from-step",
      sameNameWorkflowResult: "from-workflow",
      wfInput: { sha: "deadbeef" },
      wfName: "release",
      workerAResults: ["from-a", "from-a"],
      workerBResults: ["from-b"],
    });
    expect(output.invalidTargetError).toContain("anonymous step target");
    expect(output.wfId).toBe(launched.id);
  });
});
