import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { connect as connectSocket } from "node:net";
import { dirname, join, resolve as resolvePath } from "node:path";
import { SqliteSessionStore } from "@foundry/agents/store/sqlite";
import { Artifacts } from "@foundry/artifacts";
import { SqliteArtifactStore } from "@foundry/artifacts/store/sqlite";
import { SqliteContainerStore } from "@foundry/sandbox/store/sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { writeAsHost } from "~/database/open";
import { DatabaseSessionStore } from "~/database/sessions";
import { Channel, socketTransport } from "~/process/channel";
import { connect } from "~/process/client";
import {
  type CommandHandlers,
  DAEMON_ERROR_CODES,
  dispatchCommand,
} from "~/process/contract";
import { type Daemon, startDaemon } from "~/process/daemon";
import { readProcessGenerations } from "~/process/instance";
import { testHome } from "./helpers/home";

const zodPath = createRequire(import.meta.url).resolve("zod");
const DAEMON_IMPORT_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;

const daemons: Daemon[] = [];

afterEach(async () => {
  while (daemons.length > 0) {
    await daemons.pop()?.close();
  }
});

async function waitForFile(path: string, timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const content = readFileSync(path, "utf8");
      if (content.length > 0) {
        return content;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${path}`);
}

describe("daemon validated command interface", () => {
  it("resolves workspaces over the socket and preserves ambiguous candidates on the wire", async () => {
    const home = testHome({ providers: false });
    const firstRoot = join(home.path, "one", "app");
    const secondRoot = join(home.path, "two", "app");
    mkdirSync(firstRoot, { recursive: true });
    mkdirSync(secondRoot, { recursive: true });
    const firstSource = join(firstRoot, "marbles.config.ts");
    const secondSource = join(secondRoot, "marbles.config.ts");
    writeFileSync(firstSource, 'import "@foundry.sh/marbles";\n');
    writeFileSync(secondSource, 'import "@foundry.sh/marbles";\n');

    const daemon = await startDaemon({ layout: home.layout });
    daemons.push(daemon);
    const client = await connect({ layout: home.layout, start: false });
    try {
      const first = await client.attach(firstSource, { root: firstRoot });
      const second = await client.attach(secondSource, { root: secondRoot });

      const byCwd = await client.command("workspaces.resolve", {
        cwd: firstRoot,
      });
      expect(byCwd.workspace).toMatchObject({
        entry: { hosted: true, id: first.id, root: first.root },
        kind: "recorded",
        matchedBy: "cwd",
      });

      const byId = await client.command("workspaces.resolve", {
        selector: second.id,
      });
      expect(byId.workspace).toMatchObject({
        entry: { hosted: true, id: second.id, root: second.root },
        kind: "recorded",
        matchedBy: "id",
      });

      await expect(
        client.command("workspaces.resolve", { selector: "app" })
      ).rejects.toMatchObject({
        candidates: expect.arrayContaining([
          { id: first.id, root: first.root },
          { id: second.id, root: second.root },
        ]),
        code: "ambiguous_workspace",
        name: "DaemonCommandError",
      });

      const sharedSessionId = "sess-shared-1";
      const now = Date.now();
      await writeAsHost(home.layout.state, async (database) => {
        for (const workspaceId of [first.id, second.id]) {
          const sessions = new SqliteSessionStore({
            database,
            scope: workspaceId,
          });
          await sessions.commit({
            putSessions: [
              {
                createdAt: now,
                id: sharedSessionId,
                parentMessageId: null,
                parentSessionId: null,
                status: "active",
                title: `Session in ${workspaceId}`,
                updatedAt: now,
              },
            ],
          });
        }
      });

      await expect(
        client.command("sessions.get", { id: sharedSessionId })
      ).rejects.toMatchObject({
        candidates: expect.arrayContaining([
          { id: first.id, root: first.root },
          { id: second.id, root: second.root },
        ]),
        code: "ambiguous_resource",
        name: "DaemonCommandError",
      });

      const disambiguated = await client.command("sessions.get", {
        id: sharedSessionId,
        workspace: first.id,
      });
      expect(disambiguated.item.workspaceId).toBe(first.id);
    } finally {
      client.close();
    }
  }, 60_000);

  it("rejects work-starting commands with not_ready while the daemon is stopping", async () => {
    expect(new Set(DAEMON_ERROR_CODES).size).toBe(DAEMON_ERROR_CODES.length);
    const unusedHandlers = {} as CommandHandlers;
    await expect(
      dispatchCommand(
        "tasks.create",
        { tasks: [{ title: "Blocked" }], workspace: "ws-1" },
        unusedHandlers,
        { acceptingWork: false }
      )
    ).rejects.toMatchObject({
      code: "not_ready",
      name: "DaemonCommandError",
    });
    await expect(
      dispatchCommand(
        "runs.dispatchWorkflow",
        { name: "greet", workspace: "ws-1" },
        unusedHandlers,
        { acceptingWork: false }
      )
    ).rejects.toMatchObject({
      code: "not_ready",
      name: "DaemonCommandError",
    });
  });

  it("validates strictly at the boundary, fires observers on hosted task mutations, and serves durable reads when stopped", async () => {
    const home = testHome({ providers: false });
    const root = join(home.path, "project");
    mkdirSync(root, { recursive: true });
    const observerLog = join(root, "task-observer.txt");
    const source = join(root, "marbles.config.ts");
    writeFileSync(
      source,
      [
        'import { writeFileSync } from "node:fs";',
        'import { observe, step, tasks } from "@foundry.sh/marbles";',
        `import { z } from ${JSON.stringify(zodPath)};`,
        'export const greet = step("greet")',
        "  .input(z.object({ name: z.string() }))",
        '  .do((input) => ({ greeting: "Hello " + input.name }));',
        `export const watchTasks = observe(tasks, (event) => { writeFileSync(${JSON.stringify(observerLog)}, event.type); }, { name: "watch-tasks" });`,
        "",
      ].join("\n")
    );

    const daemon = await startDaemon({ layout: home.layout });
    daemons.push(daemon);
    const client = await connect({ layout: home.layout, start: false });
    const wire = new Channel(
      socketTransport(connectSocket(home.layout.socket))
    );

    try {
      const summary = await client.attach(source, { root });

      await expect(
        wire.request("workspace.describe", { id: summary.id })
      ).rejects.toMatchObject({
        code: "unknown_command",
        name: "DaemonCommandError",
      });
      for (const internal of [
        "retire",
        "stop",
        "load",
        "start",
        "peerRequest",
      ]) {
        await expect(wire.request(internal, {})).rejects.toMatchObject({
          code: "unknown_command",
          name: "DaemonCommandError",
        });
      }
      expect((await client.workspaces())[0]).toMatchObject({
        id: summary.id,
        pid: summary.pid,
        state: "ready",
      });

      await expect(
        wire.request("runs.dispatchWorkflow", {
          extra: true,
          name: "greet",
          workspace: summary.id,
        })
      ).rejects.toMatchObject({
        code: "invalid_argument",
        name: "DaemonCommandError",
      });
      await expect(
        wire.request("tasks.create", {
          extra: true,
          tasks: [{ title: "bad" }],
          workspace: summary.id,
        })
      ).rejects.toMatchObject({
        code: "invalid_argument",
        name: "DaemonCommandError",
      });
      await expect(
        wire.request("runs.launch", {
          name: 42,
          workspace: "ghost",
        })
      ).rejects.toMatchObject({
        code: "invalid_argument",
        name: "DaemonCommandError",
      });

      const createdFirst = await client.command("tasks.create", {
        tasks: [{ title: "First task" }],
        workspace: summary.id,
      });
      expect(createdFirst.tasks).toHaveLength(1);
      const [firstTask] = createdFirst.tasks;
      expect(firstTask).toBeDefined();
      if (firstTask === undefined) {
        throw new Error("expected created first task");
      }

      expect(await waitForFile(observerLog)).toBe("tasks.changed");

      const createdSecond = await client.command("tasks.create", {
        tasks: [{ dependsOn: [firstTask.id], title: "Second task" }],
        workspace: summary.id,
      });
      expect(createdSecond.tasks).toHaveLength(1);
      const [secondTask] = createdSecond.tasks;
      expect(secondTask).toBeDefined();
      if (secondTask === undefined) {
        throw new Error("expected created second task");
      }

      const updated = await client.command("tasks.update", {
        updates: [{ id: firstTask.id, status: "active" }],
        workspace: summary.id,
      });
      expect(updated.tasks[0]?.status).toBe("active");

      const rolled = await client.command("runs.roll", {
        input: { name: "Marbles" },
        name: "greet",
        workspace: summary.id,
      });
      expect(rolled.value).toEqual({ greeting: "Hello Marbles" });

      const listedRunsHosted = await client.command("runs.list", {
        workspace: summary.id,
      });
      expect(listedRunsHosted.items.length).toBeGreaterThanOrEqual(1);
      const runId = listedRunsHosted.items[0]?.id;
      expect(runId).toBeDefined();
      if (runId === undefined) {
        throw new Error("expected a recorded run");
      }

      const now = Date.now();
      const sessionId = "sess-durable-1";
      const sandboxId = "sbx-durable-1";
      let artifactId = "";
      await writeAsHost(home.layout.state, async (database) => {
        const sessions = new DatabaseSessionStore({
          database,
          scope: summary.id,
        });
        await sessions.commit({
          putMessages: [
            {
              createdAt: now,
              id: "msg-1",
              parts: [
                {
                  output: { ok: true, value: 42 },
                  toolCallId: "call-1",
                  type: "tool_result",
                },
              ],
              role: "tool",
              sessionId,
              status: "complete",
              updatedAt: now,
            },
          ],
          putSessions: [
            {
              createdAt: now,
              id: sessionId,
              parentMessageId: null,
              parentSessionId: null,
              status: "active",
              title: "Durable Session",
              updatedAt: now,
            },
          ],
        });

        const artifacts = new Artifacts({
          store: new SqliteArtifactStore({ database, scope: summary.id }),
        });
        const createdArtifact = await artifacts.create({
          entries: {
            "README.md": { bytes: "# hello\n", mime: "text/markdown" },
          },
          name: "report",
          type: "text/markdown",
        });
        artifactId = createdArtifact.id;

        const sandboxes = new SqliteContainerStore({
          database,
          scope: summary.id,
        });
        await sandboxes.commit({
          putContainers: [
            {
              createdAt: now,
              id: sandboxId,
              nativeId: undefined,
              spec: "{}",
              status: "stopped",
              updatedAt: now,
            },
          ],
        });
      });

      await client.detach(summary.id);

      await expect(
        client.command("tasks.create", {
          tasks: [{ title: "Should fail" }],
          workspace: summary.id,
        })
      ).rejects.toMatchObject({
        code: "not_hosted",
        hint: `Run \`marbles start\` in ${summary.root}.`,
        name: "DaemonCommandError",
      });
      await expect(
        client.command("tasks.remove", {
          id: firstTask.id,
          workspace: summary.id,
        })
      ).rejects.toMatchObject({
        code: "not_hosted",
        name: "DaemonCommandError",
      });

      const taskById = await client.command("tasks.get", {
        id: secondTask.id,
        relations: true,
      });
      expect(taskById.item.workspaceId).toBe(summary.id);
      expect(taskById.item.task.id).toBe(secondTask.id);
      expect(taskById.item.dependsOn?.map((t) => t.id)).toEqual([firstTask.id]);

      const depsById = await client.command("tasks.dependencies", {
        id: secondTask.id,
      });
      expect(depsById.workspaceId).toBe(summary.id);
      expect(depsById.dependsOn.map((t) => t.id)).toEqual([firstTask.id]);

      const tasksPage = await client.command("tasks.list", {
        query: { limit: 1 },
      });
      expect(tasksPage.items).toHaveLength(1);
      expect(tasksPage.items[0]?.workspaceId).toBe(summary.id);
      expect(tasksPage.nextCursor).toBe(1);
      expect(tasksPage.total).toBe(2);
      expect((await client.command("tasks.ready", {})).total).toBe(0);

      const runById = await client.command("runs.get", { id: runId });
      expect(runById.item.workspaceId).toBe(summary.id);
      expect(runById.item.runId).toBe(runId);
      expect(runById.item.status).toBe("completed");
      expect(runById.record?.id).toBe(runId);

      const runsStopped = await client.command("runs.list", {
        includeTrace: true,
      });
      expect(runsStopped.total).toBeGreaterThanOrEqual(1);
      expect(
        runsStopped.items.some((r) => r.id === runId && r.record?.id === runId)
      ).toBe(true);

      const sessionById = await client.command("sessions.get", {
        id: sessionId,
      });
      expect(sessionById.item.workspaceId).toBe(summary.id);
      expect(sessionById.item.messages).toBe(1);
      const listedSessions = await client.command("sessions.list", {});
      expect(listedSessions.total).toBe(1);
      expect(listedSessions.items.map((s) => s.session.id)).toEqual([
        sessionId,
      ]);
      expect(
        await client.command("sessions.toolOutputs", {
          sessionId,
          toolCallIds: ["call-1"],
          workspace: summary.id,
        })
      ).toEqual({ outputs: { "call-1": { ok: true, value: 42 } } });

      const artifactById = await client.command("artifacts.get", {
        id: artifactId,
      });
      expect(artifactById.item.workspaceId).toBe(summary.id);
      expect(artifactById.files.map((f) => f.path)).toEqual(["README.md"]);
      const listedArtifacts = await client.command("artifacts.list", {});
      expect(listedArtifacts.total).toBe(1);
      expect(listedArtifacts.items.map((a) => a.artifact.id)).toEqual([
        artifactId,
      ]);

      const sandboxById = await client.command("sandboxes.get", {
        id: sandboxId,
      });
      expect(sandboxById.item.workspaceId).toBe(summary.id);
      expect(sandboxById.item.sandbox.status).toBe("stopped");
      const listedSandboxes = await client.command("sandboxes.list", {});
      expect(listedSandboxes.total).toBe(1);
      expect(listedSandboxes.items.map((s) => s.sandbox.id)).toEqual([
        sandboxId,
      ]);
    } finally {
      wire.close();
      client.close();
    }
  }, 60_000);

  it("serves resource and workspace reads with zero attached workspaces and routes canonical commands across retiring generations", async () => {
    const home = testHome({ providers: false });
    const daemon = await startDaemon({ layout: home.layout });
    daemons.push(daemon);
    const client = await connect({ layout: home.layout, start: false });
    try {
      const [
        workspaces,
        hostedWorkspaces,
        tasks,
        runs,
        sessions,
        artifacts,
        sandboxes,
      ] = await Promise.all([
        client.command("workspaces.list", {}),
        client.command("workspaces.list", { hostedOnly: true }),
        client.command("tasks.list", {}),
        client.command("runs.list", {}),
        client.command("sessions.list", {}),
        client.command("artifacts.list", {}),
        client.command("sandboxes.list", {}),
      ]);
      expect(workspaces).toEqual({ items: [], total: 0 });
      expect(hostedWorkspaces).toEqual({ items: [], total: 0 });
      expect(tasks).toEqual({ items: [], total: 0 });
      expect(runs).toEqual({ items: [], total: 0 });
      expect(sessions).toEqual({ items: [], total: 0 });
      expect(artifacts).toEqual({ items: [], total: 0 });
      expect(sandboxes).toEqual({ items: [], total: 0 });

      expect(readProcessGenerations(home.layout.state)).toHaveLength(1);
      await expect(
        client.command("workspaces.get", { id: "missing-workspace" })
      ).rejects.toMatchObject({
        code: "not_found",
        name: "DaemonCommandError",
      });
      await expect(
        client.command("workspaces.resolve", { selector: "missing-workspace" })
      ).rejects.toMatchObject({
        code: "not_found",
        name: "DaemonCommandError",
      });

      const root = join(home.path, "retiring-app");
      mkdirSync(root, { recursive: true });
      const startedFile = join(root, "started.txt");
      const gateFile = join(root, "gate.txt");
      const source = join(root, "marbles.config.ts");
      writeFileSync(
        source,
        [
          'import { existsSync, writeFileSync } from "node:fs";',
          'import { step } from "@foundry.sh/marbles";',
          'export const hold = step("hold").do(async () => {',
          `  writeFileSync(${JSON.stringify(startedFile)}, String(process.pid));`,
          `  while (!existsSync(${JSON.stringify(gateFile)})) {`,
          "    await new Promise((resolve) => setTimeout(resolve, 25));",
          "  }",
          "  return process.pid;",
          "});",
          "",
        ].join("\n")
      );

      const first = await client.attach(source, { root });
      const dispatched = await client.command("runs.dispatchWorkflow", {
        name: "hold",
        workspace: first.id,
      });
      expect(await waitForFile(startedFile)).toBe(String(first.pid));

      const reloaded = await client.reload(first.id);
      expect(reloaded.pid).not.toBe(first.pid);

      const liveByWorkspace = await client.command("runs.get", {
        id: dispatched.runId,
        workspace: first.id,
      });
      expect(liveByWorkspace.item.status).toBe("running");
      const liveByIdOnly = await client.command("runs.get", {
        id: dispatched.runId,
      });
      expect(liveByIdOnly.item.status).toBe("running");
      expect(liveByIdOnly.item.workspaceId).toBe(first.id);

      const snapshot = await client.command("dashboard.snapshot", {
        workspace: first.id,
      });
      expect(
        snapshot.runs.some(
          (run) =>
            typeof run === "object" &&
            run !== null &&
            "id" in run &&
            run.id === dispatched.runId
        )
      ).toBe(true);

      const cancelled = await client.command("runs.cancel", {
        runId: dispatched.runId,
        workspace: first.id,
      });
      expect(cancelled.status).toBe("cancelled");
    } finally {
      client.close();
    }
  }, 90_000);

  it("keeps daemon.ts free of domain resource and execution shim imports", () => {
    const srcRoot = resolvePath(import.meta.dirname, "..", "src");
    const daemonFile = resolvePath(srcRoot, "process", "daemon.ts");
    const forbiddenSpecifiers = new Set([
      "~/process/routes/resources",
      "~/process/routes/execution",
      "~/database/sessions",
      "~/database/tool-outputs",
      "@foundry/tasks/store/sqlite",
    ]);
    const visited = new Set<string>();
    const queue = [daemonFile];
    const violations: string[] = [];

    const resolveLocal = (
      fromFile: string,
      specifier: string
    ): string | null => {
      let base: string;
      if (specifier.startsWith("~/")) {
        base = resolvePath(srcRoot, specifier.slice(2));
      } else if (specifier.startsWith(".")) {
        base = resolvePath(dirname(fromFile), specifier);
      } else {
        return null;
      }
      const direct = statSync(base, { throwIfNoEntry: false });
      if (direct?.isFile()) {
        return base.endsWith(".ts") || base.endsWith(".tsx") ? base : null;
      }
      const candidates = direct?.isDirectory()
        ? [join(base, "index.ts"), join(base, "index.tsx")]
        : [`${base}.ts`, `${base}.tsx`];
      for (const candidate of candidates) {
        if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
          return candidate;
        }
      }
      return null;
    };

    while (queue.length > 0) {
      const file = queue.pop();
      if (file === undefined || visited.has(file)) {
        continue;
      }
      visited.add(file);
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(DAEMON_IMPORT_RE)) {
        const specifier = match[1] ?? match[2];
        if (specifier === undefined) {
          continue;
        }
        if (forbiddenSpecifiers.has(specifier)) {
          violations.push(`${file} -> ${specifier}`);
          continue;
        }
        if (file === daemonFile && specifier === "~/database/resources") {
          violations.push(`${file} -> ${specifier}`);
          continue;
        }
        if (file === daemonFile && specifier === "~/database/open") {
          continue;
        }
        const next = resolveLocal(file, specifier);
        if (next !== null && !visited.has(next)) {
          queue.push(next);
        }
      }
    }

    const daemonSource = readFileSync(daemonFile, "utf8");
    expect(violations).toEqual([]);
    expect(daemonSource).not.toContain("queuedRuns");
    expect(daemonSource).not.toContain("queuedRunsOwnedBy");
  });
});
