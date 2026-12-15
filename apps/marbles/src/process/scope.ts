import {
  type CommandMethod,
  type CommandResult,
  type CommandWireInput,
  DaemonCommandError,
} from "~/process/contract";
import { RemoteError } from "~/process/protocol";

export type DaemonCommand = <K extends CommandMethod>(
  method: K,
  input: CommandWireInput<K>
) => Promise<CommandResult<K>>;

type ResolvedWorkspace = CommandResult<"workspaces.resolve">["workspace"];

function resolvedWorkspaceId(workspace: ResolvedWorkspace): string {
  return workspace.kind === "recorded" ? workspace.entry.id : workspace.id;
}

function resolvedWorkspaceRoot(workspace: ResolvedWorkspace): string {
  return workspace.kind === "recorded" ? workspace.entry.root : workspace.root;
}

function isSoleFallback(workspace: ResolvedWorkspace): boolean {
  return (
    workspace.matchedBy === "sole_hosted" ||
    workspace.matchedBy === "sole_recorded"
  );
}

const IGNORABLE_MISSING_CODES = new Set([
  "ambiguous_workspace",
  "not_found",
  "workspace_required",
]);

function errorCodeOf(error: unknown): string | undefined {
  if (error instanceof DaemonCommandError || error instanceof RemoteError) {
    return error.code;
  }
  return undefined;
}

interface ResolveBaseOptions {
  readonly cwd?: string;
  readonly readRoots?: () => Promise<readonly string[] | undefined>;
  readonly selector?: string;
  readonly source?: string;
}

interface ResolveReadOptions extends ResolveBaseOptions {
  readonly allowMissing?: boolean;
  readonly ignoreSoleFallback?: boolean;
  readonly mode: "read";
  readonly requireRecorded?: boolean;
}

interface ResolveHostedOptions extends ResolveBaseOptions {
  readonly mode: "hosted";
}

interface ResolveWriteOptions extends ResolveBaseOptions {
  readonly attach: (target: {
    readonly config: string | null;
    readonly exactSource: boolean;
    readonly root: string;
  }) => Promise<string>;
  readonly mode: "write";
}

type ResolveWorkspaceOptions =
  | ResolveHostedOptions
  | ResolveReadOptions
  | ResolveWriteOptions;

type ResolveResult<T extends ResolveWorkspaceOptions> = T extends {
  readonly allowMissing: false;
}
  ? string
  : T extends { readonly allowMissing: boolean }
    ? string | undefined
    : string;

async function buildResolveParams(
  options: ResolveBaseOptions
): Promise<CommandWireInput<"workspaces.resolve">> {
  const cwdPart = options.cwd === undefined ? {} : { cwd: options.cwd };
  if (options.selector !== undefined) {
    return { ...cwdPart, selector: options.selector };
  }
  if (options.source !== undefined) {
    return { ...cwdPart, source: options.source };
  }
  const roots = await options.readRoots?.();
  return {
    ...cwdPart,
    ...(roots === undefined ? {} : { roots: [...roots] }),
  };
}

async function resolveHosted(
  command: DaemonCommand,
  params: CommandWireInput<"workspaces.resolve">
): Promise<string> {
  const { workspace } = await command("workspaces.resolve", params);
  if (
    params.selector === undefined &&
    params.source === undefined &&
    (params.cwd !== undefined || (params.roots?.length ?? 0) > 0) &&
    isSoleFallback(workspace)
  ) {
    throw new DaemonCommandError(
      "workspace_required",
      "No workspace matched the current directory or client roots.",
      {
        candidates: [
          {
            id: resolvedWorkspaceId(workspace),
            root: resolvedWorkspaceRoot(workspace),
          },
        ],
        hint: "Pass an explicit workspace ID, path, or name.",
      }
    );
  }
  if (workspace.kind === "discovered" || !workspace.entry.hosted) {
    const id = resolvedWorkspaceId(workspace);
    const root = resolvedWorkspaceRoot(workspace);
    throw new DaemonCommandError(
      "not_hosted",
      `no workspace "${id}" is hosted`,
      { hint: `Run \`marbles start\` in ${root}.` }
    );
  }
  return workspace.entry.id;
}

async function resolveRead(
  command: DaemonCommand,
  params: CommandWireInput<"workspaces.resolve">,
  options: ResolveReadOptions
): Promise<string | undefined> {
  try {
    const { workspace } = await command("workspaces.resolve", params);
    if (
      options.ignoreSoleFallback &&
      options.selector === undefined &&
      isSoleFallback(workspace)
    ) {
      return undefined;
    }
    if (options.requireRecorded && workspace.kind === "discovered") {
      throw new DaemonCommandError(
        "not_found",
        `workspace at "${workspace.root}" is not registered`,
        { hint: `Run \`marbles start\` in ${workspace.root}.` }
      );
    }
    return resolvedWorkspaceId(workspace);
  } catch (error) {
    const code = errorCodeOf(error);
    if (
      options.allowMissing &&
      options.selector === undefined &&
      code !== undefined &&
      IGNORABLE_MISSING_CODES.has(code)
    ) {
      return undefined;
    }
    throw error;
  }
}

async function resolveWrite(
  command: DaemonCommand,
  params: CommandWireInput<"workspaces.resolve">,
  options: ResolveWriteOptions
): Promise<string> {
  let resolved: ResolvedWorkspace | undefined;
  try {
    ({ workspace: resolved } = await command("workspaces.resolve", params));
  } catch (error) {
    if (
      options.selector === undefined &&
      options.cwd !== undefined &&
      errorCodeOf(error) === "workspace_required"
    ) {
      resolved = undefined;
    } else {
      throw error;
    }
  }

  const useLocalCwd =
    options.selector === undefined &&
    options.cwd !== undefined &&
    (resolved === undefined || isSoleFallback(resolved));

  if (
    !useLocalCwd &&
    resolved?.kind === "recorded" &&
    resolved.entry.hosted &&
    resolved.entry.state === "ready"
  ) {
    return resolved.entry.id;
  }

  const target =
    useLocalCwd || resolved === undefined
      ? { config: null, exactSource: false, root: options.cwd ?? "" }
      : {
          config:
            resolved.kind === "recorded"
              ? resolved.entry.config
              : resolved.config,
          exactSource: true,
          root: resolvedWorkspaceRoot(resolved),
        };
  return await options.attach(target);
}

export async function resolveClientWorkspace<T extends ResolveWorkspaceOptions>(
  command: DaemonCommand,
  options: T
): Promise<ResolveResult<T>> {
  const params = await buildResolveParams(options);
  switch (options.mode) {
    case "hosted":
      return (await resolveHosted(command, params)) as ResolveResult<T>;
    case "read":
      return (await resolveRead(command, params, options)) as ResolveResult<T>;
    case "write":
      return (await resolveWrite(command, params, options)) as ResolveResult<T>;
    default:
      return options satisfies never;
  }
}
