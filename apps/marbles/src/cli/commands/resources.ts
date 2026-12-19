import { defineCommand, isFlag, type UsageEntry } from "~/cli/command";
import { UsageError } from "~/cli/errors";
import type { FormattedResourceKind } from "~/cli/format/resources";
import {
  getResource,
  listResources,
  type ResourceCommandContext,
  readArtifactFile,
} from "~/cli/resource-runner";
import {
  type ArtifactInclude,
  artifactIncludeSchema,
} from "~/process/contract-schemas";

type ResourceCommandName = "artifacts" | "runs" | "sandboxes" | "sessions";

type ResourceAction =
  | {
      readonly action: "list";
      readonly all: boolean;
      readonly workspace?: string;
    }
  | {
      readonly action: "get";
      readonly all: boolean;
      readonly file?: string;
      readonly id: string;
      readonly include?: ArtifactInclude;
      readonly workspace?: string;
    };

const RESOURCE_FLAGS = {
  options: new Set(["--workspace"]),
  switches: new Set(["--all"]),
} as const;

const ARTIFACT_FLAGS = {
  options: new Set(["--file", "--include", "--workspace"]),
  switches: new Set(["--all"]),
} as const;

function flagValue(
  command: ResourceCommandName,
  flag: string,
  value: string | undefined
): string {
  if (value === undefined) {
    throw new UsageError(`${command}: ${flag} takes a value`);
  }
  if (isFlag(value)) {
    throw new UsageError(
      `${command}: ${flag} takes a value, not the flag ${value}`
    );
  }
  return value;
}

function includeValue(value: string): ArtifactInclude {
  const parsed = artifactIncludeSchema.safeParse(value);
  if (!parsed.success) {
    throw new UsageError(
      `artifacts: --include takes ${artifactIncludeSchema.options.join(", ")}, not "${value}"`
    );
  }
  return parsed.data;
}

function extractScopeFlags(
  command: ResourceCommandName,
  positionals: readonly string[]
): {
  readonly all: boolean;
  readonly getOnly: {
    readonly file?: string;
    readonly include?: ArtifactInclude;
  };
  readonly rest: readonly string[];
  readonly workspace?: string;
} {
  let all = false;
  let file: string | undefined;
  let include: ArtifactInclude | undefined;
  let workspace: string | undefined;
  const rest: string[] = [];
  const words = positionals.values();
  for (const word of words) {
    if (word === "--all") {
      all = true;
    } else if (word === "--workspace") {
      workspace = flagValue(command, word, words.next().value);
    } else if (word === "--file" && command === "artifacts") {
      file = flagValue(command, word, words.next().value);
    } else if (word === "--include" && command === "artifacts") {
      include = includeValue(flagValue(command, word, words.next().value));
    } else {
      rest.push(word);
    }
  }
  if (all && workspace !== undefined) {
    throw new UsageError(`${command} takes --workspace or --all, not both`);
  }
  if (file !== undefined && include !== undefined) {
    throw new UsageError(`${command} get takes --file or --include, not both`);
  }
  return {
    all,
    getOnly: {
      ...(file === undefined ? {} : { file }),
      ...(include === undefined ? {} : { include }),
    },
    rest,
    ...(workspace === undefined ? {} : { workspace }),
  };
}

function defineResourceCommand<Name extends ResourceCommandName>(spec: {
  readonly kind: FormattedResourceKind;
  readonly name: Name;
  readonly summary: string;
  readonly usage: string | readonly UsageEntry[];
}) {
  const { kind, name, summary, usage } = spec;
  return defineCommand({
    flags: name === "artifacts" ? ARTIFACT_FLAGS : RESOURCE_FLAGS,
    group: "resources",
    name,
    needs: "none",
    parse(positionals: readonly string[]): ResourceAction {
      const { all, getOnly, rest, workspace } = extractScopeFlags(
        name,
        positionals
      );
      const scope = {
        all,
        ...(workspace === undefined ? {} : { workspace }),
      };
      const [first, ...tail] = rest;
      if (first === undefined || first === "list") {
        const [flag] = Object.keys(getOnly);
        if (flag !== undefined) {
          throw new UsageError(`${name}: --${flag} goes with get <id>`);
        }
        if (tail.length > 0) {
          throw new UsageError(
            `${name} list takes no arguments besides --workspace or --all`
          );
        }
        return { action: "list", ...scope };
      }
      if (first === "get") {
        const [id, ...extra] = tail;
        if (id === undefined || extra.length > 0) {
          throw new UsageError(`${name} get takes one id`);
        }
        return { action: "get", ...getOnly, id, ...scope };
      }
      throw new UsageError(`${name} takes list or get <id>`);
    },
    run(ctx, args) {
      const context: ResourceCommandContext = {
        directory: ctx.flags.directory,
        json: ctx.flags.json,
        layout: ctx.layout,
        print: ctx.io.print,
        write: ctx.io.stdout,
        ...(ctx.flags.sourceExplicit ? { source: ctx.flags.config } : {}),
      };
      const scope = {
        all: args.all,
        ...(args.workspace === undefined ? {} : { workspace: args.workspace }),
      };
      if (args.action === "get" && args.file !== undefined) {
        return readArtifactFile(args.id, args.file, scope, context);
      }
      if (args.action === "get") {
        return getResource(
          kind,
          args.id,
          scope,
          context,
          args.include === undefined ? [] : [args.include]
        );
      }
      return listResources(kind, scope, context);
    },
    summary,
    usage,
  });
}

export const runsCommand = defineResourceCommand({
  kind: "run",
  name: "runs",
  summary: "workflow runs: list or get <id>",
  usage: "runs [list | get <id>] [--workspace <ws> | --all]",
});

export const sessionsCommand = defineResourceCommand({
  kind: "session",
  name: "sessions",
  summary: "agent sessions: list or get <id>",
  usage: "sessions [list | get <id>] [--workspace <ws> | --all]",
});

export const artifactsCommand = defineResourceCommand({
  kind: "artifact",
  name: "artifacts",
  summary: "artifacts: list, get <id>, or get <id> --file <path>",
  usage:
    "artifacts [list | get <id> [--file <path> | --include blobs]] [--workspace <ws> | --all]",
});

export const sandboxesCommand = defineResourceCommand({
  kind: "sandbox",
  name: "sandboxes",
  summary: "sandbox containers: list or get <id>",
  usage: "sandboxes [list | get <id>] [--workspace <ws> | --all]",
});
