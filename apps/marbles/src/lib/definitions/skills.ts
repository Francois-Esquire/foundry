import { defineSkill } from "@foundry/agents/skills";
import { isPrompt } from "@foundry/prompts";
import type { SkillOp, SkillSet, SkillsInput } from "~/lib/definitions/types";

export function skillSet(ops: readonly SkillOp[]): SkillSet {
  return {
    add(source) {
      if (typeof source !== "string") {
        const skill =
          isPrompt(source) || "manifest" in source
            ? defineSkill(source)
            : source;
        if (!skill.name.trim()) {
          throw new Error("skills.add(): a skill needs a name");
        }
        return skillSet([...ops, { kind: "skill", skill }]);
      }
      if (!source.trim()) {
        throw new Error("skills.add(): a glob is required");
      }
      return skillSet([...ops, { glob: source, kind: "add" }]);
    },
    kind: "skills",
    ops,
    pick(...names) {
      if (names.length === 0) {
        throw new Error("skills.pick(): name at least one skill");
      }
      return skillSet([...ops, { kind: "pick", names }]);
    },
  };
}

export function normalizeSkills(
  input: SkillsInput | undefined
): SkillSet | undefined {
  if (input === undefined) {
    return undefined;
  }
  if (Array.isArray(input)) {
    return input.reduce<SkillSet>((set, entry) => set.add(entry), skillSet([]));
  }
  if (
    typeof input === "object" &&
    input !== null &&
    "kind" in input &&
    input.kind === "skills" &&
    "ops" in input &&
    Array.isArray(input.ops)
  ) {
    return input;
  }
  throw new TypeError(
    "skills must be a SkillSet (from skills.load() / skills.none()) or an array of skill entries"
  );
}
