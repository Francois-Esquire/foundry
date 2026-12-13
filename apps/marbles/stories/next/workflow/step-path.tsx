import { Button, ink } from "../control/ink";
import { Pick } from "../control-room/parts";
import {
  type DocsRun,
  push,
  review,
  type StepRow,
  verify,
} from "./docs-refresh";

export function StepPath({
  index,
  run,
  open,
  back,
  width,
  compact,
}: {
  index: number;
  run: DocsRun;
  open: (index: number) => void;
  back: () => void;
  width: number;
  compact: boolean;
}) {
  const current = run.rows[index] ?? run.rows[verify];
  const node = (row: StepRow, i: number) => (
    <Pick
      active={index === i}
      color={row.color}
      index={i}
      label={width < 35 && i !== index ? row.mark : `${row.mark} ${row.short}`}
      select={open}
    />
  );
  const line = "─".repeat(Math.max(1, Math.floor((width - 31) / 3)));
  return (
    <box flexShrink={0}>
      <box columnGap={1} flexDirection="row" flexShrink={0} flexWrap="wrap">
        <Button
          color={ink.result}
          label={width < 45 ? `‹ ${run.id}` : `‹ Docs Refresh · ${run.id}`}
          run={back}
        />
        <text fg={ink.paper}>
          / <strong>{current.name}</strong>
        </text>
      </box>
      {!compact && (
        <box alignItems="center" flexDirection="row" flexShrink={0} marginY={1}>
          {node(run.rows[0], 0)}
          <text fg={ink.rule}>{line}</text>
          {node(run.rows[1], 1)}
          <text fg={ink.rule}>{line}</text>
          <box>
            <text fg={ink.rule}>
              ╭─{"\n"}┤{"\n"}╰─
            </text>
          </box>
          <box gap={1}>
            {node(run.rows[verify], verify)}
            {node(run.rows[review], review)}
          </box>
          <text fg={ink.rule}>
            ─╮{"\n"} ├{"\n"}─╯
          </text>
          <text fg={ink.rule}>{line}</text>
          {node(run.rows[push], push)}
        </box>
      )}
      <box flexDirection="row" flexShrink={0} justifyContent="space-between">
        <text fg={ink.paper}>
          <strong>{current.agent}</strong>
        </text>
        <text fg={current.color}>
          {current.mark} {current.label}
        </text>
      </box>
    </box>
  );
}
