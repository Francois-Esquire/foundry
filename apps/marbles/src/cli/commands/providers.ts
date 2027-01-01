import { createInterface } from "node:readline/promises";
import { defineCommand } from "~/cli/command";
import type { CliContext } from "~/cli/context";
import { UsageError } from "~/cli/errors";
import {
  discoverProviderSetup,
  inspectProviders,
  type ProvidersReport,
  setProviderEnabled,
} from "~/workspace/provider-setup";

type ProvidersArgs =
  | { readonly action: "list" }
  | { readonly action: "setup"; readonly yes: boolean }
  | { readonly action: "enable" | "disable"; readonly id: string };

interface SetupOutput {
  readonly configured: boolean;
  readonly conflict: boolean;
  readonly message: string;
  readonly offered: readonly {
    readonly id: string;
    readonly label: string | undefined;
  }[];
  readonly reserved: readonly {
    readonly id: string;
    readonly taken: string | undefined;
  }[];
  readonly saved: readonly string[];
}

export async function askYes(question: string): Promise<boolean> {
  const prompt = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const answer = (await prompt.question(question)).trim().toLowerCase();
    return answer === "" || answer === "y" || answer === "yes";
  } finally {
    prompt.close();
  }
}

function splitProvidersFlags(positionals: readonly string[]): {
  readonly words: readonly string[];
  readonly yes: boolean;
} {
  let yes = false;
  const words: string[] = [];
  for (const word of positionals) {
    if (word === "--yes" || word === "-y") {
      yes = true;
    } else if (word.startsWith("-")) {
      throw new UsageError(`providers: unknown option ${word}`);
    } else {
      words.push(word);
    }
  }
  return { words, yes };
}

function parseProvidersArgs(positionals: readonly string[]): ProvidersArgs {
  const { words, yes } = splitProvidersFlags(positionals);
  const [action, ...rest] = words;
  if (action === undefined || action === "list") {
    if (yes) {
      throw new UsageError("providers: --yes is only valid with setup");
    }
    if (rest.length > 0) {
      throw new UsageError("providers list takes no arguments");
    }
    return { action: "list" };
  }
  if (action === "setup") {
    if (rest.length > 0) {
      throw new UsageError("providers setup takes no positional arguments");
    }
    return { action: "setup", yes };
  }
  if (action === "enable" || action === "disable") {
    if (yes) {
      throw new UsageError("providers: --yes is only valid with setup");
    }
    const [id, ...extra] = rest;
    if (id === undefined || extra.length > 0) {
      throw new UsageError(`providers ${action} takes one provider id`);
    }
    return { action, id };
  }
  throw new UsageError(
    "providers takes list, setup [--yes], enable <id>, or disable <id>"
  );
}

function formatConfiguredEntry(
  entry: ProvidersReport["configured"][number]
): string {
  const scope =
    entry.scope === "workspace" && entry.workspace !== undefined
      ? `workspace (${entry.workspace})`
      : entry.scope;
  const status = entry.enabled ? "enabled" : "disabled";
  const label = entry.label ? ` (${entry.label})` : "";
  return `  ${entry.id}${label}  plugin=${entry.plugin}  scope=${scope}  ${status}`;
}

function formatDetectedEntry(
  entry: ProvidersReport["detected"][number]
): string {
  const taken =
    entry.taken === undefined ? "" : `  (reserved by workspace ${entry.taken})`;
  return `  ${entry.id} (${entry.label})  scope=${entry.scope}${taken}`;
}

function formatProvidersReport(report: ProvidersReport): string {
  const lines: string[] = [
    "Configured:",
    ...(report.configured.length === 0
      ? ["  (none)"]
      : report.configured.map(formatConfiguredEntry)),
  ];
  if (report.detected.length > 0) {
    lines.push(
      "",
      "Detected (not configured):",
      ...report.detected.map(formatDetectedEntry)
    );
  }
  if (report.unavailable.length > 0) {
    lines.push(
      "",
      "Unavailable:",
      ...report.unavailable.map(
        (entry) => `  ${entry.id} (${entry.label})  ${entry.reason}`
      )
    );
  }
  if (report.detected.some((entry) => entry.taken === undefined)) {
    lines.push(
      "",
      "Run marbles providers setup --yes to configure detected providers."
    );
  }
  return lines.join("\n");
}

