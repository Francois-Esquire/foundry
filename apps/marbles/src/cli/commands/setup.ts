import { defineCommand, isFlag } from "~/cli/command";
import { askYes } from "~/cli/commands/providers";
import type { CliContext } from "~/cli/context";
import { UsageError } from "~/cli/errors";
import { defaultWorkspacesDir } from "~/paths";
import { inspectSetup, runNonInteractiveSetup } from "~/setup/index";
import { installMcpTarget, removeMcpTarget } from "~/setup/mcp";
import { needsAutoSetup } from "~/setup/needs";
import { applyDetectedProviders } from "~/setup/providers";
import { installMarblesSkill } from "~/setup/skills";
import type { StarterKind } from "~/setup/starters";
import type { McpTargetState, SetupScope, SetupSnapshot } from "~/setup/types";
import { scaffoldWorkspace } from "~/setup/workspace";
import { workspaceAt } from "~/storage/workspace";
import { DEFAULT_DRAFT } from "~/workspace/templates";

type SetupAction = "hub" | "providers" | "workspace" | "mcp" | "skills";

interface SetupArgs {
  readonly action: SetupAction;
  readonly instructions?: string;
  readonly name?: string;
  readonly noTui: boolean;
  readonly remove: boolean;
  readonly scope?: SetupScope;
  readonly starter?: StarterKind;
  readonly status: boolean;
  readonly target?: string;
  readonly yes: boolean;
}

interface ParsedTokens {
  action: SetupAction;
  actionSet: boolean;
  globalFlag: boolean;
  instructions?: string;
  localFlag: boolean;
  name?: string;
  noTui: boolean;
  remove: boolean;
  starter?: StarterKind;
  status: boolean;
  target?: string;
  yes: boolean;
}

const VALID_ACTIONS = new Set<SetupAction>([
  "providers",
  "workspace",
  "mcp",
  "skills",
]);

function optionValue(flag: string, value: string | undefined): string {
  if (value === undefined) {
    throw new UsageError(`setup: ${flag} takes a value`);
  }
  if (isFlag(value)) {
    throw new UsageError(`setup: ${flag} takes a value, not the flag ${value}`);
  }
  return value;
}

function starterKind(value: string): StarterKind {
  if (value !== "agent" && value !== "inventory") {
    throw new UsageError(
      `setup: --starter takes agent or inventory, not "${value}"`
    );
  }
  return value;
}

function consumeSetupToken(
  word: string,
  words: ArrayIterator<string>,
  state: ParsedTokens
): void {
  switch (word) {
    case "--global":
      state.globalFlag = true;
      return;
    case "--local":
      state.localFlag = true;
      return;
    case "--status":
      state.status = true;
      return;
    case "--yes":
    case "-y":
      state.yes = true;
      return;
    case "--no-tui":
      state.noTui = true;
      return;
    case "--remove":
      state.remove = true;
      return;
    case "--name":
      state.name = optionValue("--name", words.next().value);
      return;
    case "--instructions":
      state.instructions = optionValue("--instructions", words.next().value);
      return;
    case "--starter":
      state.starter = starterKind(optionValue("--starter", words.next().value));
      return;
    case "--target":
      state.target = optionValue("--target", words.next().value);
      return;
    default:
      break;
  }
  if (word.startsWith("-")) {
    throw new UsageError(`setup: unknown option ${word}`);
  }
  if (!state.actionSet && VALID_ACTIONS.has(word as SetupAction)) {
    state.action = word as SetupAction;
    state.actionSet = true;
    return;
  }
  throw new UsageError(
    `setup: unknown argument "${word}"; expected providers, workspace, mcp, or skills`
  );
}

