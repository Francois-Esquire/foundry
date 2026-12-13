import type { MouseEvent } from "@opentui/core";
import { type ReactNode, useCallback } from "react";
import { Button, ink } from "./ink";
import type { Group, Project, Task } from "./ledger";

type View =
  | "Briefing"
  | "Activity"
  | "Attention"
  | "Output"
  | "Progress"
  | "Capacity"
  | "Health"
  | "Quality"
  | "Autonomy"
  | "Environments"
  | "Finance"
  | "Pareto"
  | "Costs"
  | "Execution"
  | "Project"
  | "Workflow"
  | "Agents"
  | "Audit";
interface Route {
  cohort?: Task[];
  event?: string;
  group?: Group;
  index?: number;
  project?: Project;
  task?: Task;
  view: View;
  workflow?: string;
}
interface Row {
  detail: ReactNode;
  line: ReactNode;
  name: string;
  to?: Route;
}
interface Sheet {
  change?: (value: string) => void;
  filter?: string;
  filters?: readonly string[];
  rows: Row[];
  subtitle: string;
  title: string;
  visual?: ReactNode;
}
interface Context {
  height: number;
  route: Route;
  width: number;
}
export function meter(
  part: number,
  whole: number,
  width: number,
  color = ink.live
) {
  const units = Math.round(
    Math.min(1, Math.max(0, part / Math.max(1, whole))) * width * 8
  );
  const fill = Math.floor(units / 8);
  const tail = " ▏▎▍▌▋▊▉".charAt(units % 8).trim();
  return (
    <>
      <span fg={color}>
        {"█".repeat(fill)}
        {tail}
      </span>
      <span fg={ink.rule}>{"░".repeat(width - fill - tail.length)}</span>
    </>
  );
}
function trend(samples: number[]) {
  const max = Math.max(...samples, 1);
  return samples
    .map((value) => "▁▂▃▄▅▆▇█".charAt(Math.round((7 * value) / max)))
    .join("");
}
function Note({ title, children }: { title: string; children: ReactNode }) {
  return (
    <box flexDirection="column" flexShrink={0}>
      <text fg={ink.paper}>
        <strong>{title}</strong>
      </text>
      <text fg={ink.muted}>{children}</text>
    </box>
  );
}
function Option({
  row,
  index,
  active,
  choose,
}: {
  row: Row;
  index: number;
  active: boolean;
  choose: (index: number) => void;
}) {
  const click = useCallback(
    (event: MouseEvent) => {
      event.stopPropagation();
      event.preventDefault();
      choose(index);
    },
    [choose, index]
  );
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: OpenTUI selection is also available via arrows and Enter.
    <box
      backgroundColor={active ? ink.row : undefined}
      flexDirection="row"
      flexShrink={0}
      height={1}
      onMouseDown={click}
    >
      <text fg={ink.live} width={2}>
        {active ? "› " : "  "}
      </text>
      <text
        fg={active ? ink.paper : ink.muted}
        flexGrow={1}
        minWidth={0}
        truncate
        wrapMode="none"
      >
        {row.line}
      </text>
      {row.to && <text fg={active ? ink.live : ink.rule}> ›</text>}
    </box>
  );
}
interface SheetProps extends Context {
  aside?: ReactNode;
  back: () => void;
  choose: (index: number) => void;
  finance: () => void;
  home: () => void;
  index: number;
  open: () => void;
  sheet: Sheet;
}
function SheetView({
  aside,
  sheet,
  route,
  width,
  height,
  index,
  choose,
  open,
  back,
  home,
  finance,
}: SheetProps) {
  const selected = sheet.rows[index];
  const wide = width >= 88;
  const count = sheet.rows.length;
  const { change } = sheet;
  const room =
    height -
    13 -
    Number(!!sheet.visual) -
    Number(!!sheet.filters) -
    Number(height >= 27) -
    Number(height >= 25 && !!sheet.filters) -
    Number(width < 60);
  const limit = Math.max(3, room);
  const first = Math.max(
    0,
    Math.min(count - limit, index - Math.floor(limit / 2))
  );
  const roomy = !aside && room >= 2 * count - 1;
  const rule = (
    <text fg={ink.rule} flexShrink={0} height={1}>
      {"─".repeat(width)}
    </text>
  );
  const showAll = count <= limit;
  return (
    <>
      <box
        flexDirection="row"
        flexShrink={0}
        height={1}
        justifyContent="space-between"
      >
        <box flexDirection="row" gap={1}>
          <Button color={ink.result} label="◒ marbles" run={home} />
          <text fg={ink.muted}>
            / Control{route.project ? ` / ${route.project}` : ""} /{" "}
            <span fg={ink.paper}>
              <strong>{route.view}</strong>
            </span>
          </text>
        </box>
        <text fg={ink.muted}>{wide ? "14:30   ·   " : ""}DEMO</text>
      </box>
      {rule}
      <box
        flexDirection="column"
        flexShrink={0}
        marginTop={height >= 27 ? 1 : 0}
      >
        <text fg={ink.paper}>
          <strong>{sheet.title}</strong>
        </text>
        <text fg={ink.muted}>{sheet.subtitle}</text>
      </box>
      {sheet.filters && change && (
        <box
          flexDirection="row"
          flexShrink={0}
          flexWrap="wrap"
          gap={wide ? 3 : 1}
          marginTop={height >= 25 ? 1 : 0}
        >
          {sheet.filters.map((value) => (
            <Button
              active={value === sheet.filter}
              color={value === sheet.filter ? ink.result : ink.muted}
              key={value}
              label={value}
              run={change}
              value={value}
            />
          ))}
        </box>
      )}
      <box
        flexDirection="column"
        flexShrink={0}
        marginTop={height >= 23 ? 1 : 0}
      >
        <box flexDirection="row" gap={aside ? 3 : 0}>
          <box
            flexDirection="column"
            flexShrink={0}
            width={aside ? 61 : "100%"}
          >
            {sheet.visual}
            {sheet.rows.slice(first, first + limit).map((row, i) => (
              <box
                flexShrink={0}
                key={row.name}
                marginTop={roomy && i > 0 ? 1 : 0}
              >
                <Option
                  active={first + i === index}
                  choose={choose}
                  index={first + i}
                  row={row}
                />
              </box>
            ))}
          </box>
          {aside}
        </box>
      </box>
      {showAll ? null : (
        <text fg={ink.muted} flexShrink={0}>
          {" "}
          {index + 1} / {count} ↑↓ scroll
        </text>
      )}
      <box
        flexDirection="column"
        flexGrow={1}
        marginTop={height >= 27 ? 1 : 0}
        minHeight={0}
      >
        {rule}
        <scrollbox flexGrow={1} key={selected?.name} minHeight={0}>
          {selected?.detail}
        </scrollbox>
        {selected?.to && (
          <box flexDirection="row" flexShrink={0} height={1}>
            <Button
              active
              color={ink.paper}
              label={` ↵ ${selected.to.view} `}
              run={open}
            />
          </box>
        )}
      </box>
      {rule}
      <box
        flexDirection="row"
        flexShrink={0}
        flexWrap="wrap"
        gap={wide ? 4 : 2}
      >
        <text fg={ink.muted}>
          ↑↓{width >= 70 ? " select" : ""}
          {sheet.filters ? "  ←→ group" : ""}
        </text>
        <Button color={ink.muted} label="esc Back" run={back} />
        <Button color={ink.result} label="h Home" run={home} />
        <Button color={ink.live} label="f Finance" run={finance} />
      </box>
    </>
  );
}

/** @public Shared with optional Textbook experiments. */
export {
  type Context,
  Note,
  type Route,
  type Row,
  type Sheet,
  SheetView,
  trend,
  type View,
};