function formatSetupOutput(result: SetupOutput): string {
  const lines: string[] = [];
  for (const entry of result.reserved) {
    if (entry.taken !== undefined) {
      lines.push(
        `${entry.id} is configured for workspace ${entry.taken}, so it is not offered for the whole machine.`
      );
    }
  }
  if (result.offered.length > 0) {
    lines.push("Model providers found on this machine, in preference order:");
    for (const [index, { id, label }] of result.offered.entries()) {
      lines.push(`  ${index + 1}. ${id}${label ? ` (${label})` : ""}`);
    }
  }
  lines.push(result.message);
  return lines.join("\n");
}

function emptySetupMessage(configured: boolean, reservedCount: number): string {
  if (configured) {
    return "All detected machine providers are already configured.";
  }
  if (reservedCount > 0) {
    return "Nothing else to offer for the whole machine.";
  }
  return "No model providers were found on this machine. Install a provider adapter alongside Marbles and its CLI, then run marbles providers setup again.";
}

async function runSetup(ctx: CliContext, yes: boolean): Promise<void> {
  if (!yes && (!ctx.interactive || ctx.flags.json)) {
    throw new UsageError(
      "providers setup requires --yes (or -y) when non-interactive or using --json"
    );
  }
  const setup = await discoverProviderSetup({
    marblesDir: ctx.flags.marblesDir,
    recheck: true,
  });
  const reserved = setup.reserved.map((entry) => ({
    id: entry.id,
    taken: entry.taken,
  }));
  if (setup.offered.length === 0) {
    ctx.output<SetupOutput>(
      {
        configured: setup.configured,
        conflict: false,
        message: emptySetupMessage(setup.configured, reserved.length),
        offered: [],
        reserved,
        saved: [],
      },
      formatSetupOutput
    );
    return;
  }
  if (yes) {
    const saved = await setup.save();
    ctx.output<SetupOutput>(
      {
        configured: saved.configured,
        conflict: saved.conflict,
        message: saved.message,
        offered: setup.offered,
        reserved,
        saved: saved.saved,
      },
      formatSetupOutput
    );
    if (saved.conflict) {
      process.exitCode = 1;
    }
    return;
  }
  for (const entry of reserved) {
    if (entry.taken !== undefined) {
      ctx.io.print(
        `${entry.id} is configured for workspace ${entry.taken}, so it is not offered for the whole machine.`
      );
    }
  }
  ctx.io.print("Model providers found on this machine, in preference order:");
  for (const [index, { id, label }] of setup.offered.entries()) {
    ctx.io.print(`  ${index + 1}. ${id}${label ? ` (${label})` : ""}`);
  }
  if (await askYes("Use these for every workspace? [Y/n] ")) {
    const saved = await setup.save();
    ctx.io.print(saved.message);
    if (saved.conflict) {
      process.exitCode = 1;
    }
    return;
  }
  ctx.io.print(
    "Nothing saved. Agents need providers; run marbles providers setup again to set them up."
  );
}

export const providersCommand = defineCommand({
  flags: { switches: new Set(["--yes", "-y"]) },
  group: "system",
  name: "providers",
  needs: "none",
  parse: parseProvidersArgs,
  async run(ctx, args) {
    if (args.action === "list") {
      const report = await inspectProviders({
        marblesDir: ctx.flags.marblesDir,
      });
      ctx.output(report, formatProvidersReport);
      return;
    }
    if (args.action === "setup") {
      await runSetup(ctx, args.yes);
      return;
    }
    const result = await setProviderEnabled({
      enabled: args.action === "enable",
      id: args.id,
      marblesDir: ctx.flags.marblesDir,
    });
    ctx.output(
      result,
      (entry) =>
        `${entry.enabled ? "enabled" : "disabled"} ${entry.id} (${entry.scope})`
    );
  },
  summary: "inspect, set up, or toggle model providers",
  usage: [
    { command: "providers", summary: "list configured and detected providers" },
    {
      command: "providers setup [--yes]",
      summary: "configure detected machine providers",
    },
    {
      command: "providers enable <id>",
      summary: "enable a configured provider",
    },
    {
      command: "providers disable <id>",
      summary: "disable a configured provider",
    },
  ],
});