function validateSetupTokens(state: ParsedTokens): SetupScope | undefined {
  if (state.globalFlag && state.localFlag) {
    throw new UsageError("setup: choose either --global or --local, not both");
  }
  if (state.remove && state.action !== "mcp") {
    throw new UsageError("setup: --remove is only valid with setup mcp");
  }
  if (state.target !== undefined && state.action !== "mcp") {
    throw new UsageError("setup: --target is only valid with setup mcp");
  }
  if (
    (state.name !== undefined ||
      state.instructions !== undefined ||
      state.starter !== undefined) &&
    state.action !== "workspace"
  ) {
    throw new UsageError(
      "setup: --name, --instructions, and --starter are only valid with setup workspace"
    );
  }
  if (
    state.starter === "inventory" &&
    (state.name !== undefined || state.instructions !== undefined)
  ) {
    throw new UsageError(
      "setup: --starter inventory has a fixed name and takes no --name or --instructions"
    );
  }
  if (state.status) {
    if (state.action !== "hub") {
      throw new UsageError(
        "setup: --status cannot be combined with a sub-action"
      );
    }
    if (
      state.yes ||
      state.remove ||
      state.name !== undefined ||
      state.instructions !== undefined ||
      state.target !== undefined
    ) {
      throw new UsageError(
        "setup: --status is read-only and cannot be combined with --yes, --remove, --name, --instructions, or --target"
      );
    }
  }
  if (state.globalFlag) {
    return "global";
  }
  if (state.localFlag) {
    return "local";
  }
  return undefined;
}

function parseSetupArgs(positionals: readonly string[]): SetupArgs {
  const state: ParsedTokens = {
    action: "hub",
    actionSet: false,
    globalFlag: false,
    localFlag: false,
    noTui: false,
    remove: false,
    status: false,
    yes: false,
  };
  const words = positionals.values();
  for (const word of words) {
    consumeSetupToken(word, words, state);
  }
  const scope = validateSetupTokens(state);
  return {
    action: state.action,
    ...(state.instructions === undefined
      ? {}
      : { instructions: state.instructions }),
    ...(state.name === undefined ? {} : { name: state.name }),
    noTui: state.noTui,
    remove: state.remove,
    ...(scope === undefined ? {} : { scope }),
    ...(state.starter === undefined ? {} : { starter: state.starter }),
    status: state.status,
    ...(state.target === undefined ? {} : { target: state.target }),
    yes: state.yes,
  };
}

function formatProviderLines(snapshot: SetupSnapshot): string[] {
  const { providers } = snapshot;
  const lines: string[] = ["1. Providers:"];
  if (providers.global.length === 0) {
    lines.push("  Global: (none)");
  } else {
    for (const entry of providers.global) {
      const stateLabel = entry.enabled ? "enabled" : "disabled";
      lines.push(`  Global: ${entry.id} (${entry.label}) [${stateLabel}]`);
    }
  }
  if (providers.local.length === 0) {
    lines.push("  Local:  (none; inherits global)");
  } else {
    for (const entry of providers.local) {
      const stateLabel = entry.enabled ? "enabled" : "disabled";
      lines.push(`  Local:  ${entry.id} (${entry.label}) [${stateLabel}]`);
    }
  }
  if (providers.detected.length > 0) {
    const names = providers.detected
      .map((entry) =>
        entry.taken === undefined
          ? `${entry.id} (${entry.label})`
          : `${entry.id} (reserved by ${entry.taken})`
      )
      .join(", ");
    lines.push(`  Detected (not configured): ${names}`);
  }
  lines.push(
    `  Active: ${providers.hasActiveProvider ? `ready (${providers.activeScope})` : "none"}`
  );
  return lines;
}

function describeMcpTarget(target: McpTargetState): string {
  if (target.installed) {
    return "configured";
  }
  if (target.detected) {
    return "detected, not configured";
  }
  return "not detected";
}

function formatMcpLines(snapshot: SetupSnapshot): string[] {
  const { mcp } = snapshot;
  const localError = mcp.local.error ? ` — ${mcp.local.error}` : "";
  const lines: string[] = [
    "3. MCP Server:",
    `  Local:  ${mcp.local.installed ? "configured" : "not configured"} (${mcp.local.path})${localError}`,
  ];
  for (const target of mcp.global) {
    const targetError = target.error ? ` — ${target.error}` : "";
    lines.push(
      `  Global: ${target.label} [${target.id}] — ${describeMcpTarget(target)} (${target.path})${targetError}`
    );
  }
  return lines;
}

