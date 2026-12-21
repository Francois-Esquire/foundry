import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Provider } from "@foundry/models";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { DispatchOptions, RunInfo } from "~/model/connection";
import type { RunSnapshot } from "~/model/dashboard";
import { inspectSetup, recordProviderSetupDismissed } from "~/setup/index";
import { needsAutoSetup } from "~/setup/needs";
import { applyDetectedProviders } from "~/setup/providers";
import type { StarterKind } from "~/setup/starters";
import { scaffoldWorkspace } from "~/setup/workspace";
import { workspaceAt } from "~/state/workspace";
import { connectionAssistant } from "~/wizard/assistant";
import { bundledKnowledge } from "~/wizard/bundled-knowledge";
import { runContext, type WizardContext } from "~/wizard/context";
import { diagnose } from "~/wizard/diagnose";
import { excerpt } from "~/wizard/knowledge";
import { startFirstRun } from "~/wizard/onboarding";
import {
  ApprovalRequiredError,
  applyProposal,
  approve,
  canApply,
  requiresApproval,
} from "~/wizard/proposals";
import { REDACTED, redact, secretValues } from "~/wizard/redact";
import type { WizardReport } from "~/wizard/report";
import { pluginOf } from "./helpers/plugins";
import { temporaryDirectory } from "./helpers/temporary";

const SOURCE = join(import.meta.dirname, "../src");

const plugin = (id: string, found: boolean) =>
  pluginOf({
    catalog: () => [],
    create: ({ id: name }) => ({
      provider: {
        available: true,
        id: name,
        languageModel: () => ({}) as never,
        models: [],
      } satisfies Provider,
    }),
    detect: () => (found ? {} : null),
    id,
    label: id.toUpperCase(),
    settings: z.object({ apiKey: z.string().optional() }),
  });

function machine(found: boolean) {
  const root = temporaryDirectory("marbles-wizard-");
  const workspace = join(root, "repo");
  const state = join(root, "state");
  const homeDir = join(root, "home");
  const inspect = async () => {
    await mkdir(workspace, { recursive: true });
    return inspectSetup({
      config: "./.foundry/marbles",
      directory: workspace,
      env: { HOME: homeDir, PATH: "/usr/bin:/bin" },
      homeDir,
      plugins: [plugin("claude-code", found), plugin("pi", false)],
      state,
    });
  };
  return { inspect, root, state, workspace };
}

