import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { cli } from "~/providers/cli";
import {
  hasCodexInlineMcpServers,
  hasCodexMarblesMcp,
  removeCodexMarblesMcp,
} from "~/setup/toml";
import type {
  McpMutationResult,
  McpSetupState,
  McpTargetState,
  SetupScope,
} from "~/setup/types";
import { isRecord } from "~/storage/json";

export const MARBLES_MCP_SERVER = {
  args: ["mcp"],
  command: "marbles",
} as const;

export class McpConfigError extends Error {
  override readonly name = "McpConfigError";
}

interface GlobalMcpDefinition {
  readonly detect: (
    homeDir: string,
    env: Readonly<Record<string, string>>
  ) => boolean;
  readonly format: "json" | "toml";
  readonly id: string;
  readonly label: string;
  readonly path: (homeDir: string) => string;
}

const GLOBAL_MCP_TARGETS: readonly GlobalMcpDefinition[] = [
  {
    detect: (home, env) =>
      existsSync(join(home, ".claude.json")) ||
      existsSync(join(home, ".claude")) ||
      cli("claude", {}, env) !== null,
    format: "json",
    id: "claude-code",
    label: "Claude Code",
    path: (home) => join(home, ".claude.json"),
  },
  {
    detect: (home) => existsSync(join(home, ".cursor")),
    format: "json",
    id: "cursor",
    label: "Cursor",
    path: (home) => join(home, ".cursor", "mcp.json"),
  },
  {
    detect: (home, env) =>
      existsSync(join(home, ".codex")) || cli("codex", {}, env) !== null,
    format: "toml",
    id: "codex",
    label: "Codex",
    path: (home) => join(home, ".codex", "config.toml"),
  },
];

const GLOBAL_NEW_FILE_MODE = 0o600;

function resolveWriteDestination(
  path: string,
  scope: SetupScope
): { readonly mode?: number; readonly target: string } {
  const linkStat = lstatSync(path, { throwIfNoEntry: false });
  if (linkStat === undefined) {
    return {
      ...(scope === "global" ? { mode: GLOBAL_NEW_FILE_MODE } : {}),
      target: path,
    };
  }
  if (linkStat.isSymbolicLink() && scope === "local") {
    throw new McpConfigError(
      `Refusing to modify symlinked workspace MCP config at ${path}.`
    );
  }
  const target = linkStat.isSymbolicLink() ? realpathSync(path) : path;
  const targetStat = statSync(target);
  return {
    mode: targetStat.mode % 0o1000,
    target,
  };
}

