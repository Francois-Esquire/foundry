import { ink } from "../control/ink";

import { Choices, Note, Rule, type Selection, Title } from "./parts";
import { measures, type Trial } from "./trials";

const events: Record<string, [string, string]> = {
  "?": ["Question", ink.answered],
  "·": ["Clean", ink.live],
  "×": ["Wrong result", ink.failure],
  "↻": ["Revision", "#ffae79"],
  "◆": ["Approval", ink.ask],
};
function Cases({
  path,
  name,
  step,
}: {
  path: string;
  name: string;
  step: number;
}) {
  return (
    <text fg={ink.next}>
      {name.padEnd(11)}
      {[...path].map((s, i) => (
        <span fg={events[s]?.[1] ?? ink.next} key={`${name}-${i}`}>
          {` ${s === "·" ? "●" : s}`.padEnd(step)}
        </span>
      ))}
    </text>
  );
}
interface LabProps extends Selection {
  caseIndex: number;
  experiments: Trial[];
}
export function Lab({
  experiments,
  index,
  caseIndex,
  select,
  width,
}: LabProps) {
  const trial = experiments[index] ?? experiments[0];
  if (!trial) {
    return <text fg={ink.muted}>No saved experiments in this workspace.</text>;
  }
  const step = Math.max(2, Math.min(4, Math.floor((width - 11) / 6)));
  const baseline = measures(trial.baseline),
    candidate = measures(trial.candidate);
  const failed = trial.candidate.includes("×");
  const color = failed ? ink.failure : ink.live;
  const before = trial.baseline[caseIndex] ?? "·",
    after = trial.candidate[caseIndex] ?? "·";
  return (
    <box flexShrink={0} gap={1}>
      <Title meta="Replay  /  6 saved cases" name="Workflow experiments" />
      <Choices
        index={index}
        names={experiments.map((e) => e.name)}
        select={select}
      />
      <Note color={ink.answered}>
        <text fg={ink.paper}>{trial.signal}</text>
        <text fg={ink.next}>→ {trial.change}</text>
      </Note>
      <box flexShrink={0}>
        <text fg={ink.muted}>
          {"           "}
          {trial.samples.map((_, i) => ` ${i + 1}`.padEnd(step)).join("")}
        </text>
        <Cases name="Current" path={trial.baseline} step={step} />
        <Cases name="Candidate" path={trial.candidate} step={step} />
        <text fg={ink.result}>{" ".repeat(12 + caseIndex * step)}▲</text>
        <text fg={ink.paper}>
          {trial.samples[caseIndex]} · {events[before]?.[0]} →{" "}
          {events[after]?.[0]}
        </text>
      </box>
      <Rule width={width} />
      <box flexShrink={0}>
        <text fg={ink.muted}>
          {"Measure".padEnd(16)}
          {"Now".padStart(7)}
          {"Trial".padStart(9)}
        </text>
        {[
          "No human input",
          "Correct results",
          "Revisions",
          "Human decisions",
        ].map((label, i) => {
          const format = (arr: number[]) =>
            String(arr[i]) + (i < 2 ? "/6" : "");
          return (
            <text fg={ink.next} key={label}>
              {label.padEnd(16)}
              {format(baseline).padStart(7)}
              <span fg={i === 1 && failed ? ink.failure : ink.paper}>
                {format(candidate).padStart(9)}
              </span>
            </text>
          );
        })}
      </box>
      <Note color={color}>
        <text fg={color}>
          <strong>
            {failed ? "Keep current policy" : "Ready for shadow testing"}
          </strong>
        </text>
        <text fg={ink.paper}>{trial.reason}</text>
        <text fg={ink.next}>{trial.guard}</text>
      </Note>
      <text fg={ink.muted}>
        Simulated replays. No changes to live workflows.
      </text>
    </box>
  );
}