function formatSetupStatus(snapshot: SetupSnapshot): string {
  const { skills, workspace } = snapshot;
  const workspaceSource = workspace.hasSource
    ? `${workspace.configPath} (${String(workspace.files.length)} file${workspace.files.length === 1 ? "" : "s"})`
    : `not configured (${workspace.configPath})`;

  const lines: string[] = [
    "Marbles Setup Status",
    `Workspace: ${workspace.root}`,
    `Marbles directory: ${snapshot.marblesDir}`,
    "",
    ...formatProviderLines(snapshot),
    "",
    "2. Workspace:",
    `  Source: ${workspaceSource}`,
    `  Recorded: ${workspace.recorded ? "yes" : "no"}`,
    "",
    ...formatMcpLines(snapshot),
    "",
    "4. Skills:",
    `  Local:  ${skills.local.installed ? `installed (${skills.local.paths.join(", ")})` : "not installed"}`,
    `  Global: ${skills.global.installed ? `installed (${skills.global.paths.join(", ")})` : "not installed"}`,
  ];

  if (snapshot.settingsProblem !== undefined) {
    lines.push("", `Settings warning: ${snapshot.settingsProblem}`);
  }

  if (needsAutoSetup(snapshot)) {
    lines.push(
      "",
      'Next: run "marbles setup" in a terminal or "marbles setup --yes" to apply defaults.'
    );
  }

  return lines.join("\n");
}

async function runSetupProviders(
  ctx: CliContext,
  args: SetupArgs
): Promise<void> {
  const scope: SetupScope = args.scope ?? "global";
  const workspacesDir =
    ctx.flags.workspacesDir ?? defaultWorkspacesDir(ctx.flags.marblesDir);
  const snapshot = await inspectSetup({
    config: ctx.flags.config,
    directory: ctx.flags.directory,
    marblesDir: ctx.flags.marblesDir,
    workspacesDir,
  });
  const providerWorkspace = workspaceAt(
    workspacesDir,
    snapshot.workspace.workspaceId,
    snapshot.workspace.root
  );

  if (args.yes) {
    const result = await applyDetectedProviders({
      marblesDir: ctx.flags.marblesDir,
      scope,
      workspace: providerWorkspace,
    });
    ctx.output(result, (value) => value.message);
    if (result.conflict) {
      process.exitCode = 1;
    }
    return;
  }

  if (!ctx.interactive || ctx.flags.json) {
    ctx.output(
      {
        providers: snapshot.providers,
        scope,
      },
      ({ providers }) => {
        const lines: string[] = [
          `Global providers: ${providers.global.length > 0 ? providers.global.map((p) => `${p.id} (${p.enabled ? "enabled" : "disabled"})`).join(", ") : "(none)"}`,
          `Local providers: ${providers.local.length > 0 ? providers.local.map((p) => `${p.id} (${p.enabled ? "enabled" : "disabled"})`).join(", ") : "(none)"}`,
        ];
        if (providers.detected.length > 0) {
          lines.push(
            `Detected: ${providers.detected.map((p) => `${p.id} (${p.label})`).join(", ")}`,
            `Run "marbles setup providers --${scope} --yes" to configure detected providers.`
          );
        }
        return lines.join("\n");
      }
    );
    return;
  }

  const available = snapshot.providers.detected.filter(
    (entry) => entry.taken === undefined
  );
  if (available.length === 0) {
    ctx.io.print("No new detected providers to configure.");
    return;
  }
  ctx.io.print(`Detected providers (${scope} scope):`);
  for (const [index, entry] of available.entries()) {
    ctx.io.print(`  ${String(index + 1)}. ${entry.id} (${entry.label})`);
  }
  if (
    await askYes(
      scope === "global"
        ? "Configure these globally for every workspace? [Y/n] "
        : "Configure these for this workspace? [Y/n] "
    )
  ) {
    const result = await applyDetectedProviders({
      marblesDir: ctx.flags.marblesDir,
      scope,
      workspace: providerWorkspace,
    });
    ctx.io.print(result.message);
    if (result.conflict) {
      process.exitCode = 1;
    }
    return;
  }
  ctx.io.print("Nothing saved.");
}

