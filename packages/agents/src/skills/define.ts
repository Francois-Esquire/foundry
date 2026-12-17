import {
  type Referenceable,
  type Skill,
  type SkillFile,
  withReference,
} from "@foundry/core/agents";
import { parseFrontmatter } from "./frontmatter";

export const SKILL_PROMPT = Symbol.for("@foundry/agents/skillPrompt");

export interface SkillPromptLike {
  readonly text: string;
}

export interface SkillSource {
  fallbackName?: string;
  files?: Record<string, SkillFile>;
  manifest: string | SkillPromptLike;
}

function isSkillPromptLike(
  source: SkillSource | SkillPromptLike
): source is SkillPromptLike {
  return "text" in source && !("manifest" in source);
}

export function defineSkill(
  source: SkillSource | SkillPromptLike
): Skill & Referenceable<"skill"> {
  const normalized: SkillSource = isSkillPromptLike(source)
    ? { manifest: source }
    : source;
  const manifestText =
    typeof normalized.manifest === "string"
      ? normalized.manifest
      : normalized.manifest.text;
  const { data, body } = parseFrontmatter(manifestText);
  const instructions = body.trim();

  const files = Object.fromEntries(
    Object.entries(normalized.files ?? {}).filter(
      ([path]) => path !== "SKILL.md"
    )
  );

  const parsedName = data.name?.trim() ?? "";

  const skill = referenceable({
    description: data.description?.trim() ?? "",
    name: parsedName.length > 0 ? parsedName : (normalized.fallbackName ?? ""),
    ...(instructions ? { instructions } : {}),
    ...(Object.keys(files).length > 0 ? { files } : {}),
  });

  if (typeof normalized.manifest !== "string") {
    Object.defineProperty(skill, SKILL_PROMPT, {
      value: normalized.manifest,
    });
  }

  return skill;
}

export function skillPromptOf(skill: Skill): SkillPromptLike | undefined {
  const value = (skill as unknown as Record<symbol, unknown>)[SKILL_PROMPT];
  if (
    typeof value === "object" &&
    value !== null &&
    "text" in value &&
    typeof value.text === "string"
  ) {
    return value as SkillPromptLike;
  }
  return undefined;
}

function referenceable(skill: Skill): Skill & Referenceable<"skill"> {
  return withReference(skill, () => ({ kind: "skill", name: skill.name }));
}
