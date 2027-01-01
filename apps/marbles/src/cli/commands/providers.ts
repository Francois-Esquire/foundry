import { createInterface } from "node:readline/promises";
import { defineCommand, isFlag } from "~/cli/command";
import type { CliContext } from "~/cli/context";
import { UsageError } from "~/cli/errors";
import {
  type ClaudeSandboxLoginMode,
  clearClaudeSandboxLogin,
  foundryRootFrom,
  startClaudeSandboxLogin,
} from "~/host/claude-sandbox-auth";
import {
  discoverProviderSetup,
  inspectProviders,
  type ProvidersReport,
  setProviderEnabled,
} from "~/workspace/provider-setup";

type ProvidersArgs =
  | { readonly action: "list" }
  | { readonly action: "setup"; readonly yes: boolean }
  | { readonly action: "enable" | "disable"; readonly id: string }
  | {
      readonly action: "login";
      readonly email?: string;
      readonly id?: string;
      readonly loginMode?: ClaudeSandboxLoginMode;
      readonly noBrowser: boolean;
      readonly provider: "claude-code";
    }
  | {
      readonly action: "logout";
      readonly id?: string;
      readonly provider: "claude-code";
    };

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

interface SplitProvidersFlags {
  readonly consoleFlag: boolean;
  readonly email?: string;
  readonly id?: string;
  readonly noBrowser: boolean;
  readonly sso: boolean;
  readonly words: readonly string[];
  readonly yes: boolean;
}

function requireFlagValue(flag: string, value: string | undefined): string {
  if (value === undefined || isFlag(value)) {
    throw new UsageError(`providers: ${flag} takes a value`);
  }
  return value;
}

const PROVIDER_SWITCH_FLAGS = new Set([
  "--yes",
  "-y",
  "--no-browser",
  "--sso",
  "--console",
]);

function splitProvidersFlags(
  positionals: readonly string[]
): SplitProvidersFlags {
  const switches = new Set<string>();
  const values = new Map<string, string>();
  const words: string[] = [];
  for (let index = 0; index < positionals.length; index += 1) {
    const word = positionals[index] ?? "";
    if (PROVIDER_SWITCH_FLAGS.has(word)) {
      switches.add(word);
    } else if (word === "--id" || word === "--email") {
      values.set(word, requireFlagValue(word, positionals[index + 1]));
      index += 1;
    } else if (word.startsWith("-")) {
      throw new UsageError(`providers: unknown option ${word}`);
    } else {
      words.push(word);
    }
  }
  const email = values.get("--email");
  const id = values.get("--id");
  return {
    consoleFlag: switches.has("--console"),
    ...(email === undefined ? {} : { email }),
    ...(id === undefined ? {} : { id }),
    noBrowser: switches.has("--no-browser"),
    sso: switches.has("--sso"),
    words,
    yes: switches.has("--yes") || switches.has("-y"),
  };
}

function loginModeFromFlags(
  flags: SplitProvidersFlags
): ClaudeSandboxLoginMode | undefined {
  if (flags.sso && flags.consoleFlag) {
    throw new UsageError("providers login: choose either --sso or --console");
  }
  if (flags.consoleFlag) {
    return "console";
  }
  return flags.sso ? "sso" : undefined;
}

