import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { claudeCode } from "@foundry.sh/marbles/providers/claude-code";
import { afterEach, expect, test, vi } from "vitest";
import type { Thread } from "../src/model/thread";

let cleanup: (() => Promise<void>) | undefined;

afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.restoreAllMocks();
  vi.resetModules();
});

test("planner and worker resolve through ProviderConfiguration onto the Claude Code local driver with effort, skills, and backlog MCP", async () => {
  const binDir = mkdtempSync(join(tmpdir(), "foundry-harness-cli-"));
  const fakeClaude = join(binDir, "claude");
  writeFileSync(fakeClaude, "#!/bin/sh\nexit 0\n", "utf8");
  chmodSync(fakeClaude, 0o755);

  const previousPath = process.env.PATH;
  process.env.PATH = previousPath
    ? `${binDir}${delimiter}${previousPath}`
    : binDir;

  const createdSettings: unknown[] = [];
  const driverInputs: {
    readonly agentId: string;
    readonly instructions: string;
    readonly modelId: string;
  }[] = [];
  const runSummary: {
    readonly agentId: string;
    readonly hasJsonSchema: boolean;
    readonly toolNames: readonly string[];
  }[] = [];
  let skillBody = "";
  let addedFollowUp = false;

  const realCreate = claudeCode.create;
  vi.spyOn(claudeCode, "create").mockImplementation((setup) => {
    createdSettings.push(setup.settings);
    const instance = realCreate(setup);
    expect(
      instance.provider.languageModel,
      "claudeCodeProvider exposes no legacy languageModel"
    ).toBeUndefined();
    const realLocalDriver = instance.execution?.localDriver;
    expect(
      typeof realLocalDriver,
      "claudeCode plugin supplies a localDriver"
    ).toBe("function");
    return {
      ...instance,
      execution: instance.execution
        ? {
            ...instance.execution,
            localDriver: async (input) => {
              driverInputs.push({
                agentId: input.agentId,
                instructions: input.instructions,
                modelId: input.modelId,
              });
              const realDriver = await realLocalDriver?.(input);
              expect(realDriver?.id, "real local driver is claude-code").toBe(
                "claude-code"
              );
              await realDriver?.close?.();
              return {
                capabilities: realDriver?.capabilities ?? {
                  deferredApprovals: true,
                  interruption: true,
                  nativeAutoReview: true,
                  nativeCodingTools: true,
                  nativeQuestions: true,
                  resume: true,
                  steering: true,
                  structuredOutput: true,
                  supportedRuntimeModes: [
                    "approval-required",
                    "auto-accept-edits",
                    "auto",
                    "full-access",
                  ],
                },
                id: "claude-code",
                async run(turn) {
                  const toolNames = Object.keys(turn.tools ?? {}).sort();
                  runSummary.push({
                    agentId: input.agentId,
                    hasJsonSchema: turn.responseFormat?.type === "json",
                    toolNames,
                  });
                  let replyText = JSON.stringify({ tasks: ["Check wiring"] });
                  if (input.agentId === "harness-worker") {
                    expect(
                      {
                        runtimeMode: turn.profile.runtimeMode,
                        unresolved: turn.profile.unresolved,
                      },
                      "worker uses approval-required fail-closed profile"
                    ).toEqual({
                      runtimeMode: "approval-required",
                      unresolved: "deny",
                    });
                    if (!addedFollowUp) {
                      addedFollowUp = true;
                      const skillPermission = await turn.permission({
                        input: { name: "task-notes" },
                        sessionId: turn.sessionId,
                        signal: turn.signal,
                        toolCallId: "tc-skill-perm",
                        toolName: "load_skill",
                      });
                      expect(
                        skillPermission.behavior,
                        "worker allows skill tool"
                      ).toBe("allow");
                      const bashPermission = await turn.permission({
                        input: { command: "rm -rf /tmp/x" },
                        sessionId: turn.sessionId,
                        signal: turn.signal,
                        toolCallId: "tc-bash",
                        toolName: "Bash",
                      });
                      expect(
                        bashPermission.behavior,
                        "worker denies unlisted shell tool"
                      ).toBe("deny");
                      const writePermission = await turn.permission({
                        input: { content: "x", file_path: "README.md" },
                        sessionId: turn.sessionId,
                        signal: turn.signal,
                        toolCallId: "tc-write",
                        toolName: "Write",
                      });
                      expect(
                        writePermission.behavior,
                        "worker denies unlisted write tool"
                      ).toBe("deny");
                      const addPermission = await turn.permission({
                        capability: {
                          kind: "mcp.tool",
                          serverId: "backlog",
                          tool: "add_todo",
                        },
                        input: { title: "Verify follow-up" },
                        sessionId: turn.sessionId,
                        signal: turn.signal,
                        toolCallId: "tc-add",
                        toolName: "backlog__add_todo",
                      });
                      expect(
                        addPermission.behavior,
                        "worker permission hook allows backlog MCP tool"
                      ).toBe("allow");
                      const addTool = turn.tools?.backlog__add_todo;
                      if (
                        addTool &&
                        typeof addTool.execute === "function" &&
                        addPermission.behavior === "allow"
                      ) {
                        const added = await addTool.execute(
                          { title: "Verify follow-up" },
                          {
                            abortSignal: turn.signal,
                            context: undefined,
                            messages: [],
                            toolCallId: "tc-add",
                          }
                        );
                        expect(JSON.stringify(added)).toContain(
                          "Verify follow-up"
                        );
                      }
                    }
                    const loadSkillTool = turn.tools?.load_skill;
                    if (
                      loadSkillTool &&
                      typeof loadSkillTool.execute === "function"
                    ) {
                      const loaded = await loadSkillTool.execute(
                        { name: "task-notes" },
                        {
                          abortSignal: turn.signal,
                          context: undefined,
                          messages: [],
                          toolCallId: "tc-skill",
                        }
                      );
                      skillBody =
                        typeof loaded === "string"
                          ? loaded
                          : JSON.stringify(loaded);
                    }
                    replyText = "Worked on task";
                  }
                  const finishUsage = {
                    inputTokenDetails: {
                      cacheReadTokens: undefined,
                      cacheWriteTokens: undefined,
                      noCacheTokens: undefined,
                    },
                    inputTokens: 12,
                    outputTokenDetails: {
                      reasoningTokens: undefined,
                      textTokens: undefined,
                    },
                    outputTokens: 6,
                    totalTokens: 18,
                  };
                  return {
                    async *[Symbol.asyncIterator]() {
                      yield { id: "t1", type: "text-start" as const };
                      yield {
                        id: "t1",
                        text: replyText,
                        type: "text-delta" as const,
                      };
                      yield { id: "t1", type: "text-end" as const };
                      yield {
                        finishReason: "stop" as const,
                        rawFinishReason: "stop",
                        totalUsage: finishUsage,
                        type: "finish" as const,
                      };
                    },
                  };
                },
              };
            },
          }
        : undefined,
    };
  });

  const { close, equip } = await import("../src/harness");
  cleanup = async () => {
    await close();
    if (previousPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = previousPath;
    }
    rmSync(binDir, { force: true, recursive: true });
  };

  const run = equip({ effort: "high", model: "sonnet" });
  const snapshots: Thread[] = [];
  await run("Ship cleanup", (next) => snapshots.push(next));

  expect(
    snapshots.at(-1)?.encounters[0]?.error,
    "encounter completed without error"
  ).toBeUndefined();
  expect(createdSettings, "effort forwarded to claudeCode plugin").toEqual([
    { effort: "high" },
  ]);
  expect(
    driverInputs.map(({ agentId, modelId }) => ({ agentId, modelId })),
    "both planner and worker opened through localDriver"
  ).toEqual([
    { agentId: "harness-planner", modelId: "sonnet" },
    { agentId: "harness-worker", modelId: "sonnet" },
  ]);
  expect(
    driverInputs[1]?.instructions,
    "worker instructions include loaded task-notes skill"
  ).toContain("task-notes");
  expect(
    runSummary,
    "planner structured output and worker MCP + skills"
  ).toEqual([
    {
      agentId: "harness-planner",
      hasJsonSchema: true,
      toolNames: [],
    },
    {
      agentId: "harness-worker",
      hasJsonSchema: false,
      toolNames: ["backlog__add_todo", "list_skills", "load_skill"],
    },
    {
      agentId: "harness-worker",
      hasJsonSchema: false,
      toolNames: ["backlog__add_todo", "list_skills", "load_skill"],
    },
  ]);
  expect(skillBody, "loaded task-notes skill body").toContain("task-notes");

  const finalThread = snapshots.at(-1);
  expect(finalThread?.encounters[0]?.outcome).toBe("finished");
  expect(
    finalThread?.encounters[0]?.todos.map((todo) => ({
      added: todo.added,
      status: todo.status,
      title: todo.title,
    }))
  ).toEqual([
    { added: false, status: "success", title: "Check wiring" },
    { added: true, status: "success", title: "Verify follow-up" },
  ]);
});
