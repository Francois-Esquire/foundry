#!/usr/bin/env bun
import { isAbsolute, resolve } from "node:path";
import { version } from "../../package.json" with { type: "json" };
import type { LensId } from "../web/data/wire-types";
import { LENS_IDS } from "../web/data/wire-types";
import { openBrowser } from "./browser";
import { savedDataset } from "./dataset-files";
import { exportViewer } from "./export";
import {
  formatLensOutput,
  formatPackageReport,
  formatRulesCheck,
  formatWorkspaceSummary,
  type OutputFormat,
} from "./render";
import { type ScanProgressEvent, scan } from "./scan";
import { checkPort, DEFAULT_PORT, serve, viewerRoot } from "./serve";

const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_BAD_ARGUMENTS = 2;
const EXIT_VIOLATIONS = 3;

export const HELP = `Usage:
  spyglass [path]                      Scan and open the local viewer
  spyglass scan [path]                 Analyze workspace and save dataset
  spyglass serve [path]                Serve the saved dataset in the viewer
  spyglass export <dir> [path]         Write a static viewer bundle to <dir>
  spyglass report [package] [path]     Print workspace or package summary
  spyglass lens <id> [path]            Print a lens from the saved dataset
  spyglass check [path]                Check architecture rules against saved dataset

Options:
  --state <dir>                        Override the dataset state directory
  --port <number>                      Port for serve/open (default: ${DEFAULT_PORT})
  --no-open                            Do not open the browser automatically
  --json                               Emit JSON output
  --format <text|markdown|json>        Output format
  --quiet                              Suppress progress output
  -h, --help                           Show this help
  -v, --version                        Show version
`;

export class UsageError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "UsageError";
  }
}

export type ParsedArgs =
  | { command: "help" }
  | { command: "version" }
  | {
      command: "open";
      noOpen: boolean;
      path: string;
      port?: number;
      quiet: boolean;
      state?: string;
    }
  | {
      command: "scan";
      json: boolean;
      path: string;
      quiet: boolean;
      state?: string;
    }
  | {
      command: "serve";
      noOpen: boolean;
      path: string;
      port?: number;
      state?: string;
    }
  | {
      command: "export";
      directory: string;
      path: string;
      state?: string;
    }
  | {
      command: "report";
      format: OutputFormat;
      path: string;
      state?: string;
      target?: string;
    }
  | {
      command: "lens";
      format: OutputFormat;
      lens: LensId;
      path: string;
      state?: string;
    }
  | {
      command: "check";
      format: OutputFormat;
      path: string;
      state?: string;
    };

interface RawFlags {
  format?: OutputFormat;
  help: boolean;
  json: boolean;
  noOpen: boolean;
  port?: number;
  positionals: string[];
  quiet: boolean;
  state?: string;
  version: boolean;
}

function nextValue(
  argv: readonly string[],
  index: number,
  flag: string
): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("-")) {
    throw new UsageError(`${flag} requires a value.`);
  }
  return value;
}

function parseFormat(raw: string): OutputFormat {
  if (raw === "text" || raw === "markdown" || raw === "json") {
    return raw;
  }
  throw new UsageError(
    `Unknown format ${JSON.stringify(raw)}. Expected text, markdown, or json.`
  );
}

function scanFlags(argv: readonly string[]): RawFlags {
  const flags: RawFlags = {
    help: false,
    json: false,
    noOpen: false,
    positionals: [],
    quiet: false,
    version: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === "-h" || arg === "--help") {
      flags.help = true;
      return flags;
    }
    if (arg === "-v" || arg === "--version") {
      flags.version = true;
      return flags;
    }
    i = applyFlag(arg, argv, i, flags);
  }
  return flags;
}

function applyFlag(
  arg: string,
  argv: readonly string[],
  index: number,
  flags: RawFlags
): number {
  switch (arg) {
    case "--state":
      flags.state = nextValue(argv, index, "--state");
      return index + 1;
    case "--port": {
      const port = Number(nextValue(argv, index, "--port"));
      try {
        checkPort(port);
      } catch (error) {
        throw new UsageError(
          error instanceof Error ? error.message : String(error),
          { cause: error }
        );
      }
      flags.port = port;
      return index + 1;
    }
    case "--no-open":
      flags.noOpen = true;
      return index;
    case "--quiet":
      flags.quiet = true;
      return index;
    case "--json":
      flags.json = true;
      return index;
    case "--format":
      flags.format = parseFormat(nextValue(argv, index, "--format"));
      return index + 1;
    default:
      if (arg.startsWith("-")) {
        throw new UsageError(`Unknown option ${arg}.`);
      }
      flags.positionals.push(arg);
      return index;
  }
}

function assertMaxPositionals(
  rest: readonly string[],
  max: number,
  message: string
): void {
  if (rest.length > max) {
    throw new UsageError(message);
  }
}

