import type { SetupSnapshot } from "~/setup/types";
import type { WizardContext } from "~/wizard/context";
import { type Diagnosis, diagnoseError, errorLocation } from "~/wizard/errors";
import {
  excerpt,
  FALLBACK_KNOWLEDGE,
  type WizardKnowledge,
} from "~/wizard/knowledge";
import { onboardingReport } from "~/wizard/onboarding";
import { enableDetected, manual, openSetup } from "~/wizard/proposals";
import { sanitizeValue } from "~/wizard/redact";
import type { WizardFact, WizardProposal, WizardReport } from "~/wizard/report";
import { diagnoseBlocked, diagnoseFailure, runFacts } from "~/wizard/runs";

export interface DiagnoseOptions {
  readonly knowledge?: WizardKnowledge;
  readonly secrets?: readonly string[];
}

const MESSAGE_LIMIT = 800;
const MISSING_CLI = /PATH|not found|ENOENT|not installed/i;
const SIGNED_OUT =
  /auth|log ?in|credential|unauthori[sz]ed|\b40[13]\b|expired/i;
const DEFAULT_TOPIC = "steps workflows agents exports";
const PRIMITIVES: readonly (readonly [RegExp, string, string])[] = [
  [
    /\b(?:every|daily|hourly|weekly|nightly|cron|each (?:morning|day|week))\b/i,
    "schedule",
    "It runs on a clock, so a `schedule` should start it.",
  ],
  [
    /\b(?:when|whenever|watch|changes?)\b/i,
    "monitor observe",
    "It reacts to a change, so a `monitor` or `observe` should start it.",
  ],
  [
    /\b(?:approv\w*|confirm|sign.?off|ask me)\b/i,
    "approval ask",
    "It needs a person's decision, so a step should pause with `run.ask.approval`.",
  ],
  [
    /\b(?:summari[sz]e|review|write|explain|triage|draft|agent)\w*/i,
    "agent provider",
    "It needs judgment, so an `agent` should do that part; agents need an enabled provider.",
  ],
  [
    /\b(?:build|test|lint|deploy|script|command)\b/i,
    "step exec",
    "Commands run without an agent in a `step` with `run.exec`.",
  ],
];

function report(
  context: WizardContext["kind"],
  title: string,
  observed: readonly WizardFact[],
  diagnosis: Diagnosis,
  guide: readonly string[] = []
): WizardReport {
  return {
    context,
    guide,
    inferred: diagnosis.inferred,
    observed,
    proposals: diagnosis.proposals,
    title,
  };
}

function configError(
  message: string,
  workspace: string | undefined,
  setup: SetupSnapshot | undefined
): WizardReport {
  const location = errorLocation(message);
  const matched = diagnoseError(message, setup);
  return report(
    "config-error",
    "Why Marbles could not load",
    [
      { label: "Load error", value: message.trim().slice(0, MESSAGE_LIMIT) },
      ...(location === undefined
        ? []
        : [{ label: "Location", value: location }]),
      ...(workspace === undefined
        ? []
        : [{ label: "Workspace", value: workspace }]),
    ],
    matched.inferred.length > 0
      ? matched
      : {
          inferred: ["The Wizard does not recognize this error."],
          proposals: [
            manual("load:check", "Reproduce the error", [
              "Run `marbles list` in the workspace to load it and print the full error.",
            ]),
          ],
        }
  );
}

function providerUnavailable(
  setup: SetupSnapshot,
  provider = "The provider",
  reason = ""
): WizardReport {
  let finding = `${provider} cannot be used right now${reason ? `: ${reason}` : "."}`;
  let steps = ["Check the provider in `marbles setup providers`."];
  if (MISSING_CLI.test(reason)) {
    finding = `${provider}'s CLI is not installed or not on PATH.`;
    steps = [
      `Install ${provider}'s CLI and make sure it is on PATH.`,
      ...steps,
    ];
  } else if (SIGNED_OUT.test(reason)) {
    finding = `${provider} is installed but not signed in.`;
    steps = [`Sign in to ${provider} in its own CLI, then try again.`];
  }
  return report(
    "provider-unavailable",
    `${provider} is unavailable`,
    [
      { label: "Provider", value: provider },
      ...(reason ? [{ label: "Reason", value: reason }] : []),
      ...setup.providers.unavailable.map((entry) => ({
        label: `${entry.label} unavailable`,
        value: entry.reason,
      })),
    ],
    {
      inferred: [finding],
      proposals: [
        ...enableDetected("providers:enable", setup),
        openSetup("providers:setup", "providers", "Review providers"),
        manual("provider:fix", `Make ${provider} available`, steps),
      ],
    }
  );
}