async function runSetupWorkspace(
  ctx: CliContext,
  args: SetupArgs
): Promise<void> {
  const snapshot = await inspectSetup({
    config: ctx.flags.config,
    directory: ctx.flags.directory,
    marblesDir: ctx.flags.marblesDir,
    ...(ctx.flags.workspacesDir === undefined
      ? {}
      : { workspacesDir: ctx.flags.workspacesDir }),
  });
  const draft = {
    instructions: args.instructions ?? DEFAULT_DRAFT.instructions,
    name: args.name ?? DEFAULT_DRAFT.name,
  };
  const result = await scaffoldWorkspace({
    configPath: snapshot.workspace.configPath,
    draft,
    skipIfExists:
      args.name === undefined &&
      args.instructions === undefined &&
      args.starter === undefined,
    ...(args.starter === undefined ? {} : { starter: args.starter }),
  });
  ctx.output(result, (value) => value.message);
}

async function runSetupMcp(ctx: CliContext, args: SetupArgs): Promise<void> {
  const snapshot = await inspectSetup({
    config: ctx.flags.config,
    directory: ctx.flags.directory,
    marblesDir: ctx.flags.marblesDir,
    ...(ctx.flags.workspacesDir === undefined
      ? {}
      : { workspacesDir: ctx.flags.workspacesDir }),
  });
  const { root } = snapshot.workspace;

  if (args.target !== undefined) {
    const result = args.remove
      ? removeMcpTarget({ root, targetId: args.target })
      : installMcpTarget({ root, targetId: args.target });
    ctx.output(result, (value) => value.message);
    return;
  }

  if (args.scope === "global") {
    const targets = snapshot.mcp.global.filter(
      (target) => target.detected || (args.remove && target.installed)
    );
    if (targets.length === 0) {
      const availableIds = snapshot.mcp.global.map((t) => t.id).join(", ");
      const empty = {
        message: `No global harness configs detected. Pass --target <id> (${availableIds}) to target one explicitly.`,
        results: [] as const,
      };
      ctx.output(empty, (value) => value.message);
      return;
    }
    const results = targets.map((target) =>
      args.remove
        ? removeMcpTarget({ root, targetId: target.id })
        : installMcpTarget({ root, targetId: target.id })
    );
    ctx.output({ results }, ({ results: items }) =>
      items.map((item) => item.message).join("\n")
    );
    return;
  }

  const result = args.remove
    ? removeMcpTarget({ root, targetId: "local" })
    : installMcpTarget({ root, targetId: "local" });
  ctx.output(result, (value) => value.message);
}

async function runSetupSkills(ctx: CliContext, args: SetupArgs): Promise<void> {
  const scope: SetupScope = args.scope ?? "local";
  const snapshot = await inspectSetup({
    config: ctx.flags.config,
    directory: ctx.flags.directory,
    marblesDir: ctx.flags.marblesDir,
    ...(ctx.flags.workspacesDir === undefined
      ? {}
      : { workspacesDir: ctx.flags.workspacesDir }),
  });
  if (!args.yes && (!ctx.interactive || ctx.flags.json)) {
    throw new UsageError(
      "setup skills requires --yes (or -y) when non-interactive or using --json"
    );
  }
  if (!args.yes) {
    const confirmed = await askYes(
      `Install the marbles skill (${scope})? [Y/n] `
    );
    if (!confirmed) {
      ctx.io.print("Skipped skill installation.");
      return;
    }
  }
  const result = await installMarblesSkill({
    root: snapshot.workspace.root,
    scope,
  });
  ctx.output(result, (value) => value.message);
  if (!result.installed) {
    process.exitCode = 1;
  }
}

