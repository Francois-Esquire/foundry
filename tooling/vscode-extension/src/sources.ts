import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import type { PromptNames } from "@foundry/prompts";

export interface SourceSettings {
  readonly agents?: readonly string[];
  readonly skills?: readonly string[];
}

type Kind = "agent" | "skill";

const MARKDOWN = /\.md$/;
const DEFAULT_DIRECTORY: Readonly<Record<Kind, string>> = {
  agent: ".claude/agents",
  skill: ".claude/skills",
};

function isDirectory(entry: string): boolean {
  return entry.includes("/") || entry.includes("\\") || entry.startsWith(".");
}

function listDirectory(directory: string, kind: Kind): string[] {
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith("."))
      .filter((entry) =>
        kind === "skill" ? entry.isDirectory() : MARKDOWN.test(entry.name)
      )
      .map((entry) =>
        kind === "skill" ? entry.name : entry.name.replace(MARKDOWN, "")
      );
  } catch {
    return [];
  }
}

function names(
  entries: readonly string[] | undefined,
  kind: Kind,
  root: string
): string[] | undefined {
  if (entries === undefined) {
    const directory = resolve(root, DEFAULT_DIRECTORY[kind]);
    return existsSync(directory) ? listDirectory(directory, kind) : undefined;
  }
  return entries.flatMap((entry) =>
    isDirectory(entry) ? listDirectory(resolve(root, entry), kind) : [entry]
  );
}

function stringList(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
    ? value
    : undefined;
}

export function sourceSettings(options: unknown): SourceSettings {
  const { agents, skills } = (options ?? {}) as Record<string, unknown>;
  const settings: { agents?: readonly string[]; skills?: readonly string[] } =
    {};
  const agentList = stringList(agents);
  const skillList = stringList(skills);
  if (agentList !== undefined) {
    settings.agents = agentList;
  }
  if (skillList !== undefined) {
    settings.skills = skillList;
  }
  return settings;
}

export function sourceDirectories(
  settings: SourceSettings,
  root: string
): string[] {
  return (["agent", "skill"] as const).flatMap((kind) => {
    const entries = settings[`${kind}s`];
    return (entries?.filter(isDirectory) ?? [DEFAULT_DIRECTORY[kind]]).map(
      (entry) => resolve(root, entry)
    );
  });
}

export function promptNames(
  settings: SourceSettings,
  root: string
): PromptNames {
  const found: PromptNames = {};
  const skill = names(settings.skills, "skill", root);
  const agent = names(settings.agents, "agent", root);
  if (skill !== undefined) {
    found.skill = skill;
  }
  if (agent !== undefined) {
    found.agent = agent;
  }
  return found;
}
