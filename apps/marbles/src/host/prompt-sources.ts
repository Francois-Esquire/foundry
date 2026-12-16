import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
  type Dialect,
  namesSource,
  type PromptNames,
  type PromptSource,
} from "@foundry/prompts";
import { STOCK_DIALECT_LIST } from "@foundry/prompts/providers";
import type { PromptSourcesResolver } from "~/lib/managers/agents";
import { discoverSkillNames } from "./skills";

interface PromptSourceRoots {
  readonly home: string;
}

function collectDirs(
  kind: "agents" | "commands" | "templates",
  scope: "home" | "workspace",
  defaults: readonly string[]
): readonly string[] {
  return [
    ...new Set([
      ...defaults,
      ...STOCK_DIALECT_LIST.flatMap(
        (dialect) => dialect.locations[kind]?.[scope] ?? []
      ),
    ]),
  ];
}

const HOME_AGENT_DIRS = collectDirs("agents", "home", [".agents/agents"]);
const WORKSPACE_AGENT_DIRS = collectDirs("agents", "workspace", [
  ".agents/agents",
]);
const HOME_COMMAND_DIRS = collectDirs("commands", "home", []);
const WORKSPACE_COMMAND_DIRS = collectDirs("commands", "workspace", []);
const HOME_TEMPLATE_DIRS = collectDirs("templates", "home", []);
const WORKSPACE_TEMPLATE_DIRS = collectDirs("templates", "workspace", []);
const MARKDOWN_EXT = /\.md$/i;
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const NAME_FIELD = /^name\s*:\s*(.+?)\s*$/m;
const QUOTES = /^(['"])(.*)\1$/;
const MAX_COMMAND_DEPTH = 6;
const SKIPPED = new Set(["node_modules", ".git"]);

function frontmatterName(content: string): string | undefined {
  const block = FRONTMATTER.exec(content)?.[1];
  if (block === undefined) {
    return undefined;
  }
  const raw = NAME_FIELD.exec(block)?.[1]?.trim();
  if (!raw) {
    return undefined;
  }
  const unquoted = raw.replace(QUOTES, "$2").trim();
  return unquoted.length > 0 ? unquoted : undefined;
}

async function discoverAgentNames(
  home: string,
  workspace: string
): Promise<ReadonlySet<string>> {
  const dirs = [
    ...HOME_AGENT_DIRS.map((dir) => resolve(home, dir)),
    ...WORKSPACE_AGENT_DIRS.map((dir) => resolve(workspace, dir)),
  ];
  const names = new Set<string>();
  for (const dir of dirs) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    await Promise.all(
      entries
        .filter(
          (entry) =>
            (entry.isFile() || entry.isSymbolicLink()) &&
            MARKDOWN_EXT.test(entry.name)
        )
        .map(async (entry) => {
          const fallback = basename(entry.name).replace(MARKDOWN_EXT, "");
          const content = await readFile(join(dir, entry.name), "utf8").catch(
            () => null
          );
          const name =
            (content === null ? undefined : frontmatterName(content)) ??
            fallback;
          if (name.length > 0) {
            names.add(name);
          }
        })
    );
  }
  return names;
}

async function walkCommands(
  dir: string,
  prefix: readonly string[],
  out: Set<string>,
  depth = 0
): Promise<void> {
  if (depth > MAX_COMMAND_DEPTH) {
    return;
  }
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.name.startsWith(".") || SKIPPED.has(entry.name)) {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkCommands(full, [...prefix, entry.name], out, depth + 1);
      continue;
    }
    if (
      (entry.isFile() || entry.isSymbolicLink()) &&
      MARKDOWN_EXT.test(entry.name)
    ) {
      const stem = entry.name.replace(MARKDOWN_EXT, "");
      if (stem.length > 0) {
        out.add([...prefix, stem].join(":"));
      }
    }
  }
}

async function discoverCommandNames(
  home: string,
  workspace: string,
  dialect?: Dialect
): Promise<ReadonlySet<string>> {
  const homeDirs =
    dialect === undefined
      ? HOME_COMMAND_DIRS
      : (dialect.locations.commands?.home ?? []);
  const workspaceDirs =
    dialect === undefined
      ? WORKSPACE_COMMAND_DIRS
      : (dialect.locations.commands?.workspace ?? []);
  const dirs = [
    ...homeDirs.map((dir) => resolve(home, dir)),
    ...workspaceDirs.map((dir) => resolve(workspace, dir)),
  ];
  const names = new Set<string>();
  for (const dir of dirs) {
    await walkCommands(dir, [], names);
  }
  return names;
}

async function discoverTemplateNames(
  home: string,
  workspace: string
): Promise<ReadonlySet<string>> {
  const dirs = [
    ...HOME_TEMPLATE_DIRS.map((dir) => resolve(home, dir)),
    ...WORKSPACE_TEMPLATE_DIRS.map((dir) => resolve(workspace, dir)),
  ];
  const names = new Set<string>();
  for (const dir of dirs) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (
        (entry.isFile() || entry.isSymbolicLink()) &&
        MARKDOWN_EXT.test(entry.name)
      ) {
        const stem = entry.name.replace(MARKDOWN_EXT, "");
        if (stem.length > 0) {
          names.add(stem);
        }
      }
    }
  }
  return names;
}

async function discoverMcpNames(
  workspace: string
): Promise<ReadonlySet<string>> {
  const raw = await readFile(resolve(workspace, ".mcp.json"), "utf8").catch(
    () => null
  );
  if (raw === null) {
    return new Set();
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("mcpServers" in parsed)
    ) {
      return new Set();
    }
    const { mcpServers } = parsed as { readonly mcpServers?: unknown };
    if (
      typeof mcpServers !== "object" ||
      mcpServers === null ||
      Array.isArray(mcpServers)
    ) {
      return new Set();
    }
    return new Set(Object.keys(mcpServers));
  } catch {
    return new Set();
  }
}

function fileExists(cwd: string, target: string): boolean {
  if (target.length === 0) {
    return false;
  }
  try {
    return existsSync(resolve(cwd, target));
  } catch {
    return false;
  }
}

export function workspacePromptSources(
  roots: PromptSourceRoots
): PromptSourcesResolver {
  return async ({ cwd, dialect, sandbox }): Promise<PromptSource> => {
    const [skills, agents, commands, templates, mcp] = await Promise.all([
      discoverSkillNames({ home: roots.home, workspace: cwd }),
      discoverAgentNames(roots.home, cwd),
      discoverCommandNames(roots.home, cwd, dialect),
      discoverTemplateNames(roots.home, cwd),
      discoverMcpNames(cwd),
    ]);
    const members: PromptNames = {
      ...(agents.size > 0 ? { agent: agents } : {}),
      ...(commands.size > 0 ? { command: commands } : {}),
      ...(sandbox ? {} : { file: (target) => fileExists(cwd, target) }),
      mcp,
      skill: skills,
      template: templates,
    };
    return namesSource(members);
  };
}