export const setupCommand = defineCommand({
  flags: {
    options: new Set(["--name", "--instructions", "--starter", "--target"]),
    switches: new Set([
      "--status",
      "--yes",
      "--global",
      "--local",
      "--no-tui",
      "--remove",
    ]),
  },
  group: "core",
  async interactive(ctx, args) {
    const shouldLaunchHub =
      args.action === "hub" &&
      !args.status &&
      !args.yes &&
      !args.noTui &&
      !ctx.flags.json;
    if (!shouldLaunchHub) {
      await setupCommand.run(ctx, args);
      return;
    }
    if (!("Bun" in globalThis)) {
      const snapshot = await inspectSetup({
        config: ctx.flags.config,
        directory: ctx.flags.directory,
        marblesDir: ctx.flags.marblesDir,
        ...(ctx.flags.workspacesDir === undefined
          ? {}
          : { workspacesDir: ctx.flags.workspacesDir }),
      });
      ctx.io.print(formatSetupStatus(snapshot));
      return;
    }
    const { runSetupHub } = await import("~/tui/interactive");
    await runSetupHub(ctx.flags);
  },
  name: "setup",
  needs: "none",
  parse: parseSetupArgs,
  async run(ctx, args) {
    if (args.action === "providers") {
      await runSetupProviders(ctx, args);
      return;
    }
    if (args.action === "workspace") {
      await runSetupWorkspace(ctx, args);
      return;
    }
    if (args.action === "mcp") {
      await runSetupMcp(ctx, args);
      return;
    }
    if (args.action === "skills") {
      await runSetupSkills(ctx, args);
      return;
    }
    if (args.status) {
      const snapshot = await inspectSetup({
        config: ctx.flags.config,
        directory: ctx.flags.directory,
        marblesDir: ctx.flags.marblesDir,
        ...(ctx.flags.workspacesDir === undefined
          ? {}
          : { workspacesDir: ctx.flags.workspacesDir }),
      });
      ctx.output(
        { ...snapshot, needsAutoSetup: needsAutoSetup(snapshot) },
        () => formatSetupStatus(snapshot)
      );
      return;
    }
    if (args.yes) {
      const result = await runNonInteractiveSetup({
        config: ctx.flags.config,
        directory: ctx.flags.directory,
        marblesDir: ctx.flags.marblesDir,
        ...(args.scope === undefined ? {} : { scope: args.scope }),
        ...(ctx.flags.workspacesDir === undefined
          ? {}
          : { workspacesDir: ctx.flags.workspacesDir }),
      });
      ctx.output(result, (value) => {
        const mcpLines =
          value.mcp === undefined
            ? (value.mcpTargets?.map((entry) => entry.message) ?? [])
            : [value.mcp.message];
        return [
          value.providers.message,
          value.workspace.message,
          ...mcpLines,
        ].join("\n");
      });
      if (result.providers.conflict) {
        process.exitCode = 1;
      }
      return;
    }
    const snapshot = await inspectSetup({
      config: ctx.flags.config,
      directory: ctx.flags.directory,
      marblesDir: ctx.flags.marblesDir,
      ...(ctx.flags.workspacesDir === undefined
        ? {}
        : { workspacesDir: ctx.flags.workspacesDir }),
    });
    ctx.output({ ...snapshot, needsAutoSetup: needsAutoSetup(snapshot) }, () =>
      formatSetupStatus(snapshot)
    );
  },
  summary:
    "configure providers, workspace starter, MCP, and skills (interactive TUI or --status / --yes)",
  usage: [
    {
      command: "setup",
      summary:
        "open the interactive Setup Hub (or print status when non-interactive)",
    },
    {
      command: "setup --status",
      summary: "show current Global & Local setup status",
    },
    {
      command: "setup --yes [--global | --local]",
      summary:
        "apply defaults non-interactively (providers, workspace starter, .mcp.json)",
    },
    {
      command: "setup providers [--global | --local] [--yes]",
      summary: "configure detected providers globally or for this workspace",
    },
    {
      command: "setup workspace [--starter agent|inventory] [--name <step>]",
      summary:
        "scaffold .foundry/marbles/ starter without overwriting files; inventory needs no provider",
    },
    {
      command: "setup mcp [--local | --global] [--target <id>] [--remove]",
      summary: "configure or remove the Marbles MCP server",
    },
    {
      command: "setup skills [--local | --global] [--yes]",
      summary: "install the marbles skill bundled with this version",
    },
  ],
});
