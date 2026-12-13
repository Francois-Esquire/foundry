import { ink } from "../control/ink";
import {
  type Entry,
  money,
  type Project,
  percent,
  rank,
  total,
} from "../control/ledger";
import { meter } from "../control/sheet";
import { colors, Note, Pick, type Selection, Title } from "./parts";
import type { Report } from "./projects";

function slices(rows: Report[]) {
  return rows.flatMap((row) =>
    rank(row.rows, "Task").map((item) => ({
      name: item.name,
      project: row.project,
      revision: total(item.items.filter((value) => value.rework)),
      rows: item.items,
      spend: item.cents,
      task: item.items[0]?.task,
    }))
  );
}
export function bandData(rows: Report[]) {
  const items = slices(rows);
  const spend = items.reduce((sum, item) => sum + item.spend, 0);
  return { items, spend };
}
interface Segment {
  cells: number;
  fill: string;
  key: string;
  project: Project;
}
function segments(
  model: ReturnType<typeof bandData>,
  width: number
): Segment[] {
  let end = 0;
  let value = 0;
  return model.items.map((item, i) => {
    value += item.spend;
    const next = Math.round((value * width) / Math.max(1, model.spend));
    const cells = next - end;
    end = next;
    const revised = Math.round((cells * item.revision) / item.spend);
    let unit = "░";
    if (item.task) {
      unit = item.task.status === "Delivered" ? "█" : "▀";
    }
    return {
      cells,
      fill: unit.repeat(cells - revised) + "▒".repeat(revised),
      key: String.fromCharCode(65 + i),
      project: item.project,
    };
  });
}
function AgentSpend({ rows, width }: { rows: Entry[]; width: number }) {
  const size = Math.max(4, width - 30);
  return (
    <box flexShrink={0}>
      {rank(rows, "Agent").map((item) => (
        <box flexDirection="row" flexWrap="wrap" key={item.name}>
          <text fg={ink.next}>{item.name.padEnd(12)}</text>
          <text>{meter(item.cents, total(rows), size, ink.result)}</text>
          <text fg={ink.paper}>
            {money(item.cents).padStart(9)}
            {`${item.items.reduce((sum, v) => sum + v.minutes, 0)}m`.padStart(
              6
            )}
          </text>
        </box>
      ))}
    </box>
  );
}
export function Band({
  model,
  index,
  select,
  width,
}: Selection & { model: ReturnType<typeof bandData> }) {
  const item = model.items[index];
  if (!item) {
    return null;
  }
  const scale = Math.max(1, width);
  const parts = segments(model, scale);
  const color = colors[item.project];
  const selected = parts[index]?.key;
  return (
    <box flexShrink={0} gap={1}>
      <Title meta={`30 days  /  ${money(model.spend)}`} name="Task spend" />
      <box flexShrink={0}>
        <text wrapMode="none">
          {parts.map((p) => (
            <span fg={colors[p.project]} key={p.key}>
              {p.cells ? p.key.padEnd(p.cells, "─") : ""}
            </span>
          ))}
        </text>
        <text wrapMode="none">
          {parts.map((p) => (
            <span fg={colors[p.project]} key={p.key}>
              {p.fill}
            </span>
          ))}
        </text>
        <text wrapMode="none">
          {parts.map((p, i) => (
            <span fg={colors[p.project]} key={p.key}>
              {p.cells && index === i
                ? "▲".padEnd(p.cells, "━")
                : " ".repeat(p.cells)}
            </span>
          ))}
        </text>
        <text fg={ink.next}>█ delivered ▒ revision ▀ open ░ outside tasks</text>
      </box>
      <Note color={color}>
        <text fg={color}>
          <strong>
            {selected} · {item.name}
          </strong>{" "}
          / {item.project}
        </text>
        <text fg={ink.paper}>
          {money(item.spend)} · {percent(item.spend, model.spend)} of spend ·{" "}
          {money(item.revision)} revisions
        </text>
        <text fg={ink.next}>
          {item.task?.result ?? "Direct research charge without a task."}
        </text>
      </Note>
      <AgentSpend rows={item.rows} width={width} />
      <Title meta="Width represents cost" name="Select a segment" />
      <box columnGap={2} flexDirection="row" flexShrink={0} flexWrap="wrap">
        {model.items.map((part, i) => (
          <Pick
            active={index === i}
            color={colors[part.project]}
            index={i}
            key={part.name}
            label={` ${parts[i]?.key} ${part.name.padEnd(17)} ${money(part.spend).padStart(7)} `}
            select={select}
          />
        ))}
      </box>
    </box>
  );
}