function parseAuthAction(
  action: "login" | "logout",
  rest: readonly string[],
  flags: SplitProvidersFlags
): ProvidersArgs {
  if (flags.yes) {
    throw new UsageError("providers: --yes is only valid with setup");
  }
  const hasLoginOnlyFlags =
    flags.noBrowser ||
    flags.sso ||
    flags.consoleFlag ||
    flags.email !== undefined;
  if (action === "logout" && hasLoginOnlyFlags) {
    throw new UsageError(
      "providers: --no-browser, --sso, --console, and --email are only valid with login"
    );
  }
  const [provider, ...extra] = rest;
  if (extra.length > 0) {
    throw new UsageError(
      `providers ${action} takes one provider name (claude-code)`
    );
  }
  const target = provider ?? "claude-code";
  if (target !== "claude-code") {
    throw new UsageError(
      `providers ${action} currently supports claude-code (got "${target}")`
    );
  }
  if (action === "logout") {
    return {
      action: "logout",
      ...(flags.id === undefined ? {} : { id: flags.id }),
      provider: "claude-code",
    };
  }
  const loginMode = loginModeFromFlags(flags);
  return {
    action: "login",
    ...(flags.email === undefined ? {} : { email: flags.email }),
    ...(flags.id === undefined ? {} : { id: flags.id }),
    ...(loginMode === undefined ? {} : { loginMode }),
    noBrowser: flags.noBrowser,
    provider: "claude-code",
  };
}

function parseToggleAction(
  action: "enable" | "disable",
  rest: readonly string[],
  hasFlags: boolean
): ProvidersArgs {
  if (hasFlags) {
    throw new UsageError(`providers ${action} takes no options`);
  }
  const [id, ...extra] = rest;
  if (id === undefined || extra.length > 0) {
    throw new UsageError(`providers ${action} takes one provider id`);
  }
  return { action, id };
}

