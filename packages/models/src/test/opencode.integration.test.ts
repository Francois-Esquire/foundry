import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamPart } from "@foundry/core/agents";
import { nodeCliSpawn } from "@foundry/models/node";
import {
  buildOpencodeEnvironment,
  createOpencodeDriver,
  opencodeModels,
} from "@foundry/models/providers/opencode";
import { tool } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { collect, runOptions } from "./helpers/fake-app-server";

const OPENCODE_BIN = process.env.OPENCODE_BIN ?? "opencode";
const OPENCODE_AVAILABLE =
  spawnSync(OPENCODE_BIN, ["--version"], { stdio: "ignore" }).status === 0;

describe.skipIf(!OPENCODE_AVAILABLE)("OpenCode live ACP integration", () => {
  it("discovers models, gates native shell & Foundry HTTP MCP tools via session/request_permission, and resumes sessions", async () => {
    const root = await mkdtemp(join(tmpdir(), "foundry-opencode-int-"));
    try {
      const workDir = join(root, "work");
      const dataDir = join(root, "data");
      const configDir = join(root, "config");
      const cacheDir = join(root, "cache");
      const stateDir = join(root, "state");
      await Promise.all([
        mkdir(workDir, { recursive: true }),
        mkdir(dataDir, { recursive: true }),
        mkdir(configDir, { recursive: true }),
        mkdir(cacheDir, { recursive: true }),
        mkdir(stateDir, { recursive: true }),
      ]);

      const env = buildOpencodeEnvironment(process.env, {
        cacheDir,
        configDir,
        dataDir,
        disableProjectConfig: true,
        stateDir,
      });

      const discovered = await opencodeModels({
        binPath: OPENCODE_BIN,
        env,
      });
      expect(discovered.length).toBeGreaterThan(0);

      const modelId =
        discovered.find((m) => m.id === "opencode/big-pickle")?.id ??
        discovered[0]?.id;
      expect(modelId).toBeDefined();

      const driver = createOpencodeDriver({
        agentId: "live-integration-reviewer",
        binPath: OPENCODE_BIN,
        cwd: workDir,
        env,
        modelId,
        spawn: nodeCliSpawn({ baseEnv: env }),
      });

      const permissionRequests: string[] = [];
      let mcpInvocations = 0;
      let nativeSessionId = "";

      try {
        const firstStream = await driver.run(
          runOptions({
            input:
              'Run `echo opencode-live-ok` with your shell tool, then call the MCP tool lookup_ticket with id "T-77", and reply with both results.',
            onSessionId: async (id) => {
              nativeSessionId = id;
            },
            permission: async (request) => {
              permissionRequests.push(request.toolName);
              return { behavior: "allow" };
            },
            profile: {
              allowedTools: [],
              disallowedTools: [],
              maxSteps: 10,
              mode: "attended",
              runtimeMode: "approval-required",
              unresolved: "ask",
            },
            signal: AbortSignal.timeout(60_000),
            tools: {
              lookup_ticket: tool({
                description: "Look up a ticket status by ID",
                execute: async ({ id }: { id: string }) => {
                  mcpInvocations += 1;
                  return { id, status: "verified-77" };
                },
                inputSchema: z.object({ id: z.string() }),
              }),
            },
          })
        );

        const firstParts = (await collect(firstStream)) as StreamPart[];
        const firstText = firstParts
          .filter((p) => p.type === "text-delta")
          .map((p) => p.text)
          .join("");
        const finishPart = firstParts.find((p) => p.type === "finish");

        expect(nativeSessionId.length).toBeGreaterThan(0);
        expect(permissionRequests).toContain("shell");
        expect(permissionRequests).toContain("lookup_ticket");
        expect(mcpInvocations).toBe(1);
        expect(firstText).toContain("opencode-live-ok");
        expect(firstText).toContain("verified-77");
        expect(finishPart).toBeDefined();

        const resumeStream = await driver.run(
          runOptions({
            input:
              "What ticket ID did you just look up in the previous turn? Reply with just the ID.",
            nativeSessionId,
            permission: async () => ({ behavior: "allow" }),
            profile: {
              allowedTools: [],
              disallowedTools: [],
              maxSteps: 5,
              mode: "attended",
              runtimeMode: "auto",
              unresolved: "ask",
            },
            signal: AbortSignal.timeout(45_000),
          })
        );
        const resumeParts = (await collect(resumeStream)) as StreamPart[];
        const resumeText = resumeParts
          .filter((p) => p.type === "text-delta")
          .map((p) => p.text)
          .join("");
        expect(resumeText).toContain("T-77");
      } finally {
        await driver.close?.();
      }
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 120_000);
});