function writeTextAtomic(
  path: string,
  content: string,
  scope: SetupScope
): void {
  const { mode, target } = resolveWriteDestination(path, scope);
  mkdirSync(dirname(target), { recursive: true });
  const temp = `${target}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(temp, content, {
      encoding: "utf8",
      flag: "wx",
      ...(mode === undefined ? {} : { mode }),
    });
    if (mode !== undefined) {
      chmodSync(temp, mode);
    }
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
}

function writeJsonAtomic(
  path: string,
  value: unknown,
  scope: SetupScope
): void {
  writeTextAtomic(path, `${JSON.stringify(value, null, 2)}\n`, scope);
}

type ParsedJsonObject =
  | { readonly kind: "missing" }
  | { readonly kind: "invalid"; readonly message: string }
  | { readonly kind: "ok"; readonly value: Record<string, unknown> };

function readJsonObject(path: string, scope: SetupScope): ParsedJsonObject {
  const linkStat = lstatSync(path, { throwIfNoEntry: false });
  if (linkStat === undefined) {
    return { kind: "missing" };
  }
  if (linkStat.isSymbolicLink() && scope === "local") {
    return {
      kind: "invalid",
      message: `Refusing to read symlinked workspace MCP config at ${path}`,
    };
  }
  const targetStat = linkStat.isSymbolicLink()
    ? statSync(path, { throwIfNoEntry: false })
    : linkStat;
  if (targetStat === undefined || !targetStat.isFile()) {
    return {
      kind: "invalid",
      message: `${path} is not a regular file`,
    };
  }
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "missing" };
    }
    return {
      kind: "invalid",
      message: `Could not read ${path}: ${String(error)}`,
    };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return { kind: "invalid", message: `${path} must contain a JSON object` };
    }
    return { kind: "ok", value: parsed };
  } catch {
    return { kind: "invalid", message: `${path} is not valid JSON` };
  }
}

function inspectJsonMcpTarget(
  target: Omit<McpTargetState, "error" | "installed">
): McpTargetState {
  const parsed = readJsonObject(target.path, target.scope);
  if (parsed.kind === "missing") {
    return { ...target, installed: false };
  }
  if (parsed.kind === "invalid") {
    return { ...target, error: parsed.message, installed: false };
  }
  const servers = parsed.value.mcpServers;
  if (servers !== undefined && !isRecord(servers)) {
    return {
      ...target,
      error: `${target.path}: "mcpServers" must be a JSON object`,
      installed: false,
    };
  }
  return {
    ...target,
    installed: isRecord(servers) && Object.hasOwn(servers, "marbles"),
  };
}

function inspectTomlMcpTarget(
  target: Omit<McpTargetState, "error" | "installed">
): McpTargetState {
  if (!existsSync(target.path)) {
    return { ...target, installed: false };
  }
  try {
    const text = readFileSync(target.path, "utf8");
    return {
      ...target,
      installed: hasCodexMarblesMcp(text),
    };
  } catch (error) {
    return {
      ...target,
      error: `Could not read ${target.path}: ${String(error)}`,
      installed: false,
    };
  }
}

export interface InspectMcpOptions {
  readonly env?: Readonly<Record<string, string>>;
  readonly homeDir?: string;
  readonly root: string;
}

export function inspectMcpSetup(options: InspectMcpOptions): McpSetupState {
  const env = options.env ?? (process.env as Readonly<Record<string, string>>);
  const home = options.homeDir || env.HOME || homedir();
  const localPath = join(options.root, ".mcp.json");
  const local = inspectJsonMcpTarget({
    detected: true,
    format: "json",
    id: "local",
    label: "Workspace (.mcp.json)",
    path: localPath,
    scope: "local",
  });
  const global = GLOBAL_MCP_TARGETS.map((def) => {
    const base = {
      detected: def.detect(home, env),
      format: def.format,
      id: def.id,
      label: def.label,
      path: def.path(home),
      scope: "global" as const,
    };
    return def.format === "toml"
      ? inspectTomlMcpTarget(base)
      : inspectJsonMcpTarget(base);
  });
  return { global, local };
}

function installJsonMcp(
  path: string,
  targetId: string,
  scope: SetupScope
): McpMutationResult {
  const parsed = readJsonObject(path, scope);
  if (parsed.kind === "invalid") {
    throw new McpConfigError(
      `${parsed.message}; fix it before updating MCP configuration.`
    );
  }
  const current = parsed.kind === "ok" ? parsed.value : {};
  const existingServers = current.mcpServers;
  if (existingServers !== undefined && !isRecord(existingServers)) {
    throw new McpConfigError(
      `${path}: "mcpServers" is not a JSON object; fix it before updating MCP configuration.`
    );
  }
  const servers: Record<string, unknown> = existingServers
    ? { ...existingServers }
    : {};
  if (Object.hasOwn(servers, "marbles")) {
    return {
      action: "unchanged",
      message: `Marbles MCP is already configured in ${path} (kept existing entry).`,
      path,
      targetId,
    };
  }
  servers.marbles = {
    args: [...MARBLES_MCP_SERVER.args],
    command: MARBLES_MCP_SERVER.command,
  };
  writeJsonAtomic(path, { ...current, mcpServers: servers }, scope);
  return {
    action: "installed",
    message: `Configured Marbles MCP server in ${path}.`,
    path,
    targetId,
  };
}

function removeJsonMcp(
  path: string,
  targetId: string,
  scope: SetupScope
): McpMutationResult {
  const parsed = readJsonObject(path, scope);
  if (parsed.kind === "missing") {
    return {
      action: "unchanged",
      message: `${path} does not exist.`,
      path,
      targetId,
    };
  }
  if (parsed.kind === "invalid") {
    throw new McpConfigError(
      `${parsed.message}; fix it before updating MCP configuration.`
    );
  }
  const existingServers = parsed.value.mcpServers;
  if (
    !(isRecord(existingServers) && Object.hasOwn(existingServers, "marbles"))
  ) {
    return {
      action: "unchanged",
      message: `Marbles MCP is not configured in ${path}.`,
      path,
      targetId,
    };
  }
  const { marbles: _, ...restServers } = existingServers;
  writeJsonAtomic(path, { ...parsed.value, mcpServers: restServers }, scope);
  return {
    action: "removed",
    message: `Removed Marbles MCP server from ${path}.`,
    path,
    targetId,
  };
}

function installCodexToml(
  path: string,
  targetId: string,
  scope: SetupScope
): McpMutationResult {
  const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
  if (hasCodexMarblesMcp(existing)) {
    return {
      action: "unchanged",
      message: `Marbles MCP is already configured in ${path} (kept existing entry).`,
      path,
      targetId,
    };
  }
  if (hasCodexInlineMcpServers(existing)) {
    throw new McpConfigError(
      `${path} defines mcp_servers as an inline table; add marbles to it manually.`
    );
  }
  const block = [
    "[mcp_servers.marbles]",
    'command = "marbles"',
    'args = ["mcp"]',
    "",
  ].join("\n");
  const separator =
    existing.length === 0 || existing.endsWith("\n\n") ? "" : "\n";
  const prefix =
    existing.length > 0 && !existing.endsWith("\n")
      ? `${existing}\n`
      : existing;
  writeTextAtomic(path, `${prefix}${separator}${block}`, scope);
  return {
    action: "installed",
    message: `Configured Marbles MCP server in ${path}.`,
    path,
    targetId,
  };
}

function removeCodexToml(
  path: string,
  targetId: string,
  scope: SetupScope
): McpMutationResult {
  if (!existsSync(path)) {
    return {
      action: "unchanged",
      message: `${path} does not exist.`,
      path,
      targetId,
    };
  }
  const existing = readFileSync(path, "utf8");
  const removed = removeCodexMarblesMcp(existing);
  if (!removed.changed) {
    return {
      action: "unchanged",
      message: `Marbles MCP is not configured in ${path}.`,
      path,
      targetId,
    };
  }
  writeTextAtomic(path, removed.content, scope);
  return {
    action: "removed",
    message: `Removed Marbles MCP server from ${path}.`,
    path,
    targetId,
  };
}

function resolveTarget(
  options: InspectMcpOptions & { readonly targetId: string }
): McpTargetState {
  const state = inspectMcpSetup(options);
  if (options.targetId === "local") {
    return state.local;
  }
  const found = state.global.find((target) => target.id === options.targetId);
  if (found === undefined) {
    const valid = ["local", ...state.global.map((target) => target.id)].join(
      ", "
    );
    throw new McpConfigError(
      `Unknown MCP target "${options.targetId}"; valid targets: ${valid}`
    );
  }
  return found;
}

export function installMcpTarget(
  options: InspectMcpOptions & { readonly targetId: string }
): McpMutationResult {
  const target = resolveTarget(options);
  return target.format === "toml"
    ? installCodexToml(target.path, target.id, target.scope)
    : installJsonMcp(target.path, target.id, target.scope);
}

export function removeMcpTarget(
  options: InspectMcpOptions & { readonly targetId: string }
): McpMutationResult {
  const target = resolveTarget(options);
  return target.format === "toml"
    ? removeCodexToml(target.path, target.id, target.scope)
    : removeJsonMcp(target.path, target.id, target.scope);
}
