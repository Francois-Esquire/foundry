import { Button, ink } from "../control/ink";
import { type Entry, money, percent, rank, total } from "../control/ledger";

import {
  Choices,
  colors,
  Note,
  Pick,
  Rule,
  type Selection,
  Title,
} from "./parts";
import { drivers, order, type Portfolio, type Report, views } from "./projects";

type Layer = "spend" | "minutes" | "count";
function Strip({
  width,
  layer,
  items,
}: {
  width: number;
  layer: Layer;
  items: Report[];
}) {
  const sum = items.reduce((n, item) => n + item[layer], 0);
  let end = 0;
  let value = 0;
  return (
    <text wrapMode="none">
      {items.map((item) => {
        value += item[layer];
        const next = Math.round((value * width) / Math.max(sum, 1));
        const n = next - end;
        end = next;
        const extra = layer === "spend" ? item.rework : 0;
        const revised = Math.round((n * extra) / Math.max(1, item.spend));
        const unit = { count: "▰", minutes: "▀", spend: "█" }[layer];
        return (
          <span fg={colors[item.project]} key={item.project}>
            {unit.repeat(n - revised)}
            {"▒".repeat(revised)}
          </span>
        );
      })}
    </text>
  );
}
export function Ribbon({
  width,
  model,
  select,
  activity = false,
  onSpend,
}: {
  width: number;
  model: Portfolio;
  activity?: boolean;
  onSpend?: () => void;
  select: (i: number) => void;
}) {
  const { reports: items, minutes, portfolio } = model;
  const tight = width < 53;
  const label = tight ? 7 : 12;
  const tail = tight ? 8 : 10;
  const size = Math.max(2, width - label - tail);
  const layers: [Layer, string, string][] = [
    ["spend", "Spend", money(portfolio.spend)],
    ["minutes", tight ? "Agents" : "Agent time", `${minutes}m`],
    ["count", tight ? "Done" : "Delivered", String(portfolio.count)],
  ];
  return (
    <box flexShrink={0}>
      {layers.map(([key, name, amount]) => (
        <box flexDirection="row" flexShrink={0} key={key}>
          {key === "spend" && onSpend ? (
            <Button
              color={ink.paper}
              label={name.padEnd(label)}
              run={onSpend}
            />
          ) : (
            <text fg={ink.next}>{name.padEnd(label)}</text>
          )}
          <Strip items={items} layer={key} width={size} />
          {key === "spend" && onSpend ? (
            <Button
              color={ink.paper}
              label={amount.padStart(tail)}
              run={onSpend}
            />
          ) : (
            <text fg={ink.paper}>{amount.padStart(tail)}</text>
          )}
        </box>
      ))}
      <box columnGap={width > 67 ? 3 : 1} flexDirection="row" flexWrap="wrap">
        {items.map((item, i) => (
          <Pick
            color={colors[item.project]}
            index={i}
            key={item.project}
            label={`■ ${item.project}`}
            select={select}
          />
        ))}
        {(!activity || width >= 58) && <text fg={ink.muted}>▒ revisions</text>}
      </box>
    </box>
  );
}
export function ProjectPanel({
  index,
  select,
  width,
  model,
}: Selection & { model: Portfolio }) {
  const { reports, portfolio } = model;
  const item = reports[index] ?? reports[0];
  if (!item) {
    return null;
  }
  const byTask = rank(item.rows, "Task");
  return (
    <box flexShrink={0} gap={1}>
      <Title meta="30 days  /  share of each total" name="Project mix" />
      <Ribbon model={model} select={select} width={width} />
      <text fg={ink.muted}>
        {money(portfolio.spend)} spent · {portfolio.mean} per delivery ·{" "}
        {money(portfolio.rework)} revisions
      </text>
      <Rule width={width} />
      <Title
        meta="█ spend   ▒ revisions   ░ available"
        name="Budget & delivery"
      />
      {reports.map((row, i) => {
        const w = Math.max(5, width - (width >= 70 ? 48 : 14));
        const spent = Math.round((w * row.spend) / row.budget);
        const rework = Math.round((w * row.rework) / row.budget);
        return (
          <box
            backgroundColor={i === index ? ink.row : undefined}
            key={row.project}
          >
            <box flexDirection="row" flexWrap="wrap">
              <Pick
                color={colors[row.project]}
                index={i}
                label={`${i === index ? "›" : " "} ${row.project.padEnd(11)}`}
                select={select}
              />
              <text fg={colors[row.project]}>
                {"█".repeat(Math.max(0, spent - rework))}
                {"▒".repeat(rework)}
                <span fg={ink.rule}>{"░".repeat(Math.max(0, w - spent))}</span>
              </text>
              <text
                fg={ink.paper}
              >{`  ${money(row.spend)} / ${money(row.budget)}  ·  ${row.count} done`}</text>
            </box>
          </box>
        );
      })}
      <Note color={colors[item.project]}>
        <text fg={colors[item.project]}>
          <strong>{item.project}</strong> {item.first}/{item.count} first pass ·{" "}
          {item.mean} per delivery · {item.minutes} agent min
        </text>
        <text fg={ink.next}>
          {money(item.open)} in progress · {money(item.direct)} outside tasks ·{" "}
          {money(item.rework)} on revisions
        </text>
        {byTask.map((row) => (
          <text fg={ink.paper} key={row.name}>
            {row.name.padEnd(20)} {money(row.cents)}
          </text>
        ))}
      </Note>
      <text fg={ink.muted}>
        Unit cost uses delivered tasks only. Spend includes estimated charges.
      </text>
    </box>
  );
}
function Composition({
  rows,
  width,
  spend,
}: {
  rows: Entry[];
  width: number;
  spend: number;
}) {
  const contributors = order
    .map((project) => ({
      project,
      value: total(rows.filter((row) => row.project === project)),
    }))
    .filter((item) => item.value > 0);
  let end = 0;
  let value = 0;
  return (
    <text>
      {contributors.map((item) => {
        value += item.value;
        const next = Math.round((width * value) / spend);
        const cells = next - end;
        end = next;
        return (
          <span fg={colors[item.project]} key={item.project}>
            {"█".repeat(cells)}
          </span>
        );
      })}
      <span fg={ink.rule}>{"░".repeat(width - end)}</span>
    </text>
  );
}
export function Pareto({
  width,
  index,
  select,
  ledger,
}: Selection & { ledger: Entry[] }) {
  const { table, spend, lead } = drivers(ledger, index);
  const bar = Math.max(6, width - 40);
  return (
    <box flexShrink={0} gap={1}>
      <Title meta="30 days  /  cumulative share" name="Cost drivers" />
      <Choices index={index} names={views} select={select} />
      <Note>
        <text fg={ink.paper}>{lead}</text>
      </Note>
      <text fg={ink.muted}>
        {"Spend".padEnd(20)}
        {width >= 46 ? "Share".padEnd(bar) : ""}
        {"    Total    Cum."}
      </text>
      {table.map((row) => (
        <box flexDirection="row" flexShrink={0} flexWrap="wrap" key={row.name}>
          <text fg={ink.paper}>{row.name.padEnd(20)}</text>
          {width >= 46 && (
            <Composition rows={row.items} spend={spend} width={bar} />
          )}
          <text fg={ink.next}>
            {money(row.cents).padStart(9)}{" "}
            <span
              fg={
                row.cumulative - row.cents < spend * 0.8 ? ink.ask : ink.muted
              }
            >
              {percent(row.cumulative, spend).padStart(7)}
            </span>
          </text>
        </box>
      ))}
      <text fg={ink.muted}>
        Gold includes the row that crosses 80% of spend.
      </text>
    </box>
  );
}

