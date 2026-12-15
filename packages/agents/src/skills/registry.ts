import type { Skill, SkillFile } from "@foundry/core/agents";
import type { ToolSet } from "ai";
import { tool } from "ai";
import { z } from "zod";
import { tagTools } from "../harness/tool-registration";

export type { Skill, SkillFile } from "@foundry/core/agents";

export interface SkillRegistry {
  add(...skills: Skill[]): SkillRegistry;
  get(name: string): Skill | undefined;
  readonly instructions: string;
  list(): Skill[];
  remove(name: string): SkillRegistry;
  readonly tools: ToolSet;
}

export function createSkillRegistry(skills: Skill[] = []): SkillRegistry {
  const available = new Map<string, Skill>();

  let instructionsMemo: string | null = null;

  function list(): Skill[] {
    return [...available.values()];
  }

  const tools: ToolSet = tagTools(
    {
      list_skills: tool({
        description:
          "List the skills available to load. Returns each skill's name and a description of when it applies. Use this to discover skills before loading one with load_skill.",
        execute: () =>
          list().map((skill) => ({
            description: skill.description,
            name: skill.name,
          })),
        inputSchema: z.object({}),
      }),
      load_skill: tool({
        description:
          "Load a skill by name to get its instructions and an index of the files it bundles. Pass `file` (a name from that index) to instead get that one file's contents. Call list_skills first to see the names; load a skill before acting on a task it covers.",
        execute: ({ name, file }) => {
          const skill = available.get(name);
          if (!skill) {
            const names = [...available.keys()];
            return `No skill named "${name}". Available: ${
              names.length > 0 ? names.join(", ") : "(none)"
            }.`;
          }
          const fileName = file?.trim();
          if (fileName) {
            const requestedFile = fileName;
            const content =
              skill.files !== undefined &&
              Object.hasOwn(skill.files, requestedFile)
                ? skill.files[requestedFile]
                : undefined;
            if (content === undefined) {
              const keys = Object.keys(skill.files ?? {});
              return `Skill "${name}" has no file "${requestedFile}". Files: ${
                keys.length > 0 ? keys.join(", ") : "(none)"
              }.`;
            }
            return renderFile(requestedFile, content);
          }
          return renderSkill(skill);
        },
        inputSchema: z.object({
          file: z
            .string()
            .optional()
            .describe(
              "Optional: a file name from the skill's file index, to return that file's contents. Omit to get the skill's instructions and file index."
            ),
          name: z
            .string()
            .describe("The skill name, exactly as returned by list_skills."),
        }),
      }),
    },
    "skill"
  );

  const registry: SkillRegistry = {
    add(...incoming) {
      if (incoming.length === 0) {
        return registry;
      }
      for (const skill of incoming) {
        available.delete(skill.name);
        available.set(skill.name, skill);
      }
      instructionsMemo = null;
      return registry;
    },
    get(name) {
      return available.get(name);
    },
    get instructions() {
      if (instructionsMemo === null) {
        instructionsMemo = computeInstructions(list());
      }
      return instructionsMemo;
    },
    list,
    remove(name) {
      if (available.delete(name)) {
        instructionsMemo = null;
      }
      return registry;
    },
    get tools() {
      return tools;
    },
  };

  return registry.add(...skills);
}

function computeInstructions(skills: Skill[]): string {
  if (skills.length === 0) {
    return "";
  }
  const catalog = skills
    .map((s) => `- ${s.name}: ${s.description.replace(/\s+/g, " ").trim()}`)
    .join("\n");
  return [
    "## Skills",
    "You have skills available — self-contained capabilities, each with its own instructions and bundled files. When a task matches one, call `load_skill` with its name to load its full instructions before proceeding; call `list_skills` to see the catalog at any time.",
    `Available skills:\n${catalog}`,
  ].join("\n\n");
}

function renderSkill(skill: Skill): string {
  const parts: string[] = [`# Skill: ${skill.name}`];
  if (skill.description.trim()) {
    parts.push(skill.description.trim());
  }
  if (skill.instructions?.trim()) {
    parts.push(skill.instructions.trim());
  }

  const names = Object.keys(skill.files ?? {});
  if (names.length > 0) {
    const lines = names.map((name) => `- ${name}`).join("\n");
    parts.push(
      `## Files\nThis skill bundles these files. Request one with \`load_skill({ name: "${skill.name}", file })\`:\n${lines}`
    );
  }

  return parts.join("\n\n");
}

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

function renderFile(name: string, content: SkillFile): string {
  if (typeof content === "string") {
    return `# File: ${name}\n\n${content}`;
  }
  try {
    return `# File: ${name}\n\n${STRICT_UTF8.decode(content)}`;
  } catch {
    return `# File: ${name}\n\n(binary, ${String(content.byteLength)} bytes; not shown)`;
  }
}
