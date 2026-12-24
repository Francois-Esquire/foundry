import { defineCommand } from "~/cli/command";
import { UsageError } from "~/cli/errors";
import {
  getBundledVersion,
  readSkill,
  resolvePackageRoot,
  skillPath,
} from "~/knowledge";
import {
  installMarblesSkill,
  SKILL_TARGETS,
  type SkillTarget,
} from "~/setup/skills";
import type { SetupScope } from "~/setup/types";

type SkillAction = "install" | "path" | "show";

interface SkillArgs {
  readonly action: SkillAction;
  readonly scope: SetupScope;
  readonly targets: readonly SkillTarget[];
}

const ACTIONS = new Set<string>(["install", "path", "show"]);

const TARGETS: Readonly<Record<string, readonly SkillTarget[]>> = {
  agents: ["agents"],
  all: SKILL_TARGETS,
  claude: ["claude"],
};

function isAction(word: string): word is SkillAction {
  return ACTIONS.has(word);
}

function targetsOf(names: readonly string[]): readonly SkillTarget[] {
  if (names.length === 0) {
    return SKILL_TARGETS;
  }
  const chosen = new Set<SkillTarget>();
  for (const name of names) {
    const targets = TARGETS[name];
    if (targets === undefined) {
      throw new UsageError(
        `skill install: --target is agents, claude, or all, not "${name}"`
      );
    }
    for (const target of targets) {
      chosen.add(target);
    }
  }
  return SKILL_TARGETS.filter((target) => chosen.has(target));
}

function parseSkill(positionals: readonly string[]): SkillArgs {
  const scopes = new Set<SetupScope>();
  const targets: string[] = [];
  const words: string[] = [];
  const tokens = positionals.values();
  for (const word of tokens) {
    if (word === "--local" || word === "--global") {
      scopes.add(word === "--local" ? "local" : "global");
    } else if (word === "--target") {
      targets.push(tokens.next().value ?? "");
    } else {
      words.push(word);
    }
  }
  const [action = "show", ...extra] = words;
  if (!isAction(action)) {
    throw new UsageError(
      `skill: unknown action "${action}"; use skill, skill show, skill path, or skill install`
    );
  }
  if (extra.length > 0) {
    throw new UsageError(`skill ${action} takes no arguments`);
  }
  if (action !== "install" && (scopes.size > 0 || targets.length > 0)) {
    throw new UsageError(
      "skill: --local, --global, and --target apply to skill install"
    );
  }
  if (scopes.size > 1) {
    throw new UsageError("skill install: choose --local or --global, not both");
  }
  return {
    action,
    scope: [...scopes][0] ?? "local",
    targets: targetsOf(targets),
  };
}

function formatSummary(summary: {
  readonly description: string;
  readonly path: string;
  readonly version: string;
}): string {
  return [
    `marbles skill ${summary.version}: ${summary.description}`,
    "",
    `Bundled at ${summary.path}`,
    "",
    "Install it offline from this package:",
    "  marbles skill install           into .agents/skills/marbles and .claude/skills/marbles here",
    "  marbles skill install --global  into the same folders under your home directory",
    "  --target agents|claude|all      choose the folders (default all; repeat to combine)",
  ].join("\n");
}

export const skillCommand = defineCommand({
  flags: {
    options: new Set(["--target"]),
    switches: new Set(["--global", "--local"]),
  },
  group: "core",
  name: "skill",
  needs: "none",
  parse: parseSkill,
  async run(ctx, { action, scope, targets }) {
    const root = resolvePackageRoot();
    if (action === "path") {
      ctx.output({ path: skillPath(root) }, (value) => value.path);
      return;
    }
    if (action === "show") {
      const skill = readSkill(root);
      ctx.output(
        {
          description: skill.description,
          path: skill.path,
          version: skill.version ?? getBundledVersion(root),
        },
        formatSummary
      );
      return;
    }
    const result = await installMarblesSkill(
      scope === "local"
        ? {
            packageRoot: root,
            root: ctx.findWorkspace().workspace.root,
            scope,
            targets,
          }
        : { packageRoot: root, scope, targets }
    );
    if (!result.installed) {
      process.exitCode = 1;
    }
    if (ctx.flags.json || result.installed) {
      ctx.output(result, (value) => value.message);
      return;
    }
    ctx.io.stderr(`marbles: ${result.message}\n`);
  },
  summary: "show, locate, or install the agent skill bundled with this version",
  usage: [
    { command: "skill", summary: "describe the bundled agent skill" },
    { command: "skill path", summary: "print the path to its SKILL.md" },
    {
      command: "skill install [--local|--global] [--target <t>]",
      summary:
        "copy it into .agents/skills and .claude/skills, offline\n(--target agents, claude, or all)",
    },
  ],
});
