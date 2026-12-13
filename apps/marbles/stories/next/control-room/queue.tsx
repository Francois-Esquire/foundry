import { ink } from "../control/ink";
import { routes } from "../control/ledger";
import { clock } from "../control/scenario";
import { colors, Note, Pick, type Selection, Title } from "./parts";
import { hosts, phases, type Work } from "./work";

interface QueueProps extends Selection {
  small?: boolean;
  time?: boolean;
  work: Work[];
}
function Lane({ row, width }: { row: Work; width: number }) {
  const size = Math.max(8, width);
  const cell = (t: number) => Math.round(((t - 15) * (size - 1)) / 30);
  const start = cell(row.start),
    end = cell(row.end ?? 30),
    now = cell(30);
  const mark = row.state === "Scheduled" ? "┄" : "━";
  return (
    <text fg={colors[row.project]} wrapMode="none">
      {Array.from({ length: size }, (_, i) => {
        if (i === now) {
          return row.end ? "│" : phases[row.state].mark;
        }
        if (i === start) {
          return row.end ? "◷" : "╭";
        }
        if (i === end) {
          return "╴";
        }
        return i > start && i < end ? mark : " ";
      }).join("")}
    </text>
  );
}
function JobPath({ row }: { row: Work }) {
  const pending = row.state === "Scheduled" || row.state === "Queued";
  return (
    <text fg={ink.rule}>
      {row.jobs.map((job, i) => (
        <span
          fg={i <= row.step && !pending ? colors[row.project] : ink.muted}
          key={job}
        >
          {i === row.step ? phases[row.state].mark : ""}
          {job}
          {i < row.jobs.length - 1 ? " ─ " : ""}
        </span>
      ))}
    </text>
  );
}
export function Queue({ index, width, select, work, small, time }: QueueProps) {
  const chosen = work[index] ?? work[0];
  if (!chosen) {
    return <text fg={ink.muted}>Queue empty</text>;
  }
  const span = width < 43 ? width : width - 21;
  const status = (state: Work["state"]) =>
    work.filter((row) => row.state === state).length;
  return (
    <box flexShrink={0}>
      <Title
        meta={
          time
            ? "Now 14:30"
            : `${status("Running")} active · ${status("Waiting")} waiting`
        }
        name={time ? "Work horizon" : "Work"}
      />
      {time ? (
        <text
          fg={ink.muted}
        >{`${" ".repeat(width < 43 ? 0 : 21)}14:15${"14:30".padStart(Math.floor(span / 2) - 2)}${"14:45".padStart(Math.ceil(span / 2) - 3)}`}</text>
      ) : (
        <text fg={ink.muted}>
          {small || width < 55
            ? "Task                 Current job"
            : "Task                 Current job · agent"}
        </text>
      )}
      {work.map((row, i) => {
        const phase = phases[row.state];
        const label =
          row.state === "Scheduled"
            ? clock(row.start)
            : (row.currentJob ?? row.jobs[row.step]);
        return (
          <box
            backgroundColor={!small && index === i ? ink.row : undefined}
            flexDirection="row"
            flexShrink={0}
            flexWrap="wrap"
            key={row.task}
          >
            <Pick
              color={colors[row.project]}
              index={i}
              label={`${!small && index === i ? "›" : " "} ${row.task.padEnd(19)}`}
              select={select}
            />
            {time ? (
              <Lane row={row} width={span} />
            ) : (
              <text fg={phase.color}>
                {phase.mark} {label}
                {!small && width >= 55 && (
                  <span fg={ink.next}>{`  ·  ${row.agent}`}</span>
                )}
              </text>
            )}
          </box>
        );
      })}
      {!small && (
        <box flexShrink={0} gap={1} marginTop={1}>
          <text fg={ink.muted}>
            ◉ active ◆ waiting ○ queued ◷ scheduled{time ? "   ┄ forecast" : ""}
          </text>
          <Note color={colors[chosen.project]}>
            <text fg={ink.paper}>
              <strong>{chosen.task}</strong> / {chosen.workflow} · {chosen.run}
            </text>
            <JobPath row={chosen} />
            <text fg={ink.next}>{chosen.detail}</text>
            <text fg={ink.muted}>
              {chosen.project} · {hosts[chosen.project].pool} · {chosen.agent} /{" "}
              {routes[chosen.agent][1]}
            </text>
          </Note>
        </box>
      )}
    </box>
  );
}
