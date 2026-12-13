import { type ReactNode, useCallback } from "react";
import { Button, ink } from "../ops/ink";
import { measures, type Trial } from "./trials";

const events: Record<string, [string, string]> = {
  "?": ["Question", ink.answered],
  "·": ["Clean", ink.live],
  "×": ["Wrong result", ink.failure],
  "↻": ["Revision", "#ffae79"],
  "◆": ["Approval", ink.ask],
};

function Title({ name, meta }: { name: string; meta?: string }) {
  return (
    <box
      flexDirection="row"
      flexShrink={0}
      flexWrap="wrap"
      justifyContent="space-between"
    >
      <text fg={ink.paper}>
        <strong>{name}</strong>
      </text>
      {meta && <text fg={ink.muted}>{meta}</text>}
    </box>
  );
}

function Rule({ width }: { width: number }) {
  return (
    <text fg={ink.rule} flexShrink={0} wrapMode="none">
      {"─".repeat(Math.max(0, width))}
    </text>
  );
}

function Note({
  children,
  color = ink.result,
}: {
  children: ReactNode;
  color?: string;
}) {
  return (
    <box
      backgroundColor="#18212e"
      border={["left"]}
      borderColor={color}
      flexShrink={0}
      paddingX={1}
    >
      {children}
    </box>
  );
}

function Pick({
  index,
  select,
  label,
  color,
  active,
}: {
  index: number;
  select: (index: number) => void;
  label: string;
  color: string;
  active?: boolean;
}) {
  const choose = useCallback(() => select(index), [select, index]);
  return <Button active={active} color={color} label={label} run={choose} />;
}

function Choices({
  names,
  index,
  select,
}: {
  names: readonly string[];
  index: number;
  select: (index: number) => void;
}) {
  return (
    <box columnGap={1} flexDirection="row" flexShrink={0} flexWrap="wrap">
      {names.map((name, i) => (
        <Pick
          active={i === index}
          color={i === index ? ink.live : ink.next}
          index={i}
          key={name}
          label={` ${name} `}
          select={select}
        />
      ))}
    </box>
  );
}

function Cases({
  path,
  name,
  step,
  samples,
}: {
  path: string;
  name: string;
  step: number;
  samples: readonly string[];
}) {
  return (
    <text fg={ink.next}>
      {name.padEnd(11)}
      {[...path].map((s, i) => (
        <span fg={events[s]?.[1] ?? ink.next} key={`${name}-${samples[i]}`}>
          {` ${s === "·" ? "●" : s}`.padEnd(step)}
        </span>
      ))}
    </text>
  );
}

interface LabProps {
  caseIndex: number;
  experiments: readonly Trial[];
  index: number;
  select: (index: number) => void;
  width: number;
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
  const baseline = measures(trial.baseline);
  const candidate = measures(trial.candidate);
  const failed = trial.candidate.includes("×");
  const color = failed ? ink.failure : ink.live;
  const before = trial.baseline[caseIndex] ?? "·";
  const after = trial.candidate[caseIndex] ?? "·";
  return (
    <box flexDirection="column" flexShrink={0} gap={1}>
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
      <box flexDirection="column" flexShrink={0}>
        <text fg={ink.muted}>
          {"           "}
          {trial.samples.map((_, i) => ` ${i + 1}`.padEnd(step)).join("")}
        </text>
        <Cases
          name="Current"
          path={trial.baseline}
          samples={trial.samples}
          step={step}
        />
        <Cases
          name="Candidate"
          path={trial.candidate}
          samples={trial.samples}
          step={step}
        />
        <text fg={ink.result}>{" ".repeat(12 + caseIndex * step)}▲</text>
        <text fg={ink.paper}>
          {trial.samples[caseIndex]} · {events[before]?.[0]} →{" "}
          {events[after]?.[0]}
        </text>
      </box>
      <Rule width={width} />
      <box flexDirection="column" flexShrink={0}>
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