const wholeDollars = /\.00$/;
interface DeliveryProps {
  onResources: () => void;
  onSpend: () => void;
  report: Pick<
    Report,
    "tasks" | "count" | "first" | "spend" | "budget" | "minutes"
  > & { project: Report["project"] | "all" };
  sandboxes: number;
  width: number;
}

function Metric({
  label,
  value,
  open,
}: {
  label: string;
  value: string;
  open?: () => void;
}) {
  if (open) {
    return (
      <box flexShrink={0}>
        <Button color={ink.next} label={label} run={open} />
        <Button color={ink.paper} label={value} run={open} />
      </box>
    );
  }
  return (
    <box flexShrink={0}>
      <text fg={ink.next}>{label}</text>
      <text fg={ink.paper}>{value}</text>
    </box>
  );
}

export function Delivery({
  report,
  width,
  sandboxes,
  onSpend,
  onResources,
}: DeliveryProps) {
  const amount = money(report.spend);
  const limit = money(report.budget).replace(wholeDollars, "");
  const color = report.project === "all" ? ink.live : colors[report.project];
  const size = width >= 76 ? Math.min(14, width - 70) : 0;
  const fill = report.budget
    ? Math.min(size, Math.round((size * report.spend) / report.budget))
    : 0;
  return (
    <box
      flexDirection="row"
      flexShrink={0}
      height={2}
      justifyContent="space-between"
    >
      <box columnGap={2} flexDirection="row" flexShrink={0}>
        <Metric
          label={width >= 32 ? "Spend · 30d" : "Spend"}
          open={onSpend}
          value={width >= 42 ? `${amount} / ${limit}` : amount}
        />
        {size > 0 && (
          <text fg={color} marginTop={1}>
            {"━".repeat(fill)}
            <span fg={ink.rule}>{"━".repeat(size - fill)}</span>
          </text>
        )}
      </box>
      <Metric
        label={width >= 36 ? "Agent time" : "Time"}
        open={onResources}
        value={`${report.minutes} min`}
      />
      {width >= 28 && (
        <Metric
          label="Sandboxes"
          open={onResources}
          value={String(sandboxes)}
        />
      )}
      {width >= 51 && (
        <Metric label="Delivered" value={`${report.count}/${report.tasks}`} />
      )}
      {width >= 65 && (
        <Metric label="First pass" value={`${report.first}/${report.count}`} />
      )}
    </box>
  );
}