function buildLensCommand(
  rest: readonly string[],
  format: OutputFormat,
  cwd: string,
  stateOpt: { state?: string }
): ParsedArgs {
  const [lens, workspace] = rest;
  if (lens === undefined) {
    throw new UsageError(
      `spyglass lens requires a lens id (${LENS_IDS.join(", ")}).`
    );
  }
  if (!LENS_IDS.includes(lens as LensId)) {
    throw new UsageError(
      `Unknown lens ${JSON.stringify(lens)}. Expected one of: ${LENS_IDS.join(", ")}.`
    );
  }
  assertMaxPositionals(
    rest,
    2,
    "spyglass lens accepts <id> and an optional workspace path."
  );
  return {
    command: "lens",
    format,
    lens: lens as LensId,
    path: resolve(cwd, workspace ?? "."),
    ...stateOpt,
  };
}

function buildExportCommand(
  rest: readonly string[],
  cwd: string,
  stateOpt: { state?: string }
): ParsedArgs {
  const [directory, workspace] = rest;
  if (directory === undefined) {
    throw new UsageError("spyglass export requires an output directory.");
  }
  assertMaxPositionals(
    rest,
    2,
    "spyglass export accepts <dir> and an optional workspace path."
  );
  return {
    command: "export",
    directory: resolve(cwd, directory),
    path: resolve(cwd, workspace ?? "."),
    ...stateOpt,
  };
}

function isWorkspacePathArg(value: string): boolean {
  return (
    value === "." ||
    value === ".." ||
    value.startsWith("./") ||
    value.startsWith("../") ||
    isAbsolute(value)
  );
}

function resolveOutputFormat(flags: RawFlags): OutputFormat {
  if (flags.json && flags.format !== undefined && flags.format !== "json") {
    throw new UsageError(
      `Cannot combine --json with --format ${flags.format}.`
    );
  }
  if (flags.json) {
    return "json";
  }
  return flags.format ?? "text";
}

type CommandFlag = "--format" | "--json" | "--no-open" | "--port" | "--quiet";

const ALLOWED_FLAGS: Record<string, ReadonlySet<CommandFlag>> = {
  check: new Set<CommandFlag>(["--format", "--json"]),
  export: new Set<CommandFlag>(),
  lens: new Set<CommandFlag>(["--format", "--json"]),
  open: new Set<CommandFlag>(["--no-open", "--port", "--quiet"]),
  report: new Set<CommandFlag>(["--format", "--json"]),
  scan: new Set<CommandFlag>(["--format", "--json", "--quiet"]),
  serve: new Set<CommandFlag>(["--no-open", "--port"]),
};

function assertAllowedFlags(command: string, flags: RawFlags): void {
  const allowed = ALLOWED_FLAGS[command] ?? new Set<CommandFlag>();
  const used: [CommandFlag, boolean][] = [
    ["--port", flags.port !== undefined],
    ["--no-open", flags.noOpen],
    ["--quiet", flags.quiet],
    ["--json", flags.json],
    ["--format", flags.format !== undefined],
  ];
  const label = command === "open" ? "spyglass" : `spyglass ${command}`;
  for (const [flag, present] of used) {
    if (present && !allowed.has(flag)) {
      throw new UsageError(`${label} does not take ${flag}.`);
    }
  }
}

function buildCommand(
  command: string,
  rest: readonly string[],
  flags: RawFlags,
  cwd: string
): ParsedArgs {
  assertAllowedFlags(command, flags);
  const stateOpt = flags.state === undefined ? {} : { state: flags.state };
  const portOpt = flags.port === undefined ? {} : { port: flags.port };
  const format = resolveOutputFormat(flags);

  switch (command) {
    case "scan":
      assertMaxPositionals(
        rest,
        1,
        "spyglass scan accepts at most one workspace path."
      );
      if (format === "markdown") {
        throw new UsageError(
          "spyglass scan supports --format text or --format json."
        );
      }
      return {
        command: "scan",
        json: format === "json",
        path: resolve(cwd, rest[0] ?? "."),
        quiet: flags.quiet,
        ...stateOpt,
      };
    case "serve":
      assertMaxPositionals(
        rest,
        1,
        "spyglass serve accepts at most one workspace path."
      );
      return {
        command: "serve",
        noOpen: flags.noOpen,
        path: resolve(cwd, rest[0] ?? "."),
        ...portOpt,
        ...stateOpt,
      };
    case "export":
      return buildExportCommand(rest, cwd, stateOpt);
    case "report": {
      assertMaxPositionals(
        rest,
        2,
        "spyglass report accepts an optional target and workspace path."
      );
      const [first, second] = rest;
      if (
        second === undefined &&
        first !== undefined &&
        isWorkspacePathArg(first)
      ) {
        return {
          command: "report",
          format,
          path: resolve(cwd, first),
          ...stateOpt,
        };
      }
      return {
        command: "report",
        format,
        path: resolve(cwd, second ?? "."),
        ...stateOpt,
        ...(first !== undefined && { target: first }),
      };
    }
    case "lens":
      return buildLensCommand(rest, format, cwd, stateOpt);
    case "check":
      assertMaxPositionals(
        rest,
        1,
        "spyglass check accepts at most one workspace path."
      );
      return {
        command: "check",
        format,
        path: resolve(cwd, rest[0] ?? "."),
        ...stateOpt,
      };
    default:
      throw new UsageError(`Unknown command ${JSON.stringify(command)}.`);
  }
}