function parseProvidersArgs(positionals: readonly string[]): ProvidersArgs {
  const flags = splitProvidersFlags(positionals);
  const [action, ...rest] = flags.words;
  const hasAuthFlags =
    flags.noBrowser ||
    flags.sso ||
    flags.consoleFlag ||
    flags.id !== undefined ||
    flags.email !== undefined;
  if (flags.yes && action !== "setup") {
    throw new UsageError("--yes is only valid with setup");
  }
  if (action === undefined || action === "list") {
    if (hasAuthFlags || rest.length > 0) {
      throw new UsageError("providers list takes no arguments or options");
    }
    return { action: "list" };
  }
  if (action === "setup") {
    if (rest.length > 0) {
      throw new UsageError("providers setup takes no positional arguments");
    }
    if (hasAuthFlags) {
      throw new UsageError("providers setup only accepts --yes (or -y)");
    }
    return { action: "setup", yes: flags.yes };
  }
  if (action === "enable" || action === "disable") {
    return parseToggleAction(action, rest, flags.yes || hasAuthFlags);
  }
  if (action === "login" || action === "logout") {
    return parseAuthAction(action, rest, flags);
  }
  throw new UsageError(
    "providers takes list, setup [--yes], enable <id>, disable <id>, login [claude-code], or logout [claude-code]"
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
  const sandbox =
    entry.sandboxSignedIn === undefined
      ? ""
      : `  sandbox=${entry.sandboxSignedIn ? "signed-in" : "not-signed-in"}`;
  return `  ${entry.id}${label}  plugin=${entry.plugin}  scope=${scope}  ${status}${sandbox}`;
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

async function askLine(
  question: string,
  signal?: AbortSignal
): Promise<string> {
  const prompt = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const answer =
      signal === undefined
        ? await prompt.question(question)
        : await prompt.question(question, { signal });
    return answer.trim();
  } catch (error) {
    if (signal?.aborted) {
      return "";
    }
    if ((error as NodeJS.ErrnoException)?.code === "ERR_USE_AFTER_CLOSE") {
      return "";
    }
    throw error;
  } finally {
    prompt.close();
  }
}

async function runClaudeLogin(
  ctx: CliContext,
  options: {
    readonly email?: string;
    readonly id?: string;
    readonly loginMode?: ClaudeSandboxLoginMode;
    readonly noBrowser: boolean;
  }
): Promise<void> {
  if (!ctx.interactive || ctx.flags.json) {
    throw new UsageError(
      "providers login claude-code requires an interactive terminal"
    );
  }
  const foundryRoot = foundryRootFrom({ marblesDir: ctx.flags.marblesDir });
  const session = startClaudeSandboxLogin({
    ...(options.email === undefined ? {} : { email: options.email }),
    foundryRoot,
    ...(options.loginMode === undefined
      ? {}
      : { loginMode: options.loginMode }),
    onState(state) {
      if (state.phase === "preparing" || state.phase === "verifying") {
        ctx.io.print(state.message);
      }
    },
    openBrowser: !options.noBrowser,
    ...(options.id === undefined ? {} : { providerInstanceId: options.id }),
  });
  const promptAbort = new AbortController();
  session.done
    .finally(() => {
      promptAbort.abort();
    })
    .catch(() => undefined);
  const onSignal = () => {
    promptAbort.abort();
    session.cancel().catch(() => undefined);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    const first = await Promise.race([
      session.url.then((info) => ({ info, kind: "url" as const })),
      session.done.then((loginResult) => ({
        kind: "done" as const,
        result: loginResult,
      })),
    ]);
    let completed = first.kind === "done" ? first.result : undefined;
    if (first.kind === "url") {
      ctx.io.print(
        first.info.browserOpened
          ? "Opened Claude sign-in in your browser. If it did not open, visit:"
          : "Open this link in your browser to sign in:"
      );
      ctx.io.print(`  ${first.info.url}`);
      const next = await Promise.race([
        askLine("Paste authentication code: ", promptAbort.signal).then(
          (code) => ({
            code,
            kind: "code" as const,
          })
        ),
        session.done.then((loginResult) => ({
          kind: "done" as const,
          result: loginResult,
        })),
      ]);
      promptAbort.abort();
      if (next.kind === "done") {
        completed = next.result;
      } else {
        if (!next.code) {
          await session.cancel();
          throw new Error("No authentication code entered.");
        }
        session.submitCode(next.code);
        completed = await session.done;
      }
    }
    if (completed) {
      const details = [completed.email, completed.subscriptionType].filter(
        (part): part is string => Boolean(part)
      );
      ctx.io.print(
        details.length > 0
          ? `Signed in Claude Code for sandboxes (${details.join(" · ")}).`
          : "Signed in Claude Code for sandboxes."
      );
      ctx.io.print(`Saved under ${completed.dir}`);
    }
  } catch (error) {
    promptAbort.abort();
    await session.cancel();
    throw error;
  } finally {
    promptAbort.abort();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

export const providersCommand = defineCommand({
  flags: {
    options: new Set(["--id", "--email"]),
    switches: new Set(["--yes", "-y", "--no-browser", "--sso", "--console"]),
  },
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
    if (args.action === "login") {
      await runClaudeLogin(ctx, {
        ...(args.email === undefined ? {} : { email: args.email }),
        ...(args.id === undefined ? {} : { id: args.id }),
        ...(args.loginMode === undefined ? {} : { loginMode: args.loginMode }),
        noBrowser: args.noBrowser,
      });
      return;
    }
    if (args.action === "logout") {
      const foundryRoot = foundryRootFrom({ marblesDir: ctx.flags.marblesDir });
      const cleared = await clearClaudeSandboxLogin(foundryRoot, args.id);
      ctx.output(
        {
          cleared,
          ...(args.id === undefined ? {} : { id: args.id }),
          provider: args.provider,
        },
        (logoutResult) =>
          logoutResult.cleared
            ? "Cleared Claude Code sandbox sign-in."
            : "Claude Code was not signed in for sandboxes."
      );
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
  summary: "inspect, set up, sign in, or toggle model providers",
  usage: [
    { command: "providers", summary: "list configured and detected providers" },
    {
      command: "providers setup [--yes]",
      summary: "configure detected machine providers",
    },
    {
      command:
        "providers login [claude-code] [--id <id>] [--sso|--console] [--email <email>] [--no-browser]",
      summary: "sign in Claude Code once for persistent sandbox sessions",
    },
    {
      command: "providers logout [claude-code] [--id <id>]",
      summary: "clear saved Claude Code sandbox sign-in",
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
