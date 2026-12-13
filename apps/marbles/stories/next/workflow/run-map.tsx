import { useCallback } from "react";
import { Button, ink } from "../control/ink";
import { Pick, Rule } from "../control-room/parts";
import { type DocsRun, review, type StepRow, verify } from "./docs-refresh";

function clock(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function scale(total: number, width: number) {
  const ticks = width < 25 ? 1 : 3;
  let label = "0:00";
  for (let i = 1; i <= ticks; i += 1) {
    label =
      label.padEnd(Math.round(((width - 4) * i) / ticks)) +
      clock((total * i) / ticks);
  }
  return label;
}

function Duration({
  step,
  total,
  width,
}: {
  step: StepRow;
  total: number;
  width: number;
}) {
  const cell = (seconds: number) => Math.round((width * seconds) / total);
  const left = Math.min(width - 1, cell(step.start));
  const span =
    step.phase === "blocked" ? 0 : Math.max(1, cell(step.end) - left);
  const waiting = step.phase === "waiting" || step.phase === "held";
  const live = step.phase === "running";
  const bars =
    "━".repeat(Math.max(0, span - (live ? 1 : 0))) + (live ? "▏" : "");
  const idle = Math.max(0, width - left - bars.length);
  return (
    <text fg={step.color} width={width} wrapMode="none">
      {" ".repeat(left)}
      {bars}
      <span fg={waiting ? step.color : ink.rule}>
        {waiting ? "┆".repeat(idle) : ""}
      </span>
    </text>
  );
}

function Branch({ index, step }: { index: number; step: StepRow }) {
  const nested = index === verify || index === review;
  return (
    <text fg={ink.rule} width={5} wrapMode="none">
      {nested ? "│  " : ""}
      <span fg={step.color}>{step.mark}</span>
    </text>
  );
}

const joins = ["│", "├──╮", "│  │", "├──╯"];
function MapRow({
  step,
  index,
  chosen,
  open,
  wide,
  span,
  total,
  spaced,
}: {
  step: StepRow;
  index: number;
  chosen: boolean;
  open: (i: number) => void;
  wide: boolean;
  span: number;
  total: number;
  spaced: boolean;
}) {
  const enter = useCallback(() => open(index), [index, open]);
  const duration = step.end - step.start;
  const empty = step.phase === "running" ? "Now" : "—";
  return (
    <box flexShrink={0}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: Arrow keys select a row and Enter opens it. */}
      <box
        backgroundColor={chosen ? ink.row : undefined}
        flexDirection="row"
        height={1}
        id={`docs-step-${index}`}
        onMouseDown={enter}
      >
        <text fg={step.color}>{chosen ? "› " : "  "}</text>
        <Branch index={index} step={step} />
        <text fg={chosen ? step.color : ink.paper} width={15} wrapMode="none">
          {chosen ? <strong>{step.name}</strong> : step.name}
        </text>
        {wide && (
          <text fg={step.color} width={13}>
            {step.agent}
          </text>
        )}
        <Duration step={step} total={total} width={span} />
        <text fg={step.color}>
          {(duration ? clock(duration) : empty).padStart(6)}
        </text>
      </box>
      {index < 4 && (spaced || index === 1 || index === review) && (
        <text fg={ink.rule}>
          {"  "}
          {joins[index]}
        </text>
      )}
    </box>
  );
}
function summaryFor(run: DocsRun) {
  if (run.past) {
    return { color: ink.result, label: "✓ Complete" };
  }
  if (run.declined) {
    return { color: ink.failure, label: "× Declined" };
  }
  if (run.held) {
    return { color: ink.answered, label: "◇ On hold" };
  }
  if (!run.approved) {
    return { color: ink.ask, label: "◆ 1 approval" };
  }
  return { color: ink.live, label: run.ready ? "◉ Publishing" : "◉ Verifying" };
}

function dependencies(run: DocsRun) {
  if (run.declined) {
    return "× Push blocked by the declined review.";
  }
  if (run.past) {
    return "✓ Both checks passed before the push.";
  }
  return run.ready
    ? "◉ Both checks cleared. Push is running."
    : `○ Push needs ${run.remaining}.`;
}

export function RunMap({
  run,
  index,
  open,
  width,
  height,
  switchRun,
}: {
  run: DocsRun;
  index: number;
  open: (i: number) => void;
  width: number;
  height: number;
  switchRun: () => void;
}) {
  const wide = width >= 60;
  const span = Math.max(1, width - (wide ? 41 : 28));
  const selected = run.rows[index] ?? run.rows[verify];
  const enter = useCallback(() => open(index), [open, index]);
  const roomy = height >= (width < 48 ? 25 : 22);
  const tall = height >= (width < 48 ? 29 : 26);
  const summary = summaryFor(run);
  return (
    <box flexShrink={0}>
      <box
        flexDirection="row"
        flexShrink={0}
        flexWrap="wrap"
        justifyContent="space-between"
      >
        <box columnGap={1} flexDirection="row">
          <text fg={ink.paper}>
            <strong>Docs Refresh</strong>
          </text>
          <Button color={ink.result} label={` ${run.id} ⇄ `} run={switchRun} />
        </box>
        <text fg={summary.color}>{summary.label}</text>
      </box>
      {height >= 16 && width >= 35 && (
        <text fg={ink.muted} marginTop={tall ? 1 : 0}>
          Update the CLI reference · docs/cli
        </text>
      )}
      <box flexShrink={0} marginTop={roomy ? 1 : 0}>
        <text fg={ink.muted} wrapMode="none">
          {"  Step".padEnd(22)}
          {wide ? "Agent".padEnd(13) : ""}
          {span >= 9 ? scale(run.total, span) : " ".repeat(span)}
          {"  Time"}
        </text>
        {run.rows.map((step, i) => (
          <MapRow
            chosen={index === i}
            index={i}
            key={step.name}
            open={open}
            spaced={roomy}
            span={span}
            step={step}
            total={run.total}
            wide={wide}
          />
        ))}
      </box>
      <box
        columnGap={1}
        flexDirection="row"
        flexShrink={0}
        flexWrap="wrap"
        marginTop={roomy ? 1 : 0}
      >
        <text fg={ink.muted}>{dependencies(run)}</text>
        {!(run.approved || run.declined) && (
          <Pick
            color={ink.ask}
            index={review}
            label="Review diff →"
            select={open}
          />
        )}
      </box>
      <Rule width={width} />
      <box
        flexDirection="row"
        flexShrink={0}
        flexWrap="wrap"
        justifyContent="space-between"
        marginTop={tall ? 1 : 0}
      >
        <text fg={selected.color}>
          <strong>
            {selected.mark} {selected.name}
          </strong>
          <span fg={ink.muted}> · {selected.agent}</span>
        </text>
        <Button color={ink.result} label="Open step ↵" run={enter} />
      </box>
      <text fg={ink.paper} marginTop={tall ? 1 : 0}>
        {selected.detail}
      </text>
    </box>
  );
}
