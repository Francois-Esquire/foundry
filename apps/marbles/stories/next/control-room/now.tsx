import { useCallback } from "react";
import { Button, ink } from "../control/ink";
import { clock, NOW } from "../control/scenario";
import type { Open } from "./dashboard";
import { colors, Pick, Title } from "./parts";
import { phases, type Work } from "./work";

function stepMark(index: number, active: number) {
  if (index === active) {
    return "◉";
  }
  return index < active ? "●" : "○";
}
function Running({
  row,
  width,
  global,
}: {
  row: Work;
  width: number;
  global: boolean;
}) {
  const current = row.currentJob ?? row.jobs[row.step];
  return (
    <box flexShrink={0}>
      <text fg={ink.next}>
        {global ? `${row.project} · ` : ""}
        {row.agent} · {NOW - row.start}m
      </text>
      <text fg={ink.rule}>
        {row.jobs.map((job, i) => (
          <span fg={i <= row.step ? ink.live : ink.rule} key={job}>
            {stepMark(i, row.step)}
            {i === row.jobs.length - 1 ? "" : "──"}
          </span>
        ))}
        <span fg={ink.paper}>
          {"  "}
          {current}
        </span>
      </text>
      {width >= 36 && !global && <text fg={ink.muted}>{row.detail}</text>}
    </box>
  );
}

export function Now({
  work,
  width,
  open,
  global,
  height,
}: {
  work: Work[];
  width: number;
  open: Open;
  global: boolean;
  height: number;
}) {
  const inspect = useCallback((index: number) => open("q", index), [open]);
  const time = useCallback(() => open("t"), [open]);
  const active = work.filter((row) => row.state === "Running");
  const rest = work.filter((row) => row.state !== "Running");
  const states = ["Waiting", "Queued", "Scheduled"] as const;
  const groups = states
    .map((state) => ({
      rows: rest.filter((row) => row.state === state),
      state,
    }))
    .filter((group) => group.rows.length > 0);
  const totalRows = 3 + rest.length + groups.length * 2;
  const runningRows = active.length * (global || width < 36 ? 4 : 5);
  const roomy = height >= totalRows + runningRows;
  const spacious = height >= totalRows + runningRows + groups.length * 2 + 1;
  return (
    <scrollbox
      contentOptions={{ paddingRight: 1 }}
      flexGrow={1}
      minHeight={0}
      scrollX={false}
      verticalScrollbarOptions={{
        showArrows: false,
        trackOptions: { backgroundColor: ink.base, foregroundColor: ink.rule },
      }}
      wrapperOptions={{ flexBasis: 0 }}
    >
      <Title meta={clock(NOW)} name="In progress" />
      {active.length === 0 && (
        <text fg={ink.muted} marginTop={1}>
          No active runs
        </text>
      )}
      {active.map((row) => (
        <box flexShrink={0} key={row.run} marginTop={1}>
          <Pick
            color={colors[row.project]}
            index={work.indexOf(row)}
            label={row.task}
            select={inspect}
          />
          {roomy ? (
            <Running global={global} row={row} width={width} />
          ) : (
            <text fg={ink.next}>
              <span fg={ink.live}>◉ </span>
              {row.currentJob ?? row.jobs[row.step]} · {NOW - row.start}m
            </text>
          )}
        </box>
      ))}
      {groups.map(({ state, rows }) => (
        <box flexShrink={0} key={state} marginTop={spacious ? 2 : 1}>
          <text fg={ink.paper} marginBottom={spacious ? 1 : 0}>
            <strong>{state === "Scheduled" ? "Up next" : state}</strong>
          </text>
          {rows.map((row) => (
            <box
              columnGap={1}
              flexDirection="row"
              flexShrink={0}
              flexWrap="wrap"
              justifyContent="space-between"
              key={row.task}
            >
              <Pick
                color={global ? colors[row.project] : ink.next}
                index={work.indexOf(row)}
                label={row.task}
                select={inspect}
              />
              <text fg={phases[state].color}>
                {phases[state].mark}{" "}
                {state === "Scheduled"
                  ? clock(row.start)
                  : (row.currentJob ?? row.jobs[row.step])}
              </text>
            </box>
          ))}
        </box>
      ))}
      <box flexShrink={0} marginTop={spacious ? 2 : 1}>
        <Button color={ink.muted} label="View horizon →" run={time} />
      </box>
    </scrollbox>
  );
}
