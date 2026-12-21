import type { SetupSnapshot } from "~/setup/types";
import type { WizardRun } from "~/wizard/context";
import { type Diagnosis, diagnoseError } from "~/wizard/errors";
import { manual } from "~/wizard/proposals";
import type { WizardFact, WizardProposal } from "~/wizard/report";

const RECENT_PROBLEMS = 5;
const SHORT_ID = 8;

export function runFacts(run: WizardRun): readonly WizardFact[] {
  const problems = run.logs
    .filter((entry) => entry.level === "error" || entry.level === "warn")
    .slice(-RECENT_PROBLEMS);
  return [
    { label: "Run", value: `${run.name} · ${run.id.slice(0, SHORT_ID)}` },
    { label: "Status", value: run.status },
    ...(run.attention === undefined
      ? []
      : [{ label: "Waiting for", value: run.attention }]),
    ...(run.failedStep === undefined
      ? []
      : [{ label: "Failed step", value: run.failedStep.name }]),
    ...(run.failedStep?.error === undefined
      ? []
      : [{ label: "Step error", value: run.failedStep.error }]),
    ...(run.error === undefined || run.error === run.failedStep?.error
      ? []
      : [{ label: "Run error", value: run.error }]),
    ...problems.map((entry) => ({
      label: `Log ${entry.level}`,
      value: entry.message,
    })),
  ];
}

function rerun(run: WizardRun): WizardProposal {
  return {
    action: { kind: "run", name: run.name },
    explanation: `Starts one new run of \`${run.name}\`. Marbles never retries a failed run on its own: fix the cause first, because a step may already have written files, committed, or called a service.`,
    id: "run:again",
    title: `Run \`${run.name}\` again`,
  };
}

export function diagnoseFailure(
  run: WizardRun,
  setup: SetupSnapshot | undefined
): Diagnosis {
  if (run.status === "cancelled") {
    return {
      inferred: [
        "The run was cancelled, not failed: an operator or its parent run stopped it.",
      ],
      proposals: [rerun(run)],
    };
  }
  const evidence = [
    run.failedStep?.error,
    run.error,
    ...run.logs.map((entry) => entry.message),
  ]
    .filter((text) => text !== undefined)
    .join("\n");
  const matched = diagnoseError(evidence, setup);
  const where =
    run.failedStep === undefined ? "" : ` in step "${run.failedStep.name}"`;
  return {
    inferred:
      matched.inferred.length > 0
        ? matched.inferred
        : [
            `The run failed${where}; the Wizard does not recognize the error, so start from the step error above.`,
          ],
    proposals: [...matched.proposals, rerun(run)],
  };
}

export function diagnoseBlocked(run: WizardRun): Diagnosis {
  if (run.attention === "approval" || run.attention === "question") {
    const what = run.attention === "approval" ? "your approval" : "your answer";
    return {
      inferred: [`The run is waiting for ${what}; nothing is broken.`],
      proposals: [
        manual("feed:answer", "Answer it in Activity", [
          `Open Activity (Shift+F), or press i on the run, and reply to the ${run.attention} from \`${run.name}\`.`,
        ]),
      ],
    };
  }
  switch (run.status) {
    case "queued":
      return {
        inferred: [
          "The run waits for a free place in its pool; other runs hold every place.",
        ],
        proposals: [
          manual("pool:raise", "Free a place in the pool", [
            "Raise the pool's limit in `defineConfig({ pools })`, or cancel a run that holds a place.",
          ]),
        ],
      };
    case "paused":
      return {
        inferred: ["The run is paused; it continues once it is resumed."],
        proposals: [
          manual("run:resume", "Resume the run", [
            "Select the run and resume its paused step from the run controls.",
          ]),
        ],
      };
    case "suspended":
      return {
        inferred: ["The run is suspended until something resolves it."],
        proposals: [],
      };
    default:
      return {
        inferred: [`The run is ${run.status}; nothing is blocking it.`],
        proposals: [],
      };
  }
}