async function loadAndRun(
  root: string,
  config: string,
  launch?: string
): Promise<unknown> {
  const script = join(root, "load.ts");
  const launched =
    launch === undefined
      ? "undefined"
      : `await engine.launch(${JSON.stringify(launch)}, {})`;
  await writeFile(
    script,
    `
import { openWorkspace } from ${JSON.stringify(join(SOURCE, "workspace/open.ts"))};
import { createEngine } from ${JSON.stringify(join(SOURCE, "create.ts"))};
const state = ${JSON.stringify(root)};
const root = ${JSON.stringify(dirname(dirname(config)))};
try {
  const opened = await openWorkspace({ artifacts: state + "/artifacts", config: ${JSON.stringify(config)}, state: state + "/state" }, { cwd: root, print: () => {} });
  const engine = createEngine({ catalog: opened.catalog, root, workspaceId: "ws", print: () => {} });
  try {
    await engine.start();
    const launched = ${launched};
    console.log(JSON.stringify({ value: launched === undefined ? null : await launched.result }));
  } finally { await engine.dispose(); }
} catch (error) {
  console.log(JSON.stringify({ error: String(error) }));
}
`
  );
  return JSON.parse(
    execFileSync("bun", [script], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim()
  );
}

const ids = (report: WizardReport) => report.proposals.map((entry) => entry.id);
const proposal = (report: WizardReport, id: string) => {
  const found = report.proposals.find((entry) => entry.id === id);
  if (found === undefined) {
    throw new Error(`missing proposal ${id}`);
  }
  return found;
};
const fact = (report: WizardReport, label: string) =>
  report.observed.find((entry) => entry.label === label)?.value;

const LOADS_TIMEOUT = 30_000;

describe("the Marbles Wizard", () => {
  it(
    "takes a machine with no provider from nothing to a first run, then leaves it alone",
    async () => {
      const { inspect, root, state, workspace } = machine(false);
      const fresh = await inspect();
      const welcome = diagnose({ kind: "onboarding", setup: fresh });

      expect(welcome.title, "fresh title").toBe("Welcome to Marbles");
      expect(fact(welcome, "Workspace"), "fresh workspace").toBe(
        fresh.workspace.root
      );
      expect(fact(welcome, "Providers enabled"), "fresh providers").toBe(
        "none"
      );
      expect(
        fact(welcome, "PI unavailable"),
        "fresh unavailable"
      ).toBeDefined();
      expect(welcome.inferred.join(" "), "fresh inferred").toContain(
        "No agent provider is ready"
      );
      expect(ids(welcome), "fresh proposals").toEqual([
        "starter:inventory",
        "skill:install",
        "setup:manual",
      ]);

      const starter = proposal(welcome, "starter:inventory");
      const created: StarterKind[] = [];
      const effects = {
        createStarter: async (kind: StarterKind, target: string) => {
          created.push(kind);
          const result = await scaffoldWorkspace({
            configPath: target,
            starter: kind,
          });
          return result.message;
        },
      };
      expect(requiresApproval(starter), "starter is consequential").toBe(true);
      await expect(
        applyProposal(starter, effects),
        "unapproved starter"
      ).rejects.toBeInstanceOf(ApprovalRequiredError);
      await expect(
        applyProposal(
          starter,
          effects,
          approve(proposal(welcome, "skill:install"))
        ),
        "approval for another proposal"
      ).rejects.toBeInstanceOf(ApprovalRequiredError);
      await expect(
        applyProposal(starter, effects, { proposal: starter.id }),
        "forged approval"
      ).rejects.toBeInstanceOf(ApprovalRequiredError);
      expect(created, "nothing created before approval").toEqual([]);

      const message = await applyProposal(starter, effects, approve(starter));
      expect(message, "after approval").toContain(
        'Created starter step "inventory"'
      );
      const configPath = join(workspace, ".foundry/marbles");
      expect(
        await readFile(join(configPath, "inventory.ts"), "utf8"),
        "inventory source"
      ).toContain('readdir(run.cwd ?? ".")');

      const firstRun = (await loadAndRun(root, configPath, "inventory")) as {
        readonly value: readonly string[];
      };
      expect(firstRun.value, "first run lists the root").toContain(".foundry");

      const handoff = await startFirstRun(
        {
          dispatchWorkflow: (name) =>
            Promise.resolve({
              kind: "workflow",
              name,
              runId: "run-1",
              status: "queued",
            }),
        },
        "inventory"
      );
      expect(handoff, "handoff").toEqual({ name: "inventory", runId: "run-1" });
      expect(
        await startFirstRun(
          { dispatchWorkflow: () => Promise.reject(new Error("not ready")) },
          "inventory"
        ),
        "failed handoff"
      ).toEqual({ error: "not ready", name: "inventory" });

      recordProviderSetupDismissed(state, []);
      const settled = await inspect();
      expect(needsAutoSetup(settled), "settled needs setup").toBe(false);
      const ready = diagnose({ kind: "onboarding", setup: settled });
      expect(ready.title, "settled title").toBe("Marbles is ready");
      expect(ready.proposals, "settled proposals").toEqual([]);
    },
    LOADS_TIMEOUT
  );

  it("offers a found provider and an agent starter once one is ready", async () => {
    const { inspect, state } = machine(true);
    const found = await inspect();
    const offered = diagnose({ kind: "onboarding", setup: found });
    expect(ids(offered), "found proposals").toEqual([
      "starter:inventory",
      "providers:enable",
      "skill:install",
      "setup:manual",
    ]);
    expect(proposal(offered, "providers:enable").action, "enable").toEqual({
      kind: "enable-providers",
      providers: ["claude-code"],
      scope: "global",
    });

    await applyDetectedProviders({
      plugins: [plugin("claude-code", true)],
      scope: "global",
      state,
      workspace: workspaceAt(
        state,
        found.workspace.workspaceId,
        found.workspace.root
      ),
    });
    const enabled = await inspect();
    const agentReady = diagnose({ kind: "onboarding", setup: enabled });
    expect(ids(agentReady), "ready proposals").toEqual([
      "starter:inventory",
      "starter:agent",
      "skill:install",
      "setup:manual",
    ]);
    expect(fact(agentReady, "Providers enabled"), "enabled").toBe(
      "CLAUDE-CODE"
    );

    await scaffoldWorkspace({ configPath: enabled.workspace.configPath });
    const configured = await inspect();
    expect(needsAutoSetup(configured), "configured").toBe(false);
    expect(
      diagnose({ kind: "onboarding", setup: configured }).proposals,
      "configured user"
    ).toEqual([]);
  });

  it(
    "diagnoses the errors a broken workspace really raises",
    async () => {
      const { inspect, root, workspace } = machine(false);
      const setup = await inspect();
      const configPath = join(workspace, ".foundry/marbles");
      await mkdir(configPath, { recursive: true });
      const broken = async (files: Record<string, string>) => {
        for (const [file, contents] of Object.entries(files)) {
          await writeFile(join(configPath, file), contents);
        }
        const { error } = (await loadAndRun(root, configPath)) as {
          error: string;
        };
        for (const file of Object.keys(files)) {
          await writeFile(join(configPath, file), "export {};\n");
        }
        return diagnose({
          kind: "config-error",
          message: error,
          setup,
          workspace,
        });
      };

      const pool = await broken({
        "a.ts":
          'import { defineConfig, step } from "@foundry.sh/marbles"; export default defineConfig({ pool: "review" }); export const a = step("a", () => 1);',
      });
      expect(pool.inferred.join(" "), "pool").toContain('pool "review"');
      expect(ids(pool), "pool proposals").toEqual([
        "pool:declare",
        "agent:ask",
      ]);
      expect(requiresApproval(proposal(pool, "pool:declare")), "manual").toBe(
        false
      );
      expect(
        canApply(proposal(pool, "pool:declare"), { openSetup: vi.fn() }),
        "manual is guidance only"
      ).toBe(false);
      expect(fact(pool, "Workspace"), "pool workspace").toBe(workspace);

      const syntax = await broken({ "b.ts": "export const = ;" });
      expect(syntax.inferred, "syntax").toContain(
        "A source file does not parse as TypeScript."
      );
      expect(fact(syntax, "Location"), "syntax location").toContain("b.ts");

      const target = await broken({
        "c.ts":
          'import { schedule, step } from "@foundry.sh/marbles"; const hidden = step("hidden", () => 1); export const nightly = schedule(hidden).every("1h");',
      });
      expect(target.title, "target title").toBe("Why Marbles could not load");
      expect(target.inferred, "target").toEqual([
        'A schedule or monitor launches "hidden", which this workspace does not export.',
      ]);
      expect(ids(target), "target proposals").toEqual([
        "target:export",
        "agent:ask",
      ]);

      const module = await broken({
        "d.ts": 'import "./missing.ts"; export {};',
      });
      expect(module.inferred.join(" "), "module").toContain("./missing.ts");

      const duplicate = await broken({
        "e.ts":
          'import { step } from "@foundry.sh/marbles"; export const e = step("same", () => 1);',
        "f.ts":
          'import { step } from "@foundry.sh/marbles"; export const f = step("same", () => 2);',
      });
      expect(ids(duplicate), "duplicate proposals").toEqual([
        "duplicate:rename",
        "agent:ask",
      ]);

      const settings = diagnose({
        kind: "config-error",
        message: 'Error: Invalid settings for "codex": apiKey: Expected string',
      });
      expect(ids(settings), "settings proposals").toEqual([
        "settings:fix",
        "agent:ask",
      ]);
      const source = diagnose({
        kind: "config-error",
        message:
          "Error: nothing is at /repo/.foundry/marbles; give the directory to register as the workspace's root instead",
      });
      expect(ids(source), "source proposals").toEqual([
        "source:setup",
        "source:flag",
        "agent:ask",
      ]);
      const missingPackage = diagnose({
        kind: "config-error",
        message: "Error: Cannot find package 'left-pad' from '/repo/a.ts'",
      });
      expect(missingPackage.inferred, "missing package").toEqual([
        'The package "left-pad" is not installed where the workspace can find it.',
      ]);

      const unknown = diagnose({
        kind: "config-error",
        message: "Error: the moon is in the wrong phase",
      });
      expect(unknown.inferred, "unknown").toEqual([
        "The Wizard does not recognize this error.",
      ]);
      expect(ids(unknown), "unknown proposals").toEqual([
        "load:check",
        "agent:ask",
      ]);

      const provider = diagnose({
        kind: "config-error",
        message:
          'StarterLoadError: Starter was created but could not load: Error: Provider "codex" is not configured here.',
        setup: await machine(true).inspect(),
      });
      expect(provider.inferred, "provider inferred").toEqual([
        "Marbles created the starter, but it does not load as written.",
        'The workspace asks for provider "codex", which is not enabled or not available on this machine.',
      ]);
      expect(ids(provider), "provider proposals").toEqual([
        "provider:enable",
        "provider:setup",
        "provider:check",
        "agent:ask",
      ]);
    },
    LOADS_TIMEOUT
  );

  it("explains failed and blocked runs from redacted evidence and never reruns on its own", async () => {
    const env = { HOME: "/home/me", OPENAI_API_KEY: "plain-env-secret-value" };
    const secrets = secretValues(env);
    const snapshot: RunSnapshot = {
      definitionId: "deploy",
      elapsed: "3s",
      error: "step failed: token=abcd1234efgh",
      id: "run-0123456789",
      logs: [
        {
          id: "1",
          level: "info",
          message: "starting with plain-env-secret-value",
          timestamp: "t",
        },
        {
          id: "2",
          level: "error",
          message:
            "auth Bearer abcdefghijklmnop failed for https://me:hunter22@example.com",
          timestamp: "t",
        },
        {
          id: "3",
          level: "warn",
          message:
            'Provider "codex" is unavailable. key sk-abcdefghijklmnopqrstuv',
          timestamp: "t",
        },
      ],
      name: "deploy",
      started: "now",
      status: "failed",
      steps: [
        {
          children: [
            {
              children: [],
              error: "ghp_abcdefghijklmnopqrstuvwxyz0123 rejected",
              id: "push",
              name: "push",
              status: "failed",
            },
          ],
          id: "release",
          name: "release",
          status: "failed",
        },
      ],
    };
    const failure = diagnose(runContext(snapshot), { secrets });
    const text = JSON.stringify(failure);
    for (const secret of [
      "plain-env-secret-value",
      "abcd1234efgh",
      "abcdefghijklmnop",
      "hunter22",
      "sk-abcdefghijklmnopqrstuv",
      "ghp_abcdefghijklmnopqrstuvwxyz0123",
    ]) {
      expect(text, `redacts ${secret}`).not.toContain(secret);
    }
    expect(text, "marks redactions").toContain(REDACTED);
    expect(fact(failure, "Failed step"), "deepest failed step").toBe("push");
    expect(fact(failure, "Run"), "run").toBe("deploy · run-0123");
    expect(failure.inferred.join(" "), "provider cause").toContain('"codex"');
    expect(ids(failure), "failure proposals").toEqual([
      "provider:setup",
      "provider:check",
      "run:again",
      "agent:ask",
    ]);

    const rerun = proposal(failure, "run:again");
    const launch = vi.fn(() => Promise.reject(new Error("pool is full")));
    await expect(
      applyProposal(rerun, { launch }),
      "no approval"
    ).rejects.toThrow(ApprovalRequiredError);
    expect(launch, "not launched without approval").not.toHaveBeenCalled();
    await expect(
      applyProposal(rerun, { launch }, approve(rerun)),
      "launch fails"
    ).rejects.toThrow("pool is full");
    expect(launch, "launched once, never retried").toHaveBeenCalledTimes(1);
    await expect(
      applyProposal(rerun, {}, approve(rerun)),
      "no launcher here"
    ).rejects.toThrow("cannot be applied here");

    const cancelled = diagnose(
      runContext({ ...snapshot, status: "cancelled" })
    );
    expect(cancelled.inferred[0], "cancelled").toContain(
      "cancelled, not failed"
    );

    const plain = diagnose(
      runContext({ ...snapshot, error: "boom", logs: [], steps: [] })
    );
    expect(plain.inferred[0], "unrecognized failure").toContain(
      "does not recognize the error"
    );

    const blocked = (patch: Partial<RunSnapshot>) =>
      diagnose(runContext({ ...snapshot, logs: [], steps: [], ...patch }));
    const approval = blocked({ attention: "approval", status: "suspended" });
    expect(approval.context, "blocked kind").toBe("run-blocked");
    expect(approval.inferred[0], "approval").toContain("your approval");
    expect(ids(approval), "approval proposals").toEqual([
      "feed:answer",
      "agent:ask",
    ]);
    expect(
      blocked({ attention: "question", status: "suspended" }).inferred[0],
      "question"
    ).toContain("your answer");
    expect(blocked({ status: "queued" }).inferred[0], "queued").toContain(
      "free place"
    );
    expect(blocked({ status: "paused" }).inferred[0], "paused").toContain(
      "paused"
    );
    expect(blocked({ status: "suspended" }).inferred[0], "suspended").toContain(
      "suspended"
    );
    expect(blocked({ status: "running" }).inferred[0], "running").toContain(
      "nothing is blocking it"
    );
  });

  it("asks an agent only through the connection's dispatch, with redacted context", async () => {
    const root = temporaryDirectory("marbles-wizard-docs-");
    await writeFile(join(root, "package.json"), "{}");
    await mkdir(join(root, "skills/marbles/references"), { recursive: true });
    await writeFile(
      join(root, "skills/marbles/SKILL.md"),
      "# Marbles\n\n## Pools\nDeclare pools in defineConfig.\n\n## Agents\nAgents need providers.\n"
    );
    await writeFile(
      join(root, "skills/marbles/references/api.md"),
      "## Schedules\nschedule(...) runs on a clock.\n"
    );
    await writeFile(join(root, "llms.txt"), "# llms\nMarbles in brief.\n");
    await mkdir(join(root, "dist/chunks"), { recursive: true });
    const knowledge = await bundledKnowledge(join(root, "dist/chunks")).load();
    expect(knowledge.origin, "bundled").toBe("bundled");
    expect(
      knowledge.documents.map((document) => document.path),
      "bundled files"
    ).toEqual([
      join(root, "llms.txt"),
      join(root, "skills/marbles/SKILL.md"),
      join(root, "skills/marbles/references/api.md"),
    ]);
    expect(excerpt(knowledge, "pools")[0], "excerpt").toContain(
      "Declare pools"
    );
    expect(excerpt(knowledge, "!!"), "no words").toEqual([]);

    const bare = temporaryDirectory("marbles-wizard-bare-");
    await writeFile(join(bare, "package.json"), "{}");
    const fallback = await bundledKnowledge(bare).load();
    expect(fallback.origin, "fallback").toBe("fallback");
    expect((await bundledKnowledge("/").load()).origin, "no package").toBe(
      "fallback"
    );

    const help = diagnose({ kind: "help", topic: "pools" }, { knowledge });
    expect(help.guide[0], "help guide").toContain("Declare pools");
    expect(fact(help, "Knowledge"), "help knowledge").toContain("3 files");
    expect(
      diagnose({ kind: "help" }).observed[0]?.value,
      "fallback knowledge"
    ).toContain("not bundled");

    const composed = diagnose(
      {
        goal: "Every morning summarize new issues and ask me to approve",
        kind: "compose",
      },
      { knowledge }
    );
    expect(composed.inferred, "compose hints").toHaveLength(3);
    expect(composed.guide.join(" "), "compose docs").toContain("schedule");
    expect(
      diagnose({ goal: "tidy up", kind: "compose" }).inferred[0],
      "compose default"
    ).toContain("one exported `step`");

    const question = proposal(
      diagnose(
        {
          kind: "config-error",
          message: "Error: SECRET_TOKEN=supersecretvalue broke loading",
        },
        { knowledge }
      ),
      "agent:ask"
    );
    expect(canApply(question, {}), "no agent without a connection").toBe(false);
    expect(requiresApproval(question), "asking spends tokens").toBe(true);

    const dispatched: DispatchOptions[] = [];
    const answered: RunInfo = {
      kind: "agent",
      name: "wizard",
      runId: "a1",
      status: "completed",
      text: "Declare the pool. Also api_key=leakedvalue123",
    };
    const states: RunInfo[] = [
      { kind: "agent", name: "wizard", runId: "a1", status: "running" },
    ];
    const ask = connectionAssistant(
      {
        cancelRun: () => Promise.resolve(answered),
        dispatchAgent: (options) => {
          dispatched.push(options);
          return Promise.resolve({
            kind: "agent",
            name: "wizard",
            runId: "a1",
            status: "queued",
          });
        },
        getRun: () => Promise.resolve(states.shift() ?? answered),
      },
      { knowledge, pollMs: 1, provider: "claude-code" }
    );
    const answer = await applyProposal(
      question,
      { askAgent: ask },
      approve(question)
    );
    expect(answer, "redacted answer").toBe(
      `Declare the pool. Also api_key=${REDACTED}`
    );
    expect(dispatched, "one dispatch").toHaveLength(1);
    expect(dispatched[0]?.prompt, "prompt carries no secret").not.toContain(
      "supersecretvalue"
    );
    expect(dispatched[0]?.prompt, "prompt carries context").toContain(
      "Load error"
    );
    expect(dispatched[0]?.instructions, "told to change nothing").toContain(
      "never edit files"
    );
    expect(dispatched[0]?.readOnly, "dispatched read-only").toBe(true);
    expect(dispatched[0]?.provider, "provider").toBe("claude-code");

    const ending = (run: Partial<RunInfo>) =>
      connectionAssistant(
        {
          cancelRun: () =>
            Promise.resolve({
              kind: "agent",
              name: "wizard",
              runId: "a2",
              status: "cancelled",
            }),
          dispatchAgent: () =>
            Promise.resolve({
              kind: "agent",
              name: "wizard",
              runId: "a2",
              status: "queued",
            }),
          getRun: () =>
            Promise.resolve({
              kind: "agent",
              name: "wizard",
              runId: "a2",
              status: "running",
              ...run,
            } as RunInfo),
        },
        { knowledge, pollMs: 1, timeoutMs: 5 }
      )({ evidence: "Context: help", request: "why?" });
    await expect(
      ending({ error: "token=abcdef123 refused", status: "failed" }),
      "failed agent"
    ).rejects.toThrow(`token=${REDACTED} refused`);
    await expect(
      ending({ status: "awaiting_approval" }),
      "agent wants approval"
    ).rejects.toThrow("only reads");
    await expect(ending({}), "slow agent").rejects.toThrow("in time");
    await expect(
      ending({ output: { ok: true }, status: "completed" }),
      "structured answer"
    ).resolves.toBe('{"ok":true}');
  });

  it("tells a missing CLI from a signed-out provider", async () => {
    const setup = await machine(true).inspect();
    const unavailable = (reason?: string): WizardContext => ({
      kind: "provider-unavailable",
      provider: "Codex",
      setup,
      ...(reason === undefined ? {} : { reason }),
    });
    const missing = diagnose(unavailable("codex CLI not on PATH"));
    expect(missing.inferred, "missing").toEqual([
      "Codex's CLI is not installed or not on PATH.",
    ]);
    expect(ids(missing), "missing proposals").toEqual([
      "providers:enable",
      "providers:setup",
      "provider:fix",
      "agent:ask",
    ]);
    expect(
      diagnose(unavailable("401 Unauthorized")).inferred,
      "signed out"
    ).toEqual(["Codex is installed but not signed in."]);
    expect(diagnose(unavailable()).inferred, "unknown reason").toEqual([
      "Codex cannot be used right now.",
    ]);
    const opened = vi.fn();
    const review = proposal(missing, "providers:setup");
    expect(
      await applyProposal(review, { openSetup: opened }),
      "open setup needs no approval"
    ).toBe("Opened providers setup.");
    expect(opened, "opened providers").toHaveBeenCalledWith("providers");
  });

  it("redacts every credential shape it knows", () => {
    const secrets = secretValues({
      EMPTY: "",
      GITHUB_TOKEN: "short",
      HOME: "/home/me/a-long-path",
      MY_PASSWORD: "correct-horse-battery",
    });
    expect(secrets, "secret env values").toEqual(["correct-horse-battery"]);
    const line = [
      "pw correct-horse-battery",
      "xoxb-123456789012-abcdef",
      "AKIAABCDEFGHIJKLMNOP",
      "AIzaSyA1234567890abcdefghijklmnopqrstuv",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.abcdefghijklmnop",
      "github_pat_ABCDEFGHIJKLMNOPQRSTUVWX",
      '"apiKey": "zzzzzzzz"',
      "Basic dXNlcjpwYXNzd29yZA==",
    ].join(" ");
    const clean = redact(line, secrets);
    for (const leaked of [
      "correct-horse-battery",
      "xoxb-123456789012",
      "AKIAABCDEFGHIJKLMNOP",
      "AIzaSyA1234567890",
      "eyJhbGciOiJIUzI1NiJ9",
      "github_pat_ABCDEFGH",
      "zzzzzzzz",
      "dXNlcjpwYXNzd29yZA",
    ]) {
      expect(clean, `redacts ${leaked}`).not.toContain(leaked);
    }
    expect(redact('unknown pool "review"'), "keeps ordinary text").toBe(
      'unknown pool "review"'
    );
  });
});
