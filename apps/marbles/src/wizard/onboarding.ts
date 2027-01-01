import type { WorkspaceConnection } from "~/model/connection";
import { needsAutoSetup } from "~/setup/needs";
import type { StarterKind } from "~/setup/starters";
import type { SetupSnapshot } from "~/setup/types";
import {
  claudeSandboxLoginProposal,
  enableDetected,
  openSetup,
} from "~/wizard/proposals";
import type { WizardFact, WizardProposal, WizardReport } from "~/wizard/report";

function providerReady(setup: SetupSnapshot): boolean {
  return setup.providers.hasActiveProvider || setup.providers.configured;
}

function listOr(values: readonly string[], none: string): string {
  return values.length === 0 ? none : values.join(", ");
}

function hasEnabledClaudeProvider(setup: SetupSnapshot): boolean {
  return [...setup.providers.local, ...setup.providers.global].some(
    (entry) => entry.enabled && entry.plugin === "claude-code"
  );
}

function hasClaudeProvider(setup: SetupSnapshot): boolean {
  return [
    ...setup.providers.local,
    ...setup.providers.global,
    ...setup.providers.detected,
  ].some((entry) => entry.plugin === "claude-code");
}

function observedSetup(setup: SetupSnapshot): readonly WizardFact[] {
  const { mcp, providers, skills, workspace } = setup;
  const enabled = [...providers.local, ...providers.global]
    .filter((entry) => entry.enabled)
    .map((entry) => entry.label);
  return [
    { label: "Workspace", value: workspace.root },
    {
      label: "Source",
      value: workspace.hasSource
        ? `${workspace.configPath} (${String(workspace.files.length)} files)`
        : `none yet at ${workspace.configPath}`,
    },
    { label: "Providers enabled", value: listOr(enabled, "none") },
    ...(hasClaudeProvider(setup)
      ? [
          {
            label: "Claude sandbox auth",
            value: providers.claudeSandboxSignedIn
              ? "signed in"
              : "not signed in",
          },
        ]
      : []),
    {
      label: "Providers found",
      value: listOr(
        providers.detected.map((entry) => entry.label),
        "none"
      ),
    },
    ...providers.unavailable.map((entry) => ({
      label: `${entry.label} unavailable`,
      value: entry.reason,
    })),
    {
      label: "MCP",
      value: mcp.local.installed ? "installed in .mcp.json" : "not installed",
    },
    {
      label: "Marbles skill",
      value: skills.installed ? "installed" : "not installed",
    },
    ...(setup.settingsProblem === undefined
      ? []
      : [{ label: "Settings problem", value: setup.settingsProblem }]),
  ];
}

const STARTERS: Readonly<
  Record<StarterKind, { readonly explanation: string; readonly title: string }>
> = {
  agent: {
    explanation:
      "Writes a `hello` step whose agent reads the README and introduces the repository, plus index.ts and tsconfig.json if they are missing, then runs it once Marbles starts. It uses your enabled provider and spends tokens. Existing files are never overwritten.",
    title: "Create and run the `hello` agent",
  },
  inventory: {
    explanation:
      "Writes an `inventory` step that reads the entries at the workspace root with `readdir` (no shell, so it works on any OS), plus index.ts and tsconfig.json if they are missing, then runs it once Marbles starts. It needs no provider and costs nothing. Existing files are never overwritten.",
    title: "Create and run `inventory` (no provider needed)",
  },
};

function starterProposal(
  setup: SetupSnapshot,
  starter: StarterKind
): WizardProposal {
  return {
    action: {
      configPath: setup.workspace.configPath,
      kind: "create-starter",
      starter,
    },
    ...STARTERS[starter],
    id: `starter:${starter}`,
  };
}

function findings(setup: SetupSnapshot): readonly string[] {
  const ready = providerReady(setup);
  return [
    setup.workspace.hasSource
      ? "This workspace already has Marbles source; no starter is needed."
      : "This workspace has no Marbles source yet, so a starter step is the fastest way to a first run.",
    ready
      ? "An agent provider is ready, so an agent starter can run."
      : "No agent provider is ready, so the first step should not need one.",
    ...(setup.providers.detected.length > 0 && !ready
      ? [
          "Providers were found on this machine but are not enabled; enabling one lets agents run.",
        ]
      : []),
  ];
}

function firstUnsignedClaudeProviderId(
  setup: SetupSnapshot
): string | undefined {
  const candidates = [
    ...setup.providers.local,
    ...setup.providers.global,
  ].filter((entry) => entry.enabled && entry.plugin === "claude-code");
  const unsigned = candidates.find((entry) => entry.sandboxSignedIn !== true);
  if (unsigned === undefined) {
    return undefined;
  }
  return unsigned.id === "claude-code" ? undefined : unsigned.id;
}

function proposals(setup: SetupSnapshot): readonly WizardProposal[] {
  const starters: readonly StarterKind[] = setup.workspace.hasSource
    ? []
    : ["inventory", ...(providerReady(setup) ? (["agent"] as const) : [])];
  const needsClaudeSandboxAuth =
    hasEnabledClaudeProvider(setup) && !setup.providers.claudeSandboxSignedIn;
  const unsignedClaudeId = needsClaudeSandboxAuth
    ? firstUnsignedClaudeProviderId(setup)
    : undefined;
  return [
    ...starters.map((starter) => starterProposal(setup, starter)),
    ...(providerReady(setup) ? [] : enableDetected("providers:enable", setup)),
    ...(needsClaudeSandboxAuth
      ? [claudeSandboxLoginProposal("claude:sandbox-login", unsignedClaudeId)]
      : []),
    ...(setup.skills.installed
      ? []
      : [
          {
            action: { kind: "install-skill", scope: "local" },
            explanation:
              "Copies the Marbles skill bundled with this package into `.agents/skills/marbles` and `.claude/skills/marbles` in the workspace so coding agents learn this exact version's API. Works offline.",
            id: "skill:install",
            title: "Install the Marbles skill for coding agents",
          } satisfies WizardProposal,
        ]),
    openSetup("setup:manual", "providers", "Open manual setup instead"),
  ];
}

export function onboardingReport(setup: SetupSnapshot): WizardReport {
  const observed = observedSetup(setup);
  if (!needsAutoSetup(setup)) {
    return {
      context: "onboarding",
      guide: [],
      inferred: ["Marbles is already set up here; nothing needs to change."],
      observed,
      proposals: [],
      title: "Marbles is ready",
    };
  }
  return {
    context: "onboarding",
    guide: [],
    inferred: findings(setup),
    observed,
    proposals: proposals(setup),
    title: "Welcome to Marbles",
  };
}

export interface WizardHandoff {
  readonly error?: string;
  readonly name: string;
  readonly runId?: string;
}

export async function startFirstRun(
  connection: Pick<WorkspaceConnection, "dispatchWorkflow">,
  name: string
): Promise<WizardHandoff> {
  try {
    const { runId } = await connection.dispatchWorkflow(name, {});
    return { name, runId };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
      name,
    };
  }
}
