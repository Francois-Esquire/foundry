import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import type { HarnessPermissionProfile } from "@foundry/agents/harness";
import { thisProcess } from "@foundry/lib/node/process-identity";
import { Models } from "@foundry/models";
import { createContainers } from "@foundry/sandbox/node";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { createFakeDriver } from "@foundry/sandbox/testing";
import {
  agent,
  defineConfig,
  durable,
  run,
  sandbox,
  schedule,
  step,
  workflow,
  workspace,
  worktree,
} from "@foundry.sh/marbles";
import { Catalog } from "@foundry.sh/marbles/lib";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { releaseEngine, setHost } from "~/authoring/runtime";
import { nodeGitAt } from "~/host/workspaces";
import { activeRunSandbox } from "~/lib/definitions/context";
import type { Engine } from "~/lib/engine";
import { SandboxesManager } from "~/lib/managers/sandboxes";
import { WorkspacesManager } from "~/lib/managers/workspaces";
import { createRunEnvironment } from "~/lib/runs/environment";
import { Ledger } from "~/lib/runs/ledger";
import { RunScopes } from "~/lib/runs/scope";
import { startEngine } from "./helpers/engine";
import { openFeed } from "./helpers/feed";
import { lockedWorkflow } from "./helpers/locked";
import { temporaryDirectory } from "./helpers/temporary";

const engines: Engine[] = [];

afterEach(async () => {
  const disposed = engines.splice(0);
  await Promise.all(disposed.map((engine) => engine.dispose()));
  for (const engine of disposed) {
    releaseEngine(engine);
  }
});

function worktreesOf(repo: string): string[] {
  return execFileSync("git", ["worktree", "list", "--porcelain"], {
    cwd: repo,
    encoding: "utf8",
  })
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
}

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const git = (args: readonly string[]) =>
    execFileSync("git", [...args], { cwd: dir, stdio: "pipe" });
  git(["init", "-b", "main"]);
  git(["config", "user.email", "test@foundry.sh"]);
  git(["config", "user.name", "Foundry Test"]);
  writeFileSync(join(dir, "README.md"), "# repo\n");
  git(["add", "."]);
  git(["commit", "-m", "initial"]);
}

