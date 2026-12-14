import { Button, type Command, ink } from "./ink";
import { clock, type Lane, type Moment, NOW } from "./scenario";
import { Timeline } from "./timeline";

export interface Detail {
  actions: Command[];
  lines: string[];
  title: string;
}

interface TimelineViewProps {
  detail: Detail;
  height: number;
  lanes: Lane[];
  offline: boolean;
  onSelect: (id: string) => void;
  owner: string;
  selected: Moment;
  shortcuts: Command[];
  summaries: Command[];
  width: number;
  workspace: string;
}

function Commands({
  items,
  primary = false,
  gap = 2,
}: {
  items: Command[];
  primary?: boolean;
  gap?: number;
}) {
  return (
    <box columnGap={gap} flexDirection="row" flexShrink={0} flexWrap="wrap">
      {items.map(({ key, label, run, color }, index) => {
        const active = primary && index === 0;
        const hint = key.replace("return", "↵").replace("escape", "esc");
        const text = hint ? `${hint} ${label}` : label;
        return (
          <Button
            active={active}
            color={color ?? (active ? ink.paper : ink.muted)}
            key={label}
            label={active ? ` ${text} ` : text}
            run={run}
          />
        );
      })}
    </box>
  );
}

function lineColor(line: string) {
  if (line.startsWith("+")) {
    return ink.live;
  }
  return line.startsWith("−") ? ink.failure : ink.muted;
}

function Inspector({
  workspace,
  selected,
  detail,
  width,
  height,
}: Pick<
  TimelineViewProps,
  "workspace" | "selected" | "detail" | "width" | "height"
>) {
  const delta = selected.minute - NOW;
  const relative = delta > 0 ? `in ${delta}m` : `${-delta}m ago`;
  const time = delta === 0 ? "now" : relative;
  return (
    <box
      flexDirection="column"
      flexGrow={1}
      flexShrink={1}
      gap={height >= 27 ? 1 : 0}
      minHeight={0}
    >
      <box flexDirection="row" flexShrink={0} justifyContent="space-between">
        <text fg={ink.muted}>
          {workspace} / <span fg={ink[selected.kind]}>{selected.source}</span>
        </text>
        <text fg={ink.muted}>
          {clock(selected.minute)}
          {width > 47 ? ` · ${time}` : ""}
        </text>
      </box>
      <scrollbox
        flexGrow={1}
        flexShrink={1}
        key={detail.title}
        maxHeight={5}
        minHeight={0}
      >
        <text fg={ink.paper}>
          <strong>{detail.title}</strong>
        </text>
        {detail.lines.map((line) => (
          <text fg={lineColor(line)} key={line}>
            {line}
          </text>
        ))}
      </scrollbox>
      <Commands gap={width >= 65 ? 3 : 1} items={detail.actions} primary />
    </box>
  );
}

export function TimelineView(props: TimelineViewProps) {
  const {
    lanes,
    selected,
    width,
    height,
    offline,
    onSelect,
    owner,
    shortcuts,
    summaries,
  } = props;
  const wide = width >= 84;
  const roomy = height >= 26;
  const rule = (
    <text fg={ink.rule} flexShrink={0} height={1}>
      {"─".repeat(width)}
    </text>
  );
  return (
    <>
      <box
        flexDirection="row"
        flexShrink={0}
        height={1}
        justifyContent="space-between"
      >
        <text fg={ink.paper}>
          <strong>
            <span fg={ink.result}>◒</span> marbles
          </strong>{" "}
          <span fg={ink.muted}> / </span> Operations
          {width >= 60 ? "   All workspaces" : ""}
          {wide && <span fg={ink.muted}> · active / {owner}</span>}
        </text>
        <text fg={offline ? ink.failure : ink.live}>
          {offline ? "× offline" : "● live"} {clock(NOW)}
        </text>
      </box>
      {rule}
      <box flexDirection="row" flexShrink={0} gap={2} marginY={roomy ? 1 : 0}>
        {width >= 70 && <text fg={ink.muted}>Since 14:00</text>}
        <Commands gap={wide ? 4 : 1} items={summaries} />
      </box>
      <Timeline
        lanes={lanes}
        onSelect={onSelect}
        selected={selected}
        spaced={height >= 24}
        width={width}
      />
      {rule}
      <Inspector {...props} />
      {rule}
      <box
        flexDirection="row"
        flexShrink={0}
        flexWrap="wrap"
        justifyContent="space-between"
      >
        <text fg={ink.muted}>
          {width >= 84 ? "↑↓ workspace   ←→ event" : "↑↓  ←→"}
        </text>
        <Commands gap={wide ? 3 : 1} items={shortcuts} />
        {width >= 108 && (
          <text fg={ink.muted}>
            Codex · <span fg={ink.ask}>16% left</span>
          </text>
        )}
      </box>
    </>
  );
}