function knowledgeFact(knowledge: WizardKnowledge): WizardFact {
  return {
    label: "Knowledge",
    value:
      knowledge.origin === "bundled"
        ? `bundled Marbles docs (${String(knowledge.documents.length)} files)`
        : "built-in summary (the docs are not bundled in this install)",
  };
}

function compose(goal: string, knowledge: WizardKnowledge): WizardReport {
  const hits = PRIMITIVES.filter(([pattern]) => pattern.test(goal));
  return report(
    "compose",
    "Compose a workflow",
    [{ label: "Goal", value: goal }, knowledgeFact(knowledge)],
    {
      inferred:
        hits.length > 0
          ? hits.map(([, , finding]) => finding)
          : [
              "Start with one exported `step`; add a `workflow` once there are several.",
            ],
      proposals: [
        manual("compose:write", "Write it under .foundry/marbles/", [
          "Create a file in `.foundry/marbles/` and export each declaration.",
          "Run `marbles list` to check that it loads.",
        ]),
      ],
    },
    excerpt(knowledge, hits.map(([, words]) => words).join(" ") || "step")
  );
}

function askAgent(found: WizardReport, request: string): WizardProposal {
  const evidence = [
    `Context: ${found.context}`,
    "Observed:",
    ...found.observed.map((fact) => `- ${fact.label}: ${fact.value}`),
    "Deterministic diagnosis (inferred):",
    ...found.inferred.map((finding) => `- ${finding}`),
  ].join("\n");
  return {
    action: { evidence, kind: "ask-agent", request },
    explanation:
      "Sends the observed facts and diagnosis above, with secrets redacted, to an agent on your enabled provider. It spends tokens. The agent runs read-only: it cannot edit files or run commands, and its answer comes back here as a suggestion, not as an action.",
    id: "agent:ask",
    title: "Ask an agent for a second opinion",
  };
}

function deterministic(
  context: WizardContext,
  knowledge: WizardKnowledge
): WizardReport {
  switch (context.kind) {
    case "onboarding":
      return onboardingReport(context.setup);
    case "config-error":
      return configError(context.message, context.workspace, context.setup);
    case "provider-unavailable":
      return providerUnavailable(
        context.setup,
        context.provider,
        context.reason
      );
    case "run-failure":
      return report(
        "run-failure",
        `Why \`${context.run.name}\` did not finish`,
        runFacts(context.run),
        diagnoseFailure(context.run, context.setup)
      );
    case "run-blocked":
      return report(
        "run-blocked",
        `What \`${context.run.name}\` is waiting for`,
        runFacts(context.run),
        diagnoseBlocked(context.run)
      );
    case "help":
      return report(
        "help",
        context.topic === undefined ? "Marbles help" : `Help: ${context.topic}`,
        [
          ...(context.topic === undefined
            ? []
            : [{ label: "Question", value: context.topic }]),
          knowledgeFact(knowledge),
        ],
        { inferred: [], proposals: [] },
        excerpt(knowledge, context.topic ?? DEFAULT_TOPIC)
      );
    default:
      return compose(context.goal, knowledge);
  }
}

const AGENT_REQUESTS: Partial<Record<WizardContext["kind"], string>> = {
  compose:
    "Propose a Marbles workflow for this goal as TypeScript the operator can review. Do not write files.",
  "config-error":
    "Explain why this Marbles workspace fails to load and propose the smallest fix. Do not change any files.",
  help: "Answer this question about Marbles using its documentation.",
  "provider-unavailable":
    "Explain why this provider is unavailable and how the operator can fix it. Do not change anything.",
  "run-blocked":
    "Explain what this Marbles run is waiting for and what the operator should do next. Do not change anything.",
  "run-failure":
    "Explain why this Marbles run failed and propose the next action. Do not change anything or retry the run.",
};

export function diagnose(
  context: WizardContext,
  options: DiagnoseOptions = {}
): WizardReport {
  const clean = sanitizeValue(context, options.secrets ?? []);
  const found = deterministic(clean, options.knowledge ?? FALLBACK_KNOWLEDGE);
  const request = AGENT_REQUESTS[clean.kind];
  return request === undefined
    ? found
    : { ...found, proposals: [...found.proposals, askAgent(found, request)] };
}