describe("workflow sessions, live activity/stats, shared sandboxes, persistent boxes, and ephemeral worktrees", () => {
  it("tracks workflow and run sessions in real time with idle/running status, nested rollup, and suspend/resume durability", async () => {
    expect(workflow.sessions.list(), "empty workflow sessions").toEqual([]);
    expect(workflow.sessions.active(), "empty active sessions").toEqual([]);
    expect(workflow.stats.sessions.total, "empty workflow stats").toBe(0);
    expect(run.sessions.list(), "empty run sessions").toEqual([]);
    expect(run.stats.sessions.total, "empty run stats").toBe(0);
    expect(worktree.current, "empty run worktree").toBeNull();
    expect(sandbox.current, "no sandbox outside a run").toBeNull();

    const root = temporaryDirectory("marbles-wf-sessions-");
    const coder = agent({ name: "coder", prompt: "Write code." });
    const reviewer = agent({ name: "reviewer", prompt: "Review code." });
    const subAgent = agent({ name: "sub-agent", prompt: "Sub task." });

    const innerStep = step("inner-step").do(async () => {
      const sub = await subAgent.session();
      await sub.generate("check inner");
      return {
        innerAgentIds: workflow.stats.agents.ids,
        innerSessionCount: workflow.sessions.list().length,
        subStatus: sub.status,
        subTurns: sub.stats.turns,
      };
    });

    const innerWorkflow = workflow("inner-wf").next(innerStep);

    const snapshots: {
      readonly afterCreateCount: number;
      readonly afterCreateStatus: string | undefined;
      readonly duringTurnActive: number;
      readonly duringTurnHandleStatus: string;
      readonly duringTurnTrackedStatus: string | undefined;
      readonly afterTurnStatus: string | undefined;
      readonly afterTurnTokens: number;
    }[] = [];

    const stepOne = step("step-one").do(async () => {
      const s = await coder.session();
      const immediate = workflow.sessions.get(s.ref.id);
      const afterCreateCount = workflow.sessions.byAgent(coder).length;
      const afterCreateStatus = immediate?.status;

      let duringTurnHandleStatus = "";
      let duringTurnTrackedStatus: string | undefined;
      let duringTurnActive = 0;
      await s.generate("write feature", {
        onText: () => {
          duringTurnHandleStatus = s.status;
          duringTurnTrackedStatus = workflow.sessions.get(s.ref.id)?.status;
          duringTurnActive = workflow.sessions.active().length;
        },
      });

      snapshots.push({
        afterCreateCount,
        afterCreateStatus,
        afterTurnStatus: workflow.sessions.get(s.ref.id)?.status,
        afterTurnTokens: s.stats.tokens.total,
        duringTurnActive,
        duringTurnHandleStatus,
        duringTurnTrackedStatus,
      });

      await reviewer.generate("quick review");
      return { coderSessionId: s.ref.id };
    });

    const stepTwo = step("step-two")
      .input(z.object({ first: z.object({ coderSessionId: z.string() }) }))
      .do(async ({ first }) => {
        const inner = await run.invoke(innerWorkflow);
        await run.ask.approval({ title: "Continue to summary?" });

        const all = workflow.sessions.list();
        const { stats } = workflow;
        const coderSession = workflow.sessions.get(first.coderSessionId);
        return {
          coderSessionPresent: coderSession !== undefined,
          coderSessionStatus: coderSession?.status,
          coderSessionTurns: coderSession?.stats.turns,
          inner,
          kinds: all.map((entry) => entry.kind).sort(),
          runSessionCount: run.sessions.list().length,
          stats,
        };
      });

    const mainWf = workflow("main-wf")
      .parallel({ first: stepOne })
      .next(stepTwo);

    const catalog = Catalog.collect([
      coder,
      reviewer,
      subAgent,
      innerStep,
      innerWorkflow,
      stepOne,
      stepTwo,
      mainWf,
    ]);
    const store = openFeed(undefined, { id: "sessions-test", root });
    const engine = await startEngine({
      artifacts: store.artifacts,
      askable: true,
      catalog,
      print: () => undefined,
      reply: ({ prompt }) => `ok:${prompt}`,
      root,
      workspaceId: "sessions-test",
    });
    engines.push(engine);
    setHost(engine, catalog);

    const launched = await run.enqueue(mainWf, {});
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
    if (open === undefined) {
      throw new Error("expected open approval");
    }
    await engine.answer(open.id, "approve");

    const output = (await launched.result) as {
      readonly coderSessionPresent: boolean;
      readonly coderSessionStatus: string;
      readonly coderSessionTurns: number;
      readonly inner: {
        readonly innerAgentIds: readonly string[];
        readonly innerSessionCount: number;
        readonly subStatus: string;
        readonly subTurns: number;
      };
      readonly kinds: readonly string[];
      readonly runSessionCount: number;
      readonly stats: {
        readonly agents: {
          readonly count: number;
          readonly ids: readonly string[];
        };
        readonly sessions: { readonly total: number; readonly running: number };
        readonly tokens: { readonly total: number };
        readonly turns: number;
      };
    };

    expect(snapshots[0], "real-time status transitions").toMatchObject({
      afterCreateCount: 1,
      afterCreateStatus: "idle",
      afterTurnStatus: "idle",
      duringTurnActive: 1,
      duringTurnHandleStatus: "running",
      duringTurnTrackedStatus: "running",
    });
    expect(
      snapshots[0]?.afterTurnTokens,
      "tokens recorded on session"
    ).toBeGreaterThan(0);

    expect(
      output.coderSessionPresent,
      "prior step session survives suspend/resume"
    ).toBe(true);
    expect(
      output.coderSessionStatus,
      "prior session is idle after resume"
    ).toBe("idle");
    expect(output.coderSessionTurns, "prior session turns preserved").toBe(1);
    expect(output.inner, "inner workflow sees its own slice").toEqual({
      innerAgentIds: ["sub-agent"],
      innerSessionCount: 1,
      subStatus: "idle",
      subTurns: 1,
    });
    expect(
      output.kinds,
      "all 3 sessions (2 session + 1 turn) rolled up"
    ).toEqual(["session", "session", "turn"]);
    expect(output.runSessionCount, "run.sessions matches workflow rollup").toBe(
      3
    );
    expect(output.stats.sessions.total, "total sessions").toBe(3);
    expect(output.stats.sessions.running, "no running sessions at end").toBe(0);
    expect(output.stats.agents.count, "3 distinct agents used").toBe(3);
    expect([...output.stats.agents.ids].sort(), "agent ids").toEqual([
      "coder",
      "reviewer",
      "sub-agent",
    ]);
    expect(output.stats.turns, "total turns across all sessions").toBe(3);
    expect(
      output.stats.tokens.total,
      "total tokens accumulated"
    ).toBeGreaterThan(0);
  });

  it("shares one workflow sandbox across parallel & sequential steps, drills into exec/agents, honors opt-out, and supports defineConfig({ sandbox: false }) CI disable", async () => {
    const root = temporaryDirectory("marbles-shared-sandbox-");
    const driver = createFakeDriver({
      exec: (command) => ({
        exitCode: 0,
        stderr: "",
        stdout: `sandbox:${command.join(" ")}`,
      }),
    });
    const containers = createContainers({
      driver,
      instanceLabel: "marbles-shared-test",
      store: new MemoryContainerStore(),
    });

    const netAgent = agent({
      model: "fast",
      name: "net-agent",
      prompt: "Reply briefly.",
      provider: "vercel",
    });

    const extraBox = sandbox({ image: "img:extra" });

    const parA = step("par-a").do(async () => {
      const box = await activeRunSandbox();
      const out = await run.exec(["echo", "from-a"]);
      const extraOut = await extraBox.exec(["echo", "extra-a"]);
      const hostOut = await run.exec(["sh", "-c", "printf host-a"], {
        sandbox: false,
      });
      return {
        boxId: box?.id,
        extraOut: extraOut.stdout,
        hostOut: hostOut.stdout,
        out: out.stdout,
      };
    });

    const parB = step("par-b").do(async () => {
      const box = await activeRunSandbox();
      const out = await run.exec(["echo", "from-b"]);
      const extraOut = await extraBox.exec(["echo", "extra-b"]);
      const session = await netAgent.session();
      const reply = await session.generate("hello in sandbox");
      const oneShot = await netAgent.generate("one-shot in sandbox");
      return {
        boxId: box?.id,
        extraOut: extraOut.stdout,
        oneShot: oneShot.text,
        out: out.stdout,
        reply: reply.text,
        sessionTurns: session.stats.turns,
      };
    });

    const cmdStep = step("cmd-step").exec("echo from-step-exec");

    let heldBox: typeof sandbox.current = null;
    const held: Record<string, unknown> = {};
    const readHeldBox = async () => ({
      hasDiff: heldBox?.diff !== undefined,
      id: heldBox?.id,
      image: heldBox?.image,
      ran: (await heldBox?.exec(["echo", "held"]))?.stdout,
      status: heldBox?.status,
    });
    const otherBoxChild = step("other-box-child")
      .config({ sandbox: { image: "img:child" } })
      .do(async () => {
        await sandbox.current?.exec(["echo", "child"]);
        return { ...(await readHeldBox()), ownId: sandbox.current?.id };
      });
    const noBoxChild = step("no-box-child")
      .config({ sandbox: false })
      .do(readHeldBox);

    const ownBoxStep = step("own-box-step")
      .config({ sandbox: { image: "img:own" } })
      .do(async () => {
        const box = sandbox.current;
        if (box === null) {
          throw new Error("expected the step's own sandbox");
        }
        const before = { id: box.id, image: box.image, status: box.status };
        const firstUse = box.exec(["echo", "own"]);
        const booting = { id: box.id, status: box.status };
        await firstUse;
        heldBox = box;
        held.other = await run.invoke(otherBoxChild);
        held.none = await run.invoke(noBoxChild);
        return {
          after: { id: box.id, status: box.status },
          before,
          booting,
          boxId: (await activeRunSandbox())?.id,
        };
      });

    const noBoxStep = step("no-box-step")
      .config({ sandbox: false })
      .do(() => ({ hasBox: sandbox.current !== null }));

    const summarize = step("summarize")
      .input(
        z.object({
          a: z.object({
            boxId: z.string().optional(),
            extraOut: z.string(),
            hostOut: z.string(),
            out: z.string(),
          }),
          b: z.object({
            boxId: z.string().optional(),
            extraOut: z.string(),
            oneShot: z.string(),
            out: z.string(),
            reply: z.string(),
            sessionTurns: z.number(),
          }),
          c: z.object({ stdout: z.string() }),
          none: z.object({ hasBox: z.boolean() }),
          own: z.object({
            after: z.object({ id: z.string().nullable(), status: z.string() }),
            before: z.object({
              id: z.string().nullable(),
              image: z.string().optional(),
              status: z.string(),
            }),
            booting: z.object({
              id: z.string().nullable(),
              status: z.string(),
            }),
            boxId: z.string().optional(),
          }),
        })
      )
      .do(async ({ a, b, c, none, own }) => {
        const box = await activeRunSandbox();
        return {
          a,
          b,
          c: c.stdout,
          currentIsWorkflowBox:
            box !== null &&
            sandbox.current?.id === box.id &&
            sandbox.current.status === "running",
          noBoxStepHasBox: none.hasBox,
          own,
          ownBoxIsOwn: own.boxId !== undefined && own.boxId !== box?.id,
          sameBoxAcrossAllSteps: box?.id === a.boxId && a.boxId === b.boxId,
          sessionCount: workflow.sessions.list().length,
        };
      });

    const mainWf = workflow("sandboxed-wf")
      .parallel({
        a: parA,
        b: parB,
        c: cmdStep,
        none: noBoxStep,
        own: ownBoxStep,
      })
      .next(summarize);

    const tick = schedule("sandboxed-tick")
      .every("1h")
      .do(async () => {
        const out = await run.exec(["echo", "from-schedule"]);
        return { out: out.stdout, sandboxId: sandbox.current?.id };
      });

    const config = defineConfig({ sandbox: true });
    const catalog = Catalog.collect({
      config,
      declarations: [
        netAgent,
        extraBox,
        parA,
        parB,
        cmdStep,
        ownBoxStep,
        noBoxStep,
        summarize,
        mainWf,
        tick,
      ],
    });

    const engine = await startEngine({
      catalog,
      containers,
      executors: [{ harness: "direct", model: "fast", provider: "vercel" }],
      print: () => undefined,
      reply: ({ prompt }) => `net:${prompt}`,
      root,
      workspaceId: "shared-sandbox-test",
    });
    engines.push(engine);
    setHost(engine, catalog);

    const wfOutput = (await run.invoke(mainWf)) as {
      readonly a: {
        readonly boxId: string;
        readonly extraOut: string;
        readonly hostOut: string;
        readonly out: string;
      };
      readonly b: {
        readonly boxId: string;
        readonly extraOut: string;
        readonly oneShot: string;
        readonly out: string;
        readonly reply: string;
        readonly sessionTurns: number;
      };
      readonly c: string;
      readonly currentIsWorkflowBox: boolean;
      readonly noBoxStepHasBox: boolean;
      readonly own: {
        readonly after: { readonly id: string | null; readonly status: string };
        readonly before: {
          readonly id: string | null;
          readonly image?: string;
          readonly status: string;
        };
        readonly booting: {
          readonly id: string | null;
          readonly status: string;
        };
        readonly boxId?: string;
      };
      readonly ownBoxIsOwn: boolean;
      readonly sameBoxAcrossAllSteps: boolean;
      readonly sessionCount: number;
    };

    expect(
      wfOutput.sameBoxAcrossAllSteps,
      "single shared workflow sandbox across parallel & sequential steps"
    ).toBe(true);
    expect(
      wfOutput.ownBoxIsOwn,
      "a step with its own sandbox gets that one, not the workflow's"
    ).toBe(true);
    expect(
      wfOutput.own.before,
      "before first use the current sandbox is its definition"
    ).toEqual({ id: null, image: "img:own", status: "configured" });
    expect(
      wfOutput.own.booting,
      "while the first operation boots the container it has no id yet"
    ).toEqual({ id: null, status: "starting" });
    expect(
      wfOutput.own.after,
      "after first use the current sandbox is the running container"
    ).toEqual({ id: wfOutput.own.boxId, status: "running" });
    expect(
      driver.handles.find((h) => h.spec.image === "img:own")?.commands,
      "the step's own container ran the first operation"
    ).toEqual(expect.arrayContaining([["echo", "own"]]));
    const heldByChild = {
      hasDiff: false,
      id: wfOutput.own.boxId,
      image: "img:own",
      ran: "sandbox:echo held",
      status: "running",
    };
    expect(
      held.other,
      "a sandbox.current held across a child with another sandbox stays the parent's"
    ).toEqual({
      ...heldByChild,
      ownId: expect.not.stringMatching(heldByChild.id ?? ""),
    });
    expect(
      held.none,
      "a sandbox.current held across a child with sandbox: false stays the parent's"
    ).toEqual(heldByChild);
    expect(
      driver.handles.find((h) => h.spec.image === "img:own")?.commands,
      "operations on the held sandbox run in the parent's container"
    ).toEqual([
      ["echo", "own"],
      ["echo", "held"],
      ["echo", "held"],
    ]);
    expect(
      wfOutput.currentIsWorkflowBox,
      "a later step reads the inherited workflow sandbox as running"
    ).toBe(true);
    expect(
      wfOutput.noBoxStepHasBox,
      "a step with sandbox: false has no current sandbox"
    ).toBe(false);
    expect(wfOutput.a.out, "parA run.exec drilled into sandbox").toBe(
      "sandbox:echo from-a"
    );
    expect(wfOutput.b.out, "parB run.exec drilled into sandbox").toBe(
      "sandbox:echo from-b"
    );
    expect(wfOutput.c, "step(name).exec drilled into sandbox").toBe(
      "sandbox:echo from-step-exec"
    );
    expect(wfOutput.a.hostOut, "sandbox: false opts out to host").toBe(
      "host-a"
    );
    expect(wfOutput.b.reply, "agent.session drilled into sandbox").toContain(
      "hello in sandbox"
    );
    expect(wfOutput.b.oneShot, "agent.generate drilled into sandbox").toContain(
      "one-shot in sandbox"
    );
    expect(wfOutput.sessionCount, "both session and generate tracked").toBe(2);

    expect(
      driver.handles.length,
      "one workflow box, extraBox, the step's own box, and its child's box"
    ).toBe(4);
    const extraContainer = driver.handles.find(
      (h) => h.spec.image === "img:extra"
    );
    expect(
      extraContainer?.commands,
      "extraBox shared across parallel steps"
    ).toEqual(
      expect.arrayContaining([
        ["echo", "extra-a"],
        ["echo", "extra-b"],
      ])
    );
    expect(
      driver.handles.every((h) => h.stopped),
      "workflow containers closed on settle"
    ).toBe(true);

    const tickDef = catalog.definitions.get("sandboxed-tick");
    if (tickDef === undefined) {
      throw new Error("expected sandboxed-tick");
    }
    const tickRes = (await engine.execute(tickDef, {})) as {
      readonly out: string;
      readonly sandboxId: string | null | undefined;
    };
    expect(tickRes.sandboxId, "scheduled callback got a sandbox").toBeTruthy();
    expect(tickRes.out, "scheduled callback exec ran in sandbox").toBe(
      "sandbox:echo from-schedule"
    );

    await engine.dispose();
    releaseEngine(engine);
    const ciDriver = createFakeDriver();
    const ciContainers = createContainers({
      driver: ciDriver,
      instanceLabel: "marbles-ci-test",
      store: new MemoryContainerStore(),
    });
    const ciStep = step("ci-step").do(async () => ({
      exec: (await run.exec(["sh", "-c", "printf ci-host"])).stdout,
      sandbox: sandbox.current,
    }));
    const ciWf = workflow("ci-wf").config({ sandbox: extraBox }).next(ciStep);
    const ciCatalog = Catalog.collect({
      config: defineConfig({ sandbox: false }),
      declarations: [extraBox, ciStep, ciWf],
    });
    const ciEngine = await startEngine({
      catalog: ciCatalog,
      containers: ciContainers,
      print: () => undefined,
      root,
      workspaceId: "ci-disabled-test",
    });
    engines.push(ciEngine);
    setHost(ciEngine, ciCatalog);

    const ciOut = (await run.invoke(ciWf)) as {
      readonly exec: string;
      readonly sandbox: unknown;
    };
    expect(ciOut, "CI sandbox: false runs directly on host").toEqual({
      exec: "ci-host",
      sandbox: null,
    });
    expect(
      ciDriver.handles.length,
      "zero containers booted when sandbox: false"
    ).toBe(0);
  });

  it("supports template sandboxes (fresh per run) vs .persistent() boxes (reused across runs) and rejects persistent + ephemeral worktree conflict", async () => {
    const root = temporaryDirectory("marbles-persistent-sandbox-");
    initGitRepo(root);
    const driver = createFakeDriver({ connect: true });
    const containers = createContainers({
      driver,
      instanceLabel: "marbles-persistent-test",
      store: new MemoryContainerStore(),
    });

    const templateBox = sandbox({ image: "img:dev" });
    const persistentBox = templateBox.persistent({ key: "shared-dev-box" });

    const probeStep = step("probe")
      .input(z.object({ marker: z.string() }))
      .do(async ({ marker }) => {
        const box = sandbox.current;
        if (box === null) {
          throw new Error("expected sandbox");
        }
        const beforeUse = {
          hidden: ["close", "kind", "persistent"].filter((name) => name in box),
          id: box.id,
          image: box.image,
          status: box.status,
        };
        let existing: string | undefined;
        try {
          const bytes = await box.filesystem.readFile("/tmp/marker.txt");
          existing =
            bytes === null ? undefined : new TextDecoder().decode(bytes);
        } catch {
          existing = undefined;
        }
        const existed = existing !== undefined;
        if (!existed) {
          await box.filesystem.copyIn({ "/tmp/marker.txt": marker });
        }
        const after = await box.filesystem.readFile("/tmp/marker.txt");
        const value = after === null ? "" : new TextDecoder().decode(after);
        return {
          beforeUse,
          containerId: box.id,
          existed,
          value,
        };
      });

    const templateWf = workflow("template-wf")
      .input(z.object({ marker: z.string() }))
      .config({ sandbox: templateBox })
      .next(probeStep);

    const persistentWf = workflow("persistent-wf")
      .input(z.object({ marker: z.string() }))
      .config({ sandbox: persistentBox, worktree: false })
      .next(probeStep);

    const invalidWf = workflow("invalid-wf")
      .config({ sandbox: persistentBox, worktree: true })
      .next(probeStep.with({ marker: "bad" }));

    const catalog = Catalog.collect([
      templateBox,
      probeStep,
      templateWf,
      persistentWf,
      invalidWf,
    ]);
    const engine = await startEngine({
      catalog,
      containers,
      live: true,
      print: () => undefined,
      root,
      workspaceId: "persistent-test",
    });
    engines.push(engine);
    setHost(engine, catalog);

    const t1 = (await run.invoke(templateWf, { marker: "first" })) as {
      readonly containerId: string;
      readonly existed: boolean;
      readonly value: string;
    };
    const t2 = (await run.invoke(templateWf, { marker: "second" })) as {
      readonly containerId: string;
      readonly existed: boolean;
      readonly value: string;
    };
    expect(t1.containerId, "template runs get distinct containers").not.toBe(
      t2.containerId
    );
    expect(t2.existed, "template container starts fresh").toBe(false);
    expect(t2.value).toBe("second");

    const p1 = (await run.invoke(persistentWf, { marker: "persisted-v1" })) as {
      readonly containerId: string;
      readonly existed: boolean;
      readonly value: string;
    };
    const p2 = (await run.invoke(persistentWf, { marker: "persisted-v2" })) as {
      readonly beforeUse: {
        readonly hidden: readonly string[];
        readonly id: string | null;
        readonly image?: string;
        readonly status: string;
      };
      readonly containerId: string;
      readonly existed: boolean;
      readonly value: string;
    };
    expect(
      p1.containerId,
      "persistent box reuses exact same container across runs"
    ).toBe(p2.containerId);
    expect(
      p2.beforeUse,
      "a persistent sandbox has no id in a run until that run uses it"
    ).toEqual({
      hidden: [],
      id: null,
      image: "img:dev",
      status: "configured",
    });
    expect(
      (await containers.get(p2.containerId))?.status,
      "sandbox.current.id is the reconnected container's id"
    ).toBe("running");
    expect(p1.existed, "first run creates marker").toBe(false);
    expect(p2.existed, "second run sees persisted container state").toBe(true);
    expect(p2.value, "persisted file content preserved").toBe("persisted-v1");

    await expect(
      run.invoke(invalidWf),
      "persistent sandbox + ephemeral worktree rejected"
    ).rejects.toThrow(
      "persistent sandbox cannot bind-mount an ephemeral per-run worktree"
    );
  });

  it("provisions ephemeral git worktrees with suspend/resume reattachment, cleanup policies, multi-repo workspace targeting, and nested inheritance", async () => {
    const parentDir = temporaryDirectory("marbles-worktree-env-");
    const mainRepo = join(parentDir, "main-repo");
    const apiRepoDir = join(parentDir, "api-repo");
    const nonGitDir = join(parentDir, "plain-dir");
    initGitRepo(mainRepo);
    initGitRepo(apiRepoDir);
    mkdirSync(nonGitDir, { recursive: true });

    const driver = createFakeDriver();
    const containers = createContainers({
      driver,
      instanceLabel: "marbles-worktree-test",
      store: new MemoryContainerStore(),
    });

    const nestedChildStep = step("nested-child-step").do(async () => ({
      childBoxId: sandbox.current?.id ?? undefined,
      childWorktreeRoot: worktree.current?.root,
    }));
    const nestedChildWf = workflow("nested-child-wf").next(nestedChildStep);

    const editStep = step("edit-step").do(async () => {
      const wt = worktree.current;
      if (wt === null) {
        throw new Error("expected workflow worktree");
      }
      writeFileSync(join(wt.root, "work-in-progress.txt"), "before-suspend");
      const box = await activeRunSandbox();
      return {
        boxId: box?.id,
        cwd: run.cwd,
        workspaceRoot: workspace.current.root,
        worktreeRoot: wt.root,
      };
    });

    const verifyStep = step("verify-step")
      .input(
        z.object({
          edited: z.object({
            boxId: z.string().optional(),
            cwd: z.string().nullable(),
            workspaceRoot: z.string(),
            worktreeRoot: z.string(),
          }),
        })
      )
      .do(async ({ edited }) => {
        await run.ask.approval({ title: "Resume in same worktree?" });
        const wt = worktree.current;
        if (wt === null) {
          throw new Error("expected reattached worktree after resume");
        }
        const fileAfterResume = readFileSync(
          join(wt.root, "work-in-progress.txt"),
          "utf8"
        );
        const currentBeforeUse = {
          id: sandbox.current?.id,
          status: sandbox.current?.status,
        };
        const resumedBox = await activeRunSandbox();
        const child = (await run.invoke(nestedChildWf)) as {
          readonly childBoxId: string | undefined;
          readonly childWorktreeRoot: string | undefined;
        };
        return {
          childInheritedBox:
            resumedBox !== null && child.childBoxId === resumedBox.id,
          childInheritedWorktree:
            child.childWorktreeRoot === edited.worktreeRoot,
          currentBeforeUse,
          currentIsResumedBox:
            resumedBox !== null && sandbox.current?.id === resumedBox.id,
          edited,
          fileAfterResume,
          freshBoxAfterSuspend:
            resumedBox !== null && resumedBox.id !== edited.boxId,
          sameWorktreeAfterResume: wt.root === edited.worktreeRoot,
        };
      });

    const ephemeralWf = workflow("ephemeral-wf")
      .parallel({ edited: editStep })
      .next(verifyStep);

    const apiRepo = workspace({ path: "../api-repo" });
    const apiStep = step("api-step").do(async () => {
      const box = await activeRunSandbox();
      return {
        apiWorkspaceRoot: workspace.current.root,
        apiWorktreeRoot: worktree.current?.root,
        boxId: box?.id,
      };
    });
    const apiWf = workflow("api-wf")
      .config({ sandbox: true, workspace: apiRepo, worktree: true })
      .next(apiStep);

    let keptOnFailRoot: string | undefined;
    const failingStep = step("failing-step").do(() => {
      keptOnFailRoot = worktree.current?.root;
      throw new Error("deliberate failure");
    });
    const onSuccessFailWf = workflow("on-success-fail-wf")
      .config({ sandbox: false, worktree: { cleanup: "on-success" } })
      .next(failingStep);

    const nonGitWs = workspace({ path: "../plain-dir" });
    const nonGitStep = step("non-git-step").do(() => ({
      cwd: run.cwd,
      worktree: worktree.current,
    }));
    const nonGitSkipWf = workflow("non-git-skip-wf")
      .config({
        sandbox: false,
        workspace: nonGitWs,
        worktree: { ifNotGit: "skip" },
      })
      .next(nonGitStep);
    const nonGitErrorWf = workflow("non-git-error-wf")
      .config({
        sandbox: false,
        workspace: nonGitWs,
        worktree: { ifNotGit: "error" },
      })
      .next(nonGitStep);

    const catalog = Catalog.collect({
      config: defineConfig({ sandbox: true, worktree: true }),
      declarations: [
        apiRepo,
        nonGitWs,
        nestedChildStep,
        nestedChildWf,
        editStep,
        verifyStep,
        ephemeralWf,
        apiStep,
        apiWf,
        failingStep,
        onSuccessFailWf,
        nonGitStep,
        nonGitSkipWf,
        nonGitErrorWf,
      ],
    });
    const feedStore = openFeed(undefined, {
      id: "worktree-test",
      root: mainRepo,
    });
    const engine = await startEngine({
      artifacts: feedStore.artifacts,
      askable: true,
      catalog,
      containers,
      live: true,
      print: () => undefined,
      root: mainRepo,
      workspaceId: "worktree-test",
    });
    engines.push(engine);
    setHost(engine, catalog);

    const launched = await run.enqueue(ephemeralWf, {});
    const runErrors: unknown[] = [];
    launched.result.catch((error: unknown) => {
      runErrors.push(error);
    });
    await expect
      .poll(
        async () => {
          if (runErrors.length > 0) {
            throw runErrors[0];
          }
          return (await feedStore.read()).filter(
            (e) => e.input?.status === "open"
          ).length;
        },
        { timeout: 5000 }
      )
      .toBe(1);
    const open = (await feedStore.read()).find(
      (e) => e.input?.status === "open"
    );
    if (open === undefined) {
      throw new Error("expected open approval");
    }
    await engine.answer(open.id, "approve");

    const res = (await launched.result) as {
      readonly childInheritedBox: boolean;
      readonly currentBeforeUse: {
        readonly id?: string | null;
        readonly status?: string;
      };
      readonly currentIsResumedBox: boolean;
      readonly childInheritedWorktree: boolean;
      readonly edited: {
        readonly boxId: string;
        readonly cwd: string;
        readonly workspaceRoot: string;
        readonly worktreeRoot: string;
      };
      readonly fileAfterResume: string;
      readonly freshBoxAfterSuspend: boolean;
      readonly sameWorktreeAfterResume: boolean;
    };

    expect(
      res.edited.worktreeRoot,
      "worktree is separate from mainRepo"
    ).not.toBe(mainRepo);
    expect(res.edited.cwd, "run.cwd points to worktree").toBe(
      res.edited.worktreeRoot
    );
    expect(
      res.edited.workspaceRoot,
      "workspace.current points to worktree"
    ).toBe(res.edited.worktreeRoot);
    expect(
      res.sameWorktreeAfterResume,
      "reattached to same worktree after suspend/resume"
    ).toBe(true);
    expect(
      res.currentBeforeUse,
      "after resume the current sandbox is not started until used"
    ).toEqual({ id: null, status: "configured" });
    expect(
      res.currentIsResumedBox,
      "sandbox.current.id follows the container provisioned after resume"
    ).toBe(true);
    expect(
      res.freshBoxAfterSuspend,
      "ephemeral sandbox released on suspend and re-provisioned against preserved worktree on resume"
    ).toBe(true);
    expect(res.fileAfterResume, "edits survived suspend/resume").toBe(
      "before-suspend"
    );
    expect(
      res.childInheritedWorktree,
      "nested workflow inherited worktree"
    ).toBe(true);
    expect(res.childInheritedBox, "nested workflow inherited sandbox").toBe(
      true
    );
    expect(
      existsSync(res.edited.worktreeRoot),
      "ephemeral worktree cleaned up after complete"
    ).toBe(false);
    expect(
      existsSync(join(mainRepo, "work-in-progress.txt")),
      "main repo stayed untouched"
    ).toBe(false);
    const firstMount = driver.handles[0]?.spec.mounts?.find(
      (m) => m.id === "workspace"
    );
    expect(firstMount?.source, "sandbox mounted the workflow worktree").toEqual(
      {
        kind: "host-directory",
        path: res.edited.worktreeRoot,
      }
    );

    const apiRes = (await run.invoke(apiWf)) as {
      readonly apiWorkspaceRoot: string;
      readonly apiWorktreeRoot: string;
      readonly boxId: string;
    };
    expect(apiRes.apiWorktreeRoot, "api worktree created").toBeTruthy();
    expect(
      apiRes.apiWorkspaceRoot,
      "workspace.current points to api worktree"
    ).toBe(apiRes.apiWorktreeRoot);
    const apiMount = driver.handles
      .at(-1)
      ?.spec.mounts?.find((m) => m.id === "workspace");
    expect(apiMount?.source, "api sandbox mounted api worktree").toEqual({
      kind: "host-directory",
      path: apiRes.apiWorktreeRoot,
    });
    expect(
      existsSync(apiRes.apiWorktreeRoot),
      "api worktree cleaned up after complete"
    ).toBe(false);

    await expect(run.invoke(onSuccessFailWf)).rejects.toThrow(
      "deliberate failure"
    );
    expect(keptOnFailRoot, "worktree was created before failure").toBeTruthy();
    expect(
      keptOnFailRoot !== undefined && existsSync(keptOnFailRoot),
      "on-success kept worktree on failure"
    ).toBe(true);

    const skipRes = (await run.invoke(nonGitSkipWf)) as {
      readonly cwd: string;
      readonly worktree: unknown;
    };
    expect(skipRes.worktree, "non-git skip has null worktree").toBeNull();
    expect(skipRes.cwd, "non-git skip runs in workspace root").toBe(nonGitDir);
    await expect(
      run.invoke(nonGitErrorWf),
      "non-git error throws cleanly"
    ).rejects.toThrow("worktree isolation requires a git repository");
  });

  it("releases a sandbox that finishes starting after its run was cancelled", async () => {
    const driver = createFakeDriver();
    const provisioning = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const create = driver.create.bind(driver);
    driver.create = async (...args) => {
      const vm = await create(...args);
      provisioning.resolve();
      await proceed.promise;
      return vm;
    };
    const containers = createContainers({
      driver,
      instanceLabel: "late-start",
    });
    const owner = step("owner").do(
      async () => (await sandbox.start({ mount: "none" })).id
    );
    const engine = await startEngine({
      collect: { declarations: [owner] },
      containers,
    });
    engines.push(engine);
    const launched = await engine.launch("owner", undefined);
    const cancelled = expect(launched.result).rejects.toThrow();
    try {
      await provisioning.promise;
      await engine.cancel(launched.id);
      await cancelled;
    } finally {
      proceed.resolve();
    }
    await vi.waitFor(() => expect(driver.handles[0]?.removed).toBe(true));
    expect((await containers.list())[0]?.status).toBe("stopped");
  });

  it("releases a late open after successful completion and leaves the other owner in control", async () => {
    const driver = createFakeDriver();
    const containers = createContainers({ driver, instanceLabel: "late-open" });
    const existing = await containers.start({});
    const opened = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const result = Promise.withResolvers<boolean>();
    const visitor = step("visitor").do(async () => {
      sandbox.open(existing.id).then(
        () => result.resolve(true),
        () => result.resolve(false)
      );
      await opened.promise;
      return "done";
    });
    const engine = await startEngine({
      collect: { declarations: [visitor] },
      containers: {
        ...containers,
        async open(...args) {
          const acquired = await containers.open(...args);
          opened.resolve();
          await proceed.promise;
          return acquired;
        },
      },
    });
    engines.push(engine);
    try {
      expect(await engine.run("visitor", undefined)).toBe("done");
      proceed.resolve();
      expect(await result.promise, "the ended run cannot use the handle").toBe(
        false
      );
      expect(
        driver.handles[0]?.removed,
        "the first owner is still using it"
      ).toBe(false);
    } finally {
      proceed.resolve();
      await existing.close();
    }
    expect(driver.handles[0]?.removed, "last owner released it").toBe(true);
  });

  it("hardens persistent sandbox stop/failure/abort races, restart reattachment, and RunEnvironment retry/dispose/invariant edges", async () => {
    const root = temporaryDirectory("marbles-sandbox-hardening-");
    initGitRepo(root);

    const seedDriver = createFakeDriver({ connect: true });
    let failMode: "none" | "write" | "write-and-disconnect" = "write";
    const origCreate = seedDriver.create.bind(seedDriver);
    seedDriver.create = async (spec, signal) => {
      const handle = await origCreate(spec, signal);
      if (failMode === "write") {
        failMode = "write-and-disconnect";
        handle.writeFile = () => Promise.reject(new Error("disk full on seed"));
      } else if (failMode === "write-and-disconnect") {
        failMode = "none";
        handle.writeFile = () =>
          Promise.reject(new Error("disk full on second seed"));
        handle.disconnect = () =>
          Promise.reject(new Error("disconnect failed during cleanup"));
      }
      return handle;
    };
    const seedStore = new MemoryContainerStore();
    const seedContainers = createContainers({
      driver: seedDriver,
      instanceLabel: "hardening-seed",
      store: seedStore,
    });
    const seedManager = new SandboxesManager({
      containers: () => Promise.resolve(seedContainers),
      root,
    });
    const seededPersistent = sandbox({
      files: { "seed.txt": "seeded-v1" },
    }).persistent({ key: "seeded-box" });

    await expect(
      seedManager.start(seededPersistent),
      "initial copyIn failure surfaces error"
    ).rejects.toThrow("disk full on seed");
    expect(
      await seedContainers.list(),
      "failed persistent init deletes row so next start does not reuse unseeded container"
    ).toHaveLength(0);

    await expect(
      seedManager.start(seededPersistent),
      "copyIn + close failure surfaces AggregateError"
    ).rejects.toThrow("disconnect failed during cleanup");
    expect(
      await seedContainers.list(),
      "failed persistent init still deletes row even when container.close() rejects"
    ).toHaveLength(0);

    const healthy = await seedManager.start(seededPersistent);
    expect(
      new TextDecoder().decode(
        (await healthy.files.readFile("/workspace/seed.txt")) ??
          new Uint8Array()
      ),
      "retry after failed init seeds files properly"
    ).toBe("seeded-v1");
    const healthyId = healthy.id;
    await healthy.close();

    const restartedManager = new SandboxesManager({
      containers: () => Promise.resolve(seedContainers),
      root,
    });
    const reattached = await restartedManager.startShared(seededPersistent, {
      recordedId: healthyId,
      signal: () => undefined,
    });
    expect(
      reattached.containerId,
      "fresh manager after restart reattaches still-live recorded container"
    ).toBe(healthyId);
    await reattached.handle.close();

    await seedContainers.stop(healthyId);
    const afterStop = await restartedManager.start(seededPersistent);
    expect(
      afterStop.id,
      "stopped persistent container is not silently reopened"
    ).not.toBe(healthyId);
    expect(
      new TextDecoder().decode(
        (await afterStop.files.readFile("/workspace/seed.txt")) ??
          new Uint8Array()
      ),
      "fresh container after stop re-seeds files"
    ).toBe("seeded-v1");
    await afterStop.close();
    await seedContainers.shutdown();

    const raceDriver = createFakeDriver({ connect: true });
    let releaseBoot: (() => void) | undefined;
    const bootStarted = new Promise<void>((resolve) => {
      const baseCreate = raceDriver.create.bind(raceDriver);
      raceDriver.create = async (spec, signal) => {
        resolve();
        await new Promise<void>((done) => {
          releaseBoot = done;
        });
        return baseCreate(spec, signal);
      };
    });
    const raceContainers = createContainers({
      driver: raceDriver,
      instanceLabel: "hardening-race",
      store: new MemoryContainerStore(),
    });
    const raceManager = new SandboxesManager({
      containers: () => Promise.resolve(raceContainers),
      root,
    });
    const sharedPersistent = sandbox({ image: "img:race" }).persistent({
      key: "race-box",
    });
    const abortOne = new AbortController();
    const abortTwo = new AbortController();
    const firstWaiter = raceManager.startShared(sharedPersistent, {
      signal: () => abortOne.signal,
    });
    await bootStarted;
    const secondWaiter = raceManager.startShared(sharedPersistent, {
      signal: () => abortTwo.signal,
    });
    abortOne.abort(new Error("caller-1 cancelled"));
    await expect(firstWaiter).rejects.toThrow("caller-1 cancelled");
    releaseBoot?.();
    const secondResult = await secondWaiter;
    expect(
      secondResult.containerId,
      "caller 2 succeeds despite caller 1 aborting during shared persistent boot"
    ).toBeTruthy();
    await secondResult.handle.close();
    await raceContainers.shutdown();

    const envDriver = createFakeDriver();
    const bootControl: {
      failOnce: boolean;
      holdNext: boolean;
      onSlowBootStarted: (() => void) | undefined;
      releaseSlowBoot: (() => void) | undefined;
    } = {
      failOnce: true,
      holdNext: false,
      onSlowBootStarted: undefined,
      releaseSlowBoot: undefined,
    };
    const baseEnvCreate = envDriver.create.bind(envDriver);
    envDriver.create = async (spec, signal) => {
      if (bootControl.failOnce) {
        bootControl.failOnce = false;
        throw new Error("transient driver failure");
      }
      if (bootControl.holdNext) {
        bootControl.holdNext = false;
        bootControl.onSlowBootStarted?.();
        await new Promise<void>((done) => {
          bootControl.releaseSlowBoot = done;
        });
      }
      return baseEnvCreate(spec, signal);
    };
    const envContainers = createContainers({
      driver: envDriver,
      instanceLabel: "hardening-env",
      store: new MemoryContainerStore(),
    });
    const envSandboxes = new SandboxesManager({
      containers: () => Promise.resolve(envContainers),
      root,
    });
    const envWorkspaces = new WorkspacesManager({ root });
    const envSignal = new AbortController().signal;
    const env = createRunEnvironment({
      config: { sandbox: sandbox({ image: "img:retry" }) },
      ledger: new Ledger(),
      name: "retry-env",
      path: ["retry-env"],
      root,
      runId: "rn-retry",
      sandboxes: envSandboxes,
      signal: () => envSignal,
      workspaces: envWorkspaces,
    });
    await expect(env.sandbox(), "first boot failure rejects").rejects.toThrow(
      "transient driver failure"
    );
    const retried = await env.sandbox();
    expect(
      retried?.id,
      "second env.sandbox() clears failed promise and succeeds"
    ).toBeTruthy();
    await env.dispose("complete");

    bootControl.holdNext = true;
    const slowBootStarted = new Promise<void>((resolve) => {
      bootControl.onSlowBootStarted = resolve;
    });
    const racingEnv = createRunEnvironment({
      config: { sandbox: sandbox({ image: "img:dispose-race" }) },
      ledger: new Ledger(),
      name: "race-env",
      path: ["race-env"],
      root,
      runId: "rn-race",
      sandboxes: envSandboxes,
      signal: () => envSignal,
      workspaces: envWorkspaces,
    });
    const pendingBoot = racingEnv.sandbox();
    await slowBootStarted;
    await racingEnv.dispose("cancelled");
    bootControl.releaseSlowBoot?.();
    await expect(pendingBoot).rejects.toThrow("was disposed while starting");
    const rowsAfterRace = await envContainers.list();
    expect(
      rowsAfterRace.filter((row) => row.status === "running"),
      "late handle from racing boot was closed on settlement"
    ).toHaveLength(0);
    expect(
      rowsAfterRace.at(-1)?.status,
      "racing container transitioned to stopped"
    ).toBe("stopped");
    await envContainers.shutdown();

    const wtDriver = createFakeDriver({ connect: true });
    const wtContainers = createContainers({
      driver: wtDriver,
      instanceLabel: "hardening-wt-persistent",
      store: new MemoryContainerStore(),
    });
    const mountPersistent = sandbox({ image: "img:wt" }).persistent({
      key: "wt-mount",
    });
    const nonePersistent = sandbox({
      image: "img:wt",
      mount: "none",
    }).persistent({ key: "wt-none" });
    const filesPersistent = sandbox({
      files: { "ok.txt": "yes" },
    }).persistent({ key: "wt-files" });

    const badInstanceStep = step("bad-instance-step").do(async () => {
      await mountPersistent.exec(["true"]);
      return "unreachable";
    });
    const okInstanceStep = step("ok-instance-step").do(async () => {
      const noneRes = await nonePersistent.exec(["echo", "none"]);
      const filesRes = await filesPersistent.exec(["echo", "files"]);
      return { filesExit: filesRes.exitCode, noneExit: noneRes.exitCode };
    });
    const badInstanceWf = workflow("bad-instance-wf")
      .config({ sandbox: false, worktree: true })
      .next(badInstanceStep);
    const okInstanceWf = workflow("ok-instance-wf")
      .config({ sandbox: false, worktree: true })
      .next(okInstanceStep);
    const wtCatalog = Catalog.collect([
      mountPersistent,
      nonePersistent,
      filesPersistent,
      badInstanceStep,
      okInstanceStep,
      badInstanceWf,
      okInstanceWf,
    ]);
    const wtEngine = await startEngine({
      catalog: wtCatalog,
      containers: wtContainers,
      live: true,
      print: () => undefined,
      root,
      workspaceId: "wt-persistent-instance-test",
    });
    engines.push(wtEngine);
    setHost(wtEngine, wtCatalog);

    await expect(
      run.invoke(badInstanceWf),
      "ad-hoc workspace-mounted persistent sandbox rejected in ephemeral worktree"
    ).rejects.toThrow(
      "persistent sandbox cannot bind-mount an ephemeral per-run worktree"
    );
    await expect(
      run.invoke(okInstanceWf),
      "mount: 'none' and files persistent sandboxes allowed in ephemeral worktree"
    ).resolves.toEqual({ filesExit: 0, noneExit: 0 });
  });

  it("isolates dynamic child setup workspace, inherits step overrides into dynamic children, cleans up failed setup worktrees, and preserves durable on-success worktrees on failure", async () => {
    const parentDir = temporaryDirectory("marbles-tree-hardening-");
    const repoA = join(parentDir, "repo-a");
    const repoB = join(parentDir, "repo-b");
    initGitRepo(repoA);
    initGitRepo(repoB);

    const wsB = workspace({ path: "../repo-b" });

    const childLeaf = step("child-leaf").do(() => ({
      cwd: run.cwd,
      ws: workspace.current.root,
    }));
    const childWfB = workflow("child-wf-b")
      .config({ sandbox: false, workspace: wsB, worktree: false })
      .next(childLeaf);

    const plainDynamicStep = step("plain-dynamic-step").do(() => ({
      cwd: run.cwd,
      ws: workspace.current.root,
    }));
    const plainDynamicWf = workflow("plain-dynamic-wf").next(plainDynamicStep);
    const overriddenCaller = step("overridden-caller")
      .config({ sandbox: false, workspace: wsB, worktree: false })
      .do(async () => {
        const dynStepOut = (await run.invoke(plainDynamicStep, {})) as {
          readonly cwd: string | null;
          readonly ws: string;
        };
        const dynWfOut = (await run.invoke(plainDynamicWf, {})) as {
          readonly cwd: string | null;
          readonly ws: string;
        };
        return { dynStepOut, dynWfOut };
      });
    const callerInA = step("caller-in-a").do(async () => {
      const childBOut = (await run.invoke(childWfB, {})) as {
        readonly cwd: string | null;
        readonly ws: string;
      };
      return { callerWs: workspace.current.root, childBOut };
    });
    const collectStep = step("collect-parent")
      .input(
        z.object({
          fromA: z.unknown(),
          fromOverride: z.unknown(),
        })
      )
      .do((input) => input);
    const parentWf = workflow("parent-wf")
      .config({ sandbox: false, worktree: false })
      .parallel({ fromA: callerInA, fromOverride: overriddenCaller })
      .next(collectStep);

    let knownWorktrees: readonly string[] = [];
    const newWorktree = () =>
      worktreesOf(repoA).find((path) => !knownWorktrees.includes(path));
    let failedAlwaysWt: string | undefined;
    const failSetupAlwaysWf = lockedWorkflow(
      "fail-setup-always",
      () => {
        failedAlwaysWt = newWorktree();
        throw new Error("boom in always setup");
      },
      { config: { sandbox: false, worktree: { cleanup: "always" } } }
    );
    let failedOnSuccessWt: string | undefined;
    const failSetupOnSuccessWf = lockedWorkflow(
      "fail-setup-on-success",
      () => {
        failedOnSuccessWt = newWorktree();
        throw new Error("boom in on-success setup");
      },
      { config: { sandbox: false, worktree: { cleanup: "on-success" } } }
    );

    let durableFailedWt: string | undefined;
    const durableCallerStep = step("durable-caller")
      .config({ sandbox: false, worktree: false })
      .do(async () => {
        await durable("failing-durable", () => {
          durableFailedWt = worktree.current?.root;
          throw new Error("durable failure");
        });
        return "unreachable";
      });

    const catalog = Catalog.collect({
      config: defineConfig({
        sandbox: false,
        worktree: { cleanup: "on-success" },
      }),
      declarations: [
        wsB,
        childLeaf,
        childWfB,
        plainDynamicStep,
        plainDynamicWf,
        overriddenCaller,
        callerInA,
        collectStep,
        parentWf,
        failSetupAlwaysWf,
        failSetupOnSuccessWf,
        durableCallerStep,
      ],
    });
    const engine = await startEngine({
      catalog,
      live: true,
      print: () => undefined,
      root: repoA,
      workspaceId: "tree-hardening-test",
    });
    engines.push(engine);
    setHost(engine, catalog);

    const parentOut = (await run.invoke(parentWf)) as {
      readonly fromA: {
        readonly callerWs: string;
        readonly childBOut: {
          readonly cwd: string | null;
          readonly ws: string;
        };
      };
      readonly fromOverride: {
        readonly dynStepOut: {
          readonly cwd: string | null;
          readonly ws: string;
        };
        readonly dynWfOut: { readonly cwd: string | null; readonly ws: string };
      };
    };
    expect(parentOut.fromA.callerWs).toBe(repoA);
    expect(parentOut.fromA.childBOut.ws).toBe(repoB);
    expect(
      parentOut.fromOverride.dynStepOut,
      "dynamically invoked step inherited calling step override (repoB)"
    ).toEqual({ cwd: repoB, ws: repoB });
    expect(
      parentOut.fromOverride.dynWfOut,
      "dynamically invoked workflow inherited calling step override (repoB)"
    ).toEqual({ cwd: repoB, ws: repoB });

    knownWorktrees = worktreesOf(repoA);
    await expect(run.invoke(failSetupAlwaysWf)).rejects.toThrow(
      "boom in always setup"
    );
    expect(
      failedAlwaysWt,
      "worktree created before setup failure"
    ).toBeTruthy();
    expect(
      failedAlwaysWt !== undefined && existsSync(failedAlwaysWt),
      "cleanup: always removed worktree when initial setup threw"
    ).toBe(false);

    knownWorktrees = worktreesOf(repoA);
    await expect(run.invoke(failSetupOnSuccessWf)).rejects.toThrow(
      "boom in on-success setup"
    );
    expect(failedOnSuccessWt).toBeTruthy();
    expect(
      failedOnSuccessWt !== undefined && existsSync(failedOnSuccessWt),
      "cleanup: on-success preserved worktree when initial setup threw"
    ).toBe(true);

    await expect(run.invoke(durableCallerStep)).rejects.toThrow(
      "durable failure"
    );
    expect(
      durableFailedWt,
      "durable step cut a worktree from default"
    ).toBeTruthy();
    expect(
      durableFailedWt !== undefined && existsSync(durableFailedWt),
      "durable failure settled with failed outcome and preserved on-success worktree"
    ).toBe(true);
  });

  it("memoizes RunEnvironment.prepare across concurrent callers, retries after failure, and keeps ledger entries when worktree removal fails", async () => {
    const root = temporaryDirectory("marbles-prepare-race-");
    initGitRepo(root);

    const driver = createFakeDriver({ connect: true });
    const containers = createContainers({
      driver,
      instanceLabel: "prepare-race-test",
      store: new MemoryContainerStore(),
    });
    const sandboxes = new SandboxesManager({
      containers: () => Promise.resolve(containers),
      root,
    });
    const workspaces = new WorkspacesManager({
      gitAt: nodeGitAt({}),
      root,
    });
    const baseGit = workspaces.gitAt(root);
    if (baseGit === undefined) {
      throw new Error("expected git repo");
    }

    let failFirstCut = true;
    let cutCalls = 0;
    let releaseCut: (() => void) | undefined;
    const cutEntered = Promise.withResolvers<void>();
    const wrappedGit = {
      ...baseGit,
      hasBranch: baseGit.hasBranch.bind(baseGit),
      head: baseGit.head.bind(baseGit),
      isDirty: baseGit.isDirty.bind(baseGit),
      status: baseGit.status.bind(baseGit),
      worktree: async (
        opts?: Parameters<typeof baseGit.worktree>[0]
      ): Promise<Awaited<ReturnType<typeof baseGit.worktree>>> => {
        cutCalls += 1;
        if (failFirstCut) {
          failFirstCut = false;
          throw new Error("transient worktree failure");
        }
        cutEntered.resolve();
        await new Promise<void>((resolve) => {
          releaseCut = resolve;
        });
        return baseGit.worktree(opts);
      },
      worktrees: baseGit.worktrees.bind(baseGit),
    };
    vi.spyOn(workspaces, "gitAt").mockReturnValue(wrappedGit);

    const ledger = new Ledger();
    const { signal } = new AbortController();
    const persistentBox = sandbox({ image: "img:race-prep" }).persistent({
      key: "race-prep-box",
    });
    const env = createRunEnvironment({
      config: { worktree: true },
      ledger,
      name: "prep-race",
      path: ["prep-race"],
      root,
      runId: "rn-prep-race",
      sandboxes,
      signal: () => signal,
      workspaces,
    });

    await expect(
      env.prepare(),
      "initial prepare failure rejects"
    ).rejects.toThrow("transient worktree failure");
    expect(
      env.worktree,
      "worktree remains null after failed prepare"
    ).toBeNull();

    const p1 = env.prepare();
    await cutEntered.promise;
    const concurrentPersistent = env.sharedInstance(persistentBox);
    let concurrentResolved = false;
    concurrentPersistent.then(
      () => {
        concurrentResolved = true;
      },
      () => undefined
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      concurrentResolved,
      "concurrent caller waits on in-flight prepare instead of mounting raw workspaceRoot"
    ).toBe(false);

    releaseCut?.();
    await p1;
    await expect(
      concurrentPersistent,
      "concurrent persistent sandbox sees prepared worktree and rejects"
    ).rejects.toThrow(
      "persistent sandbox cannot bind-mount an ephemeral per-run worktree"
    );
    expect(cutCalls, "retry cut worktree once after failure").toBe(2);
    expect(
      env.worktree,
      "worktree active after concurrent prepare"
    ).not.toBeNull();
    expect(
      driver.handles,
      "no persistent container booted against raw workspaceRoot"
    ).toHaveLength(0);

    const createdWorktree = env.worktree;
    if (createdWorktree === null) {
      throw new Error("expected created worktree");
    }
    const origRemove = createdWorktree.remove.bind(createdWorktree);
    let failRemove = true;
    vi.spyOn(createdWorktree, "remove").mockImplementation(async () => {
      if (failRemove) {
        failRemove = false;
        throw new Error("worktree directory busy");
      }
      await origRemove();
    });

    await expect(
      env.dispose("complete"),
      "worktree removal failure surfaces instead of being swallowed"
    ).rejects.toThrow("worktree directory busy");
    expect(
      Object.keys(ledger.toJSON()).some((k) =>
        k.startsWith("marbles:env-worktree:")
      ),
      "ledger keeps worktree entry when removal fails"
    ).toBe(true);
    expect(
      existsSync(createdWorktree.root),
      "worktree still on disk after failed removal"
    ).toBe(true);

    await env.dispose("complete");
    expect(
      Object.keys(ledger.toJSON()).some((k) =>
        k.startsWith("marbles:env-worktree:")
      ),
      "ledger cleared only after worktree removal succeeds"
    ).toBe(false);
    expect(
      existsSync(createdWorktree.root),
      "worktree removed after retry succeeds"
    ).toBe(false);

    await expect(
      env.prepare(),
      "prepare() after dispose() rejects instead of recreating a worktree"
    ).rejects.toThrow("has been disposed");

    const legacyWt = await baseGit.worktree({ base: "HEAD" });
    const legacyLedger = new Ledger({
      "marbles:env-worktree:legacy-wf": {
        branch: legacyWt.branch,
        cleanup: "always",
        repository: legacyWt.repository,
        root: legacyWt.root,
      },
    });
    const legacyEnv = createRunEnvironment({
      config: { worktree: true },
      kind: "workflow",
      ledger: legacyLedger,
      name: "legacy-wf",
      path: ["legacy-wf"],
      root,
      runId: "rn-legacy",
      sandboxes,
      signal: () => signal,
      workspaces: new WorkspacesManager({ gitAt: nodeGitAt({}), root }),
    });
    await legacyEnv.prepare();
    expect(
      legacyEnv.worktree?.root,
      "legacy checkpoint worktree is reattached and migrated instead of cutting a fresh worktree"
    ).toBe(legacyWt.root);
    expect(
      legacyLedger.has("marbles:env-worktree:legacy-wf"),
      "legacy ledger key cleared after migration"
    ).toBe(false);
    expect(
      legacyLedger.has('marbles:env-worktree:workflow:["legacy-wf"]'),
      "migrated under namespaced workflow key"
    ).toBe(true);

    const cleanupErrors: unknown[] = [];
    const scopes = new RunScopes(undefined, (_runId, error) =>
      cleanupErrors.push(error)
    );
    const { Step } = await import("@foundry/workflows/step");
    await scopes.open("rn-legacy", root, undefined, (scope) => {
      scope.registerEnvironment(legacyEnv);
      return Promise.resolve(
        Step.create<unknown, unknown>({
          execute: () => Promise.resolve("ok"),
          input: {},
          name: "legacy-wf",
        })
      );
    });
    const legacyActiveWt = legacyEnv.worktree;
    if (legacyActiveWt === null) {
      throw new Error("expected reattached legacy worktree");
    }
    const legacyOrigRemove = legacyWt.remove.bind(legacyWt);
    let failLegacyRemove = true;
    vi.spyOn(legacyActiveWt, "remove").mockImplementation(async () => {
      if (failLegacyRemove) {
        failLegacyRemove = false;
        throw new Error("transient cleanup error");
      }
      await legacyOrigRemove();
    });
    await expect(
      scopes.settle("rn-legacy", "complete"),
      "RunScopes.settle reports cleanup failure without turning completed run into rejection"
    ).resolves.toBeUndefined();
    expect(cleanupErrors, "cleanup error reported via onError").toHaveLength(1);
    expect(
      existsSync(legacyWt.root),
      "worktree remains on disk after transient cleanup failure"
    ).toBe(true);
    await scopes.flushPendingCleanup();
    expect(
      existsSync(legacyWt.root),
      "flushPendingCleanup retries retained cleanup and removes worktree"
    ).toBe(false);

    await containers.shutdown();
  });

  it("preserves suspended run worktrees across engine retirement and disambiguates workflow vs root-step worktree ledger keys", async () => {
    const parentDir = temporaryDirectory("marbles-retire-wt-");
    const repoA = join(parentDir, "repo-a");
    const repoB = join(parentDir, "repo-b");
    const state = join(parentDir, "state");
    const feedRoot = join(parentDir, "feed");
    initGitRepo(repoA);
    initGitRepo(repoB);

    const wsB = workspace({ path: "../repo-b" });

    const makeDefs = () => {
      const workflowMarkerStep = step("workflow-marker-step")
        .config({ sandbox: false })
        .do(() => {
          const wfWt = worktree.current;
          if (wfWt === null) {
            throw new Error("expected workflow worktree");
          }
          writeFileSync(join(wfWt.root, "wf-marker.txt"), "wf-before-retire");
          return { repository: wfWt.repository, root: wfWt.root };
        });
      const rootStep = step("root-step")
        .config({ sandbox: false, workspace: wsB, worktree: true })
        .input(
          z.object({
            wf: z.object({ repository: z.string(), root: z.string() }),
          })
        )
        .do(async ({ wf }) => {
          const stepWt = worktree.current;
          if (stepWt === null) {
            throw new Error("expected step worktree");
          }
          const wfMarker = join(wf.root, "wf-marker.txt");
          const stepMarker = join(stepWt.root, "step-marker.txt");
          if (!existsSync(stepMarker)) {
            writeFileSync(stepMarker, "step-before-retire");
          }
          await run.ask.approval({ title: "Resume after retire?" });
          return {
            stepMarker: readFileSync(stepMarker, "utf8"),
            stepRepo: stepWt.repository,
            stepRoot: stepWt.root,
            wfMarker: readFileSync(wfMarker, "utf8"),
            wfRepo: wf.repository,
            wfRoot: wf.root,
          };
        });
      const mainWf = workflow("retire-wt-wf")
        .config({ sandbox: false, worktree: { cleanup: "always" } })
        .parallel({ wf: workflowMarkerStep })
        .next(rootStep);
      return { mainWf, rootStep, workflowMarkerStep };
    };

    const defs1 = makeDefs();
    const feed1 = openFeed(feedRoot, { id: "retire-wt", root: repoA });
    const engine1 = await startEngine({
      artifacts: feed1.artifacts,
      askable: true,
      collect: [wsB, defs1.workflowMarkerStep, defs1.rootStep, defs1.mainWf],
      dataDir: state,
      live: true,
      print: () => undefined,
      root: repoA,
      workspaceId: "retire-wt",
    });
    engines.push(engine1);

    const launched = await engine1.launch("retire-wt-wf", {});
    launched.result.catch(() => undefined);

    await expect
      .poll(
        async () =>
          (await feed1.read()).filter((e) => e.input?.status === "open").length,
        { timeout: 5000 }
      )
      .toBe(1);

    const scope1 = engine1.scopes.get(launched.id);
    const ledgerEntries = Object.entries(scope1?.ledger.toJSON() ?? {}).filter(
      ([k]) => k.startsWith("marbles:env-worktree:")
    );
    expect(
      ledgerEntries,
      "workflow and root-step overrides stored under distinct ledger keys"
    ).toHaveLength(2);
    const savedRoots = ledgerEntries.map(
      ([, v]) => (v as { readonly root: string }).root
    );
    expect(new Set(savedRoots).size, "two distinct worktree roots").toBe(2);

    const { ended } = await engine1.retire(thisProcess());
    await ended;
    await engine1.stop();
    await engine1.dispose();
    engines.splice(engines.indexOf(engine1), 1);

    for (const wtRoot of savedRoots) {
      expect(
        existsSync(wtRoot),
        `suspended run worktree ${wtRoot} preserved after retiring engine disposed`
      ).toBe(true);
    }

    const defs2 = makeDefs();
    const feed2 = openFeed(feedRoot, { id: "retire-wt", root: repoA });
    const engine2 = await startEngine({
      artifacts: feed2.artifacts,
      askable: true,
      collect: [wsB, defs2.workflowMarkerStep, defs2.rootStep, defs2.mainWf],
      dataDir: state,
      live: true,
      print: () => undefined,
      root: repoA,
      workspaceId: "retire-wt",
    });
    engines.push(engine2);

    const open = (await feed2.read()).find((e) => e.input?.status === "open");
    if (open === undefined) {
      throw new Error("expected open approval on successor engine");
    }
    await engine2.answer(open.id, "approve");

    await expect
      .poll(
        async () =>
          (await engine2.runs()).find((r) => r.id === launched.id)?.status,
        { timeout: 10_000 }
      )
      .toBe("complete");

    const resumedRecord = (await engine2.runs()).find(
      (r) => r.id === launched.id
    );
    const output = resumedRecord?.output as {
      readonly stepMarker: string;
      readonly stepRepo: string;
      readonly stepRoot: string;
      readonly wfMarker: string;
      readonly wfRepo: string;
      readonly wfRoot: string;
    };
    expect(output.wfRepo, "workflow worktree stayed in repoA").toBe(repoA);
    expect(output.stepRepo, "step worktree stayed in repoB").toBe(repoB);
    expect(output.wfRoot, "workflow reattached to original worktree").toBe(
      savedRoots.find((r) => r === output.wfRoot)
    );
    expect(output.stepRoot, "step reattached to original worktree").toBe(
      savedRoots.find((r) => r === output.stepRoot)
    );
    expect(output.wfRoot, "workflow and step worktrees distinct").not.toBe(
      output.stepRoot
    );
    expect(output.wfMarker, "workflow worktree edits survived retire").toBe(
      "wf-before-retire"
    );
    expect(output.stepMarker, "step worktree edits survived retire").toBe(
      "step-before-retire"
    );

    await expect
      .poll(() => savedRoots.every((wtRoot) => !existsSync(wtRoot)), {
        timeout: 5000,
      })
      .toBe(true);
  });

  it("rejects persistent sandbox reuse on image/network/secrets/env mismatch and enforces worktree guard on sandbox.start()", async () => {
    const root = temporaryDirectory("marbles-persistent-mismatch-");
    initGitRepo(root);

    const driver = createFakeDriver({
      capabilities: {
        network: ["none", "internet", "open", "allowlist"],
        secrets: true,
      },
      connect: true,
    });
    const containers = createContainers({
      driver,
      instanceLabel: "persistent-mismatch",
      store: new MemoryContainerStore(),
    });
    const manager = new SandboxesManager({
      containers: () => Promise.resolve(containers),
      root,
    });

    const base = sandbox({
      image: "img:v1",
      network: "none",
      publicEnvironment: { NODE_ENV: "development" },
      secrets: [{ hosts: ["api.example.com"], name: "TOKEN" }],
    }).persistent({ key: "shared-key" });
    const diffImage = sandbox({
      image: "img:v2",
      network: "none",
      publicEnvironment: { NODE_ENV: "development" },
      secrets: [{ hosts: ["api.example.com"], name: "TOKEN" }],
    }).persistent({ key: "shared-key" });
    const diffNetwork = sandbox({
      image: "img:v1",
      network: "internet",
      publicEnvironment: { NODE_ENV: "development" },
      secrets: [{ hosts: ["api.example.com"], name: "TOKEN" }],
    }).persistent({ key: "shared-key" });
    const diffSecrets = sandbox({
      image: "img:v1",
      network: "none",
      publicEnvironment: { NODE_ENV: "development" },
      secrets: [{ hosts: ["other.example.com"], name: "TOKEN" }],
    }).persistent({ key: "shared-key" });
    const diffEnv = sandbox({
      image: "img:v1",
      network: "none",
      publicEnvironment: { NODE_ENV: "production" },
      secrets: [{ hosts: ["api.example.com"], name: "TOKEN" }],
    }).persistent({ key: "shared-key" });

    const h1 = await manager.start(base);
    const h1Same = await manager.start(base);
    expect(h1Same.id, "identical persistent spec reuses container").toBe(h1.id);

    const hImg = await manager.start(diffImage);
    expect(hImg.id, "image mismatch boots fresh container").not.toBe(h1.id);

    const hNet = await manager.start(diffNetwork);
    expect(hNet.id, "network mismatch boots fresh container").not.toBe(h1.id);

    const hSec = await manager.start(diffSecrets);
    expect(hSec.id, "secrets mismatch boots fresh container").not.toBe(h1.id);

    const hEnv = await manager.start(diffEnv);
    expect(
      hEnv.id,
      "publicEnvironment mismatch boots fresh container"
    ).not.toBe(h1.id);

    const noneBase = sandbox({ image: "img:n1", mount: "none" }).persistent({
      key: "none-key",
    });
    const noneDiff = sandbox({ image: "img:n2", mount: "none" }).persistent({
      key: "none-key",
    });
    const hNone1 = await manager.start(noneBase);
    const replayedNone = await manager.startShared(noneDiff, {
      recordedId: hNone1.id,
      signal: () => undefined,
    });
    expect(
      replayedNone.containerId,
      "mount: 'none' recordedId does not reuse persistent container with mismatched image"
    ).not.toBe(hNone1.id);

    await Promise.all([
      h1.close(),
      h1Same.close(),
      hImg.close(),
      hNet.close(),
      hSec.close(),
      hEnv.close(),
      hNone1.close(),
      replayedNone.handle.close(),
    ]);

    const badStartPersistent = sandbox({ image: "img:start-wt" }).persistent({
      key: "start-wt-key",
    });
    const okStartPersistent = sandbox({
      image: "img:start-wt",
      mount: "none",
    }).persistent({ key: "start-wt-none-key" });

    const badStartStep = step("bad-start-step").do(async () => {
      await sandbox.start(badStartPersistent);
      return "unreachable";
    });
    const okStartStep = step("ok-start-step").do(async () => {
      const box = await sandbox.start(okStartPersistent);
      return box.id;
    });
    const badStartWf = workflow("bad-start-wf")
      .config({ sandbox: false, worktree: true })
      .next(badStartStep);
    const okStartWf = workflow("ok-start-wf")
      .config({ sandbox: false, worktree: true })
      .next(okStartStep);

    const engine = await startEngine({
      collect: [badStartStep, okStartStep, badStartWf, okStartWf],
      containers,
      live: true,
      print: () => undefined,
      root,
      workspaceId: "sandbox-start-wt-guard",
    });
    engines.push(engine);

    await expect(
      engine.run("bad-start-wf", {}),
      "sandbox.start(persistentBox) rejected inside ephemeral worktree"
    ).rejects.toThrow(
      "persistent sandbox cannot bind-mount an ephemeral per-run worktree"
    );
    await expect(
      engine.run("ok-start-wf", {}),
      "sandbox.start(mount: 'none' persistentBox) allowed inside ephemeral worktree"
    ).resolves.toBeTruthy();

    const ancestorRootStep = step("ancestor-root-step")
      .config({ sandbox: false })
      .do(() => {
        const ancestorRoot = worktree.current?.root;
        if (ancestorRoot === undefined) {
          throw new Error("expected ancestor workflow worktree");
        }
        return { root: ancestorRoot };
      });
    const ancestorMountStep = step("ancestor-mount-step")
      .config({ sandbox: false, worktree: false })
      .input(z.object({ ancestor: z.object({ root: z.string() }) }))
      .do(async ({ ancestor }) => {
        const badAncestorBox = sandbox({
          image: "img:ancestor",
          mount: workspace({ path: ancestor.root }),
        }).persistent({ key: "ancestor-key" });
        await sandbox.start(badAncestorBox);
        return "unreachable";
      });
    const ancestorMountWf = workflow("ancestor-mount-wf")
      .config({ sandbox: false, worktree: true })
      .parallel({ ancestor: ancestorRootStep })
      .next(ancestorMountStep);
    const ancestorEngine = await startEngine({
      collect: [ancestorRootStep, ancestorMountStep, ancestorMountWf],
      containers,
      live: true,
      print: () => undefined,
      root,
      workspaceId: "ancestor-wt-guard",
    });
    engines.push(ancestorEngine);
    await expect(
      ancestorEngine.run("ancestor-mount-wf", {}),
      "sandbox.start(persistentBox) rejects explicit mount of ancestor workflow worktree"
    ).rejects.toThrow(
      "persistent sandbox cannot bind-mount an ephemeral per-run worktree"
    );

    const replayStore = new MemoryContainerStore();
    const replayContainers = createContainers({
      driver: createFakeDriver({
        capabilities: {
          network: ["none", "internet", "open", "allowlist"],
          secrets: true,
        },
        connect: true,
      }),
      instanceLabel: "scoped-replay-spec",
      store: replayStore,
    });
    const replayManager = new SandboxesManager({
      containers: () => Promise.resolve(replayContainers),
      root,
    });
    const replayScope = (await import("~/lib/runs/scope")).RunScope;
    const scope = new replayScope("rn-replay-spec", root);
    const frame = scope.frame(["replay"]);
    const scoped = replayManager.scoped({
      frame,
      scope,
      write: () => undefined,
    });
    const v1 = sandbox({ image: "img:v1", mount: "none" }).persistent({
      key: "replay-key",
    });
    const v2 = sandbox({ image: "img:v2", mount: "none" }).persistent({
      key: "replay-key",
    });
    const firstHandle = await scoped.start(v1);
    await scope.enter(frame);
    const secondHandle = await scoped.start(v2);
    expect(
      secondHandle.id,
      "scoped().start() replay rejects mismatched persistent image instead of reopening recorded id"
    ).not.toBe(firstHandle.id);
    await scope.settle("complete");
    await replayContainers.shutdown();
  });

  it("preserves an explicit caller profile when drilling a workflow sandbox instead of overwriting it with the workflow profile", async () => {
    const root = temporaryDirectory("marbles-profile-drill-");
    initGitRepo(root);
    const driver = createFakeDriver({ connect: true });
    const containers = createContainers({
      driver,
      instanceLabel: "marbles-profile-drill-test",
      store: new MemoryContainerStore(),
    });

    const usage = {
      inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 0, total: 0 },
      outputTokens: { reasoning: 0, text: 0, total: 0 },
    };
    const writeAttempts = new Map<string, number>();
    const makeModel = () =>
      new MockLanguageModelV4({
        doStream: async (options) => {
          const promptText = JSON.stringify(options.prompt);
          const target = promptText.includes("strict-probe")
            ? "/workspace/strict.txt"
            : "/workspace/inherited.txt";
          const count = writeAttempts.get(target) ?? 0;
          writeAttempts.set(target, count + 1);
          return {
            stream: simulateReadableStream<LanguageModelV4StreamPart>({
              chunks:
                count === 0
                  ? [
                      {
                        input: JSON.stringify({
                          content: "written",
                          file_path: target,
                        }),
                        toolCallId: `write-${target}`,
                        toolName: "write",
                        type: "tool-call",
                      },
                      {
                        finishReason: { raw: undefined, unified: "tool-calls" },
                        type: "finish",
                        usage,
                      },
                    ]
                  : [
                      { id: "t1", type: "text-start" },
                      { delta: "done", id: "t1", type: "text-delta" },
                      { id: "t1", type: "text-end" },
                      {
                        finishReason: { raw: undefined, unified: "stop" },
                        type: "finish",
                        usage,
                      },
                    ],
            }),
          };
        },
      });

    const models = new Models({
      providers: [
        {
          available: true,
          id: "fake",
          languageModel: () => makeModel(),
          models: [{ id: "m1", kind: "text", modelId: "m1" }],
        },
      ],
    });

    const permissive: HarnessPermissionProfile = {
      allowedTools: ["read", "write"],
      disallowedTools: [],
      maxSteps: 5,
      mode: "scheduled",
      unresolved: "deny",
    };
    const strict: HarnessPermissionProfile = {
      allowedTools: ["read"],
      disallowedTools: ["write"],
      maxSteps: 5,
      mode: "scheduled",
      unresolved: "deny",
    };

    const box = sandbox({ image: "img:profile" });
    const coder = agent({ name: "profile-coder", prompt: "Work in sandbox." });

    const runStep = step("profile-step").do(async () => {
      const currentBox = await activeRunSandbox();
      if (currentBox === null) {
        throw new Error("expected workflow sandbox");
      }
      await currentBox.files.copyIn({
        "/workspace/inherited.txt": "initial",
        "/workspace/strict.txt": "initial",
      });

      const strictSession = await coder.session({ profile: strict });
      await strictSession.generate("strict-probe");

      const inheritedSession = await coder.session();
      await inheritedSession.generate("inherited-probe");

      const strictFile = await currentBox.files.readFile(
        "/workspace/strict.txt"
      );
      const inheritedFile = await currentBox.files.readFile(
        "/workspace/inherited.txt"
      );
      return {
        inheritedWritten:
          inheritedFile === null
            ? null
            : new TextDecoder().decode(inheritedFile),
        strictWritten:
          strictFile === null ? null : new TextDecoder().decode(strictFile),
      };
    });

    const wf = workflow("profile-wf")
      .config({ profile: permissive, sandbox: box, worktree: false })
      .next(runStep);

    const catalog = Catalog.collect([box, coder, runStep, wf]);
    const engine = await startEngine({
      catalog,
      containers,
      live: true,
      models,
      print: () => undefined,
      root,
      workspaceId: "profile-drill-test",
    });
    engines.push(engine);
    setHost(engine, catalog);

    const out = (await run.invoke(wf)) as {
      readonly inheritedWritten: string | null;
      readonly strictWritten: string | null;
    };
    expect(
      out.strictWritten,
      "explicit strict caller profile blocked write despite permissive workflow profile"
    ).toBe("initial");
    expect(
      out.inheritedWritten,
      "omitted caller profile still inherited workflow profile"
    ).toBe("written");
  });
});