const COMMANDS = new Set([
  "scan",
  "serve",
  "export",
  "report",
  "lens",
  "check",
]);

export function parseArguments(
  argv: readonly string[],
  cwd = process.cwd()
): ParsedArgs {
  const flags = scanFlags(argv);
  if (flags.help) {
    return { command: "help" };
  }
  if (flags.version) {
    return { command: "version" };
  }
  const [first, ...rest] = flags.positionals;
  if (first === undefined || !COMMANDS.has(first)) {
    assertAllowedFlags("open", flags);
    if (flags.positionals.length > 1) {
      throw new UsageError("Expected at most one workspace path.");
    }
    return {
      command: "open",
      noOpen: flags.noOpen,
      path: resolve(cwd, first ?? "."),
      ...(flags.port !== undefined && { port: flags.port }),
      quiet: flags.quiet,
      ...(flags.state !== undefined && { state: flags.state }),
    };
  }
  return buildCommand(first, rest, flags, cwd);
}

function progressWriter(quiet: boolean) {
  if (quiet) {
    return;
  }
  return (event: ScanProgressEvent) => {
    process.stderr.write(
      `${event.phase}${event.detail ? `: ${event.detail}` : ""}\n`
    );
  };
}

async function runServe(
  path: string,
  options: { noOpen: boolean; port?: number; state?: string }
): Promise<number> {
  const server = await serve(path, {
    ...(options.port !== undefined && { port: options.port }),
    ...(options.state !== undefined && { state: options.state }),
  });
  process.stdout.write(`Spyglass: ${server.url.href}\n`);
  if (!options.noOpen) {
    openBrowser(server.url.href);
  }
  await new Promise<void>((resolveStop) => {
    const shutdown = () => {
      server
        .stop()
        .catch(() => undefined)
        .finally(resolveStop);
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
  return EXIT_OK;
}

export async function main(
  argv: readonly string[] = process.argv.slice(2)
): Promise<number> {
  try {
    const args = parseArguments(argv);
    switch (args.command) {
      case "help":
        process.stdout.write(HELP);
        return EXIT_OK;
      case "version":
        process.stdout.write(`${version}\n`);
        return EXIT_OK;
      case "open": {
        await viewerRoot();
        const result = await scan(args.path, {
          onProgress: progressWriter(args.quiet),
          ...(args.state !== undefined && { state: args.state }),
        });
        if (!args.quiet) {
          process.stderr.write(`Dataset saved to ${result.output}\n`);
        }
        return await runServe(args.path, args);
      }
      case "scan": {
        const result = await scan(args.path, {
          onProgress: progressWriter(args.quiet || args.json),
          ...(args.state !== undefined && { state: args.state }),
        });
        if (args.json) {
          process.stdout.write(
            `${JSON.stringify({ manifest: result.manifest, output: result.output }, null, 2)}\n`
          );
        } else {
          process.stdout.write(`Dataset saved to ${result.output}\n`);
        }
        return EXIT_OK;
      }
      case "serve":
        return await runServe(args.path, args);
      case "export": {
        const exported = await exportViewer(args.path, args.directory, {
          ...(args.state !== undefined && { state: args.state }),
        });
        process.stdout.write(`Static viewer saved to ${exported.directory}\n`);
        return EXIT_OK;
      }
      case "report": {
        const saved = await savedDataset(args.path, args.state);
        if (args.target === undefined) {
          process.stdout.write(
            formatWorkspaceSummary(saved.manifest, args.format)
          );
        } else {
          const pkg = await saved.reader.packageReport(args.target);
          const moduleCount =
            saved.manifest.packages.find((entry) => entry.id === args.target)
              ?.modules.count ?? 0;
          process.stdout.write(
            formatPackageReport(pkg, args.format, moduleCount)
          );
        }
        return EXIT_OK;
      }
      case "lens": {
        const saved = await savedDataset(args.path, args.state);
        const data = await saved.reader.lens(args.lens);
        process.stdout.write(formatLensOutput(args.lens, data, args.format));
        return EXIT_OK;
      }
      case "check": {
        const saved = await savedDataset(args.path, args.state);
        const rules = await saved.reader.lens("rules");
        process.stdout.write(formatRulesCheck(rules, args.format));
        if (rules.violations.length > 0) {
          return EXIT_VIOLATIONS;
        }
        if (rules.missing.length > 0) {
          return EXIT_FAILED;
        }
        return EXIT_OK;
      }
      default:
        return EXIT_BAD_ARGUMENTS;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Spyglass: ${message}\n`);
    return error instanceof UsageError ? EXIT_BAD_ARGUMENTS : EXIT_FAILED;
  }
}

if (import.meta.main) {
  const code = await main();
  if (code !== EXIT_OK) {
    process.exit(code);
  }
}
