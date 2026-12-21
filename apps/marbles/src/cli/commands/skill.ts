import { join } from "node:path";
import { defineCommand } from "~/cli/command";
import { UsageError } from "~/cli/errors";
import {
  getBundledVersion,
  MissingKnowledgeError,
  readSkill,
  resolveBundledSkillDir,
  resolvePackageRoot,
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

const DESCRIPTION = /^description:\s*(.+)$/m;

function isAction(word: string): word is SkillAction {
  return ACTIONS.has(word);
}

function parseSkill(positionals: readonly string[]): SkillArgs {
  const scopes = new Set<SetupScope>();
  let target: string | undefined;
  const words: string[] = [];
  const tokens = positionals.values();
  for (const word of tokens) {
    if (word === "--local" || word === "--global") {
      scopes.add(word === "--local" ? "local" : "global");
    } else if (word === "--target") {
      target = tokens.next().value;
    } else {
      words.push(word);
    }
  }
  const [action = "show", ...extra] = words;
  if (!isAction(action)) {
    throw new UsageError(
      `skill: unknown action "${action}"; use skill, skill path, or skill install`
    );
  }
  if (extra.length > 0) {
    throw new UsageError(`skill ${action} takes no arguments`);
  }
  if (action !== "install" && (scopes.size > 0 || target !== undefined)) {
    throw new UsageError(
      "skill: --local, --global, and --target apply to skill install"
    );
  }
  if (scopes.size > 1) {
    throw new UsageError("skill install: choose --local or --global, not both");
  }
  const targets = TARGETS[target ?? "all"];
  if (targets === undefined) {
    throw new UsageError(
      `skill install: --target is agents, claude, or all, not "${target}"`
    );
  }
  return { action, scope: [...scopes][0] ?? "local", targets };
}

function bundledSkill(): { readonly path: string; readonly root: string } {
  const root = resolvePackageRoot();
  const directory = resolveBundledSkillDir(root);
  if (directory === undefined) {
    throw new MissingKnowledgeError(root);
  }
  return { path: join(directory, "SKILL.md"), root };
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
    "  --target agents|claude|all      choose the folders (default all)",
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
    const { path, root } = bundledSkill();
    if (action === "path") {
      ctx.output({ path }, (value) => value.path);
      return;
    }
    if (action === "show") {
      ctx.output(
        {
          description: DESCRIPTION.exec(readSkill(root))?.[1] ?? "",
          path,
          version: getBundledVersion(root),
        },
        formatSummary
      );
      return;
    }
    const result = await installMarblesSkill({
      packageRoot: root,
      root:
        scope === "local"
          ? ctx.findWorkspace().workspace.root
          : ctx.flags.directory,
      scope,
      targets,
    });
    ctx.output(result, (value) => value.message);
    if (!result.installed) {
      process.exitCode = 1;
    }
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
