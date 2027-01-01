import type { SetupSnapshot } from "~/setup/types";
import {
  claudeSandboxLoginProposal,
  enableDetected,
  manual,
  openSetup,
} from "~/wizard/proposals";
import type { WizardProposal } from "~/wizard/report";

export interface Diagnosis {
  readonly inferred: readonly string[];
  readonly proposals: readonly WizardProposal[];
}

interface ErrorRule {
  readonly diagnose: (
    match: RegExpMatchArray,
    setup: SetupSnapshot | undefined
  ) => Diagnosis;
  readonly id: string;
  readonly pattern: RegExp;
}

const LOCATION =
  /((?:\/|\.{1,2}\/)[^\s:"'()]+\.[cm]?[jt]sx?)(?::(\d+))?(?::(\d+))?/;
const INDEX = ".foundry/marbles/index.ts";

function providerProblem(provider: string | undefined) {
  return (
    _match: RegExpMatchArray,
    setup: SetupSnapshot | undefined
  ): Diagnosis => ({
    inferred: [
      provider === undefined
        ? "An agent asked for a model no enabled provider serves."
        : `The workspace asks for provider "${provider}", which is not enabled or not available on this machine.`,
    ],
    proposals: [
      ...enableDetected("provider:enable", setup),
      openSetup("provider:setup", "providers", "Review providers"),
      manual("provider:check", "Check the provider yourself", [
        "Run `marbles setup providers` to see what is enabled and found on this machine.",
        provider === undefined
          ? "Enable a provider, or name one the workspace has in the agent's settings."
          : `Enable "${provider}", or point the agent at a provider that is enabled.`,
      ]),
    ],
  });
}

const RULES: readonly ErrorRule[] = [
  {
    diagnose: ([, authRef]) => {
      const account = authRef?.startsWith("claude-code:")
        ? authRef.slice("claude-code:".length)
        : undefined;
      return {
        inferred: [
          "This sandbox tried to run Claude Code without an API key or persistent Claude sandbox sign-in.",
        ],
        proposals: [
          claudeSandboxLoginProposal("claude:sandbox-login", account),
          openSetup("claude:setup", "providers", "Open provider setup"),
          manual("claude:sandbox-cli", "Sign in from the terminal", [
            `Run \`marbles providers login claude-code${account ? ` --id ${account}` : ""}\` once, then pass \`auth: "${authRef ?? "claude-code"}"\` on sandboxes that should use that login.`,
            "Or set `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`.",
          ]),
        ],
      };
    },
    id: "claude-sandbox-auth",
    pattern: /Claude Code sandbox(?:\s+auth\s+"([^"]+)")?\s+is not signed in/,
  },
  {
    diagnose: () => ({
      inferred: [
        "Marbles created the starter, but it does not load as written.",
      ],
      proposals: [],
    }),
    id: "starter",
    pattern: /Starter was created but could not load/,
  },
  {
    diagnose: ([, pool]) => ({
      inferred: [
        `A file routes its runs to pool "${pool}", but no defineConfig declares that pool.`,
      ],
      proposals: [
        manual("pool:declare", `Declare pool "${pool}"`, [
          `Add \`pools: { ${pool}: 1 }\` to \`defineConfig\` in ${INDEX}.`,
          `Or remove \`pool: "${pool}"\` from the file that names it.`,
        ]),
      ],
    }),
    id: "pool",
    pattern: /unknown pool "([^"]+)"/,
  },
  {
    diagnose: ([, target]) => ({
      inferred: [
        `A schedule or monitor launches "${target}", which this workspace does not export.`,
      ],
      proposals: [
        manual("target:export", `Export "${target}"`, [
          `Add \`export\` before the declaration of "${target}".`,
          "Or point the trigger at a step or workflow that is exported.",
        ]),
      ],
    }),
    id: "target",
    pattern: /target "([^"]+)" is not registered/,
  },
  {
    diagnose: () => ({
      inferred: ["Two declarations or files claim the same name."],
      proposals: [
        manual("duplicate:rename", "Give each declaration its own name", [
          "Rename one of the two declarations the error names, or name it explicitly.",
        ]),
      ],
    }),
    id: "duplicate",
    pattern:
      /already (?:registered|declared|defined)|declared in both|declared more than once/,
  },
  {
    diagnose: () => ({
      inferred: ["A source file does not parse as TypeScript."],
      proposals: [
        manual("syntax:fix", "Fix the syntax error", [
          "Open the file and line the error names and fix the code there.",
          "Run `marbles list` to check that the workspace loads.",
        ]),
      ],
    }),
    id: "syntax",
    pattern:
      /SyntaxError|ParseError|Unexpected token|Unterminated|Expected [^\n]* but found|\d+ errors? building "/,
  },
  {
    diagnose: ([, specifier = ""]) => ({
      inferred: [
        specifier.startsWith(".")
          ? `The import "${specifier}" points at a file that does not exist.`
          : `The package "${specifier}" is not installed where the workspace can find it.`,
      ],
      proposals: [
        manual(
          "module:resolve",
          `Resolve "${specifier}"`,
          specifier.startsWith(".")
            ? ["Fix the path in the import, or create the missing file."]
            : [
                `Install it in the workspace root, for example \`bun add ${specifier}\`.`,
              ]
        ),
      ],
    }),
    id: "module",
    pattern: /Cannot find (?:module|package) ['"]([^'"]+)['"]/,
  },
  {
    diagnose: ([, plugin]) => ({
      inferred: [`The settings given for provider "${plugin}" are invalid.`],
      proposals: [
        manual("settings:fix", `Fix the settings for "${plugin}"`, [
          `Check the options passed to ${plugin} in ${INDEX} against the provider's documentation.`,
        ]),
      ],
    }),
    id: "settings",
    pattern: /Invalid settings for "([^"]+)"/,
  },
  {
    diagnose: (match, setup) =>
      providerProblem(match[1] ?? match[2] ?? match[3])(match, setup),
    id: "provider",
    pattern:
      /Provider "([^"]+)" is (?:not configured here|unavailable)|cannot use "([^"]+)"|No configured provider lists "([^"]+)"|No available provider serves/,
  },
  {
    diagnose: () => ({
      inferred: ["Marbles could not tell where this workspace's source is."],
      proposals: [
        openSetup("source:setup", "workspace", "Create a workspace source"),
        manual("source:flag", "Point Marbles at the source", [
          "Run Marbles from the repository root, or pass `--source <path>`.",
        ]),
      ],
    }),
    id: "source",
    pattern: /the source "[^"]*" is relative|nothing is at /,
  },
];

export function errorLocation(text: string): string | undefined {
  const match = LOCATION.exec(text);
  if (match === null) {
    return undefined;
  }
  return [match[1], match[2], match[3]].filter(Boolean).join(":");
}

export function diagnoseError(
  text: string,
  setup: SetupSnapshot | undefined
): Diagnosis {
  const matched = RULES.flatMap((rule) => {
    const match = text.match(rule.pattern);
    return match === null ? [] : [rule.diagnose(match, setup)];
  });
  return {
    inferred: matched.flatMap((diagnosis) => diagnosis.inferred),
    proposals: matched.flatMap((diagnosis) => diagnosis.proposals),
  };
}
