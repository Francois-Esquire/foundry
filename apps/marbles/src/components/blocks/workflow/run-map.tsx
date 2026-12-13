import { useCallback } from "react";
import { type Palette, roomTheme } from "~/components/ui/theme";

interface MapRow<S> {
  readonly agent?: string;
  readonly color: keyof Palette["colors"];
  readonly depth: number;
  readonly detail: string;
  readonly elapsed: string;
  readonly interval?: { start: number; end: number };
  readonly key: string;
  readonly label: string;
  readonly mark: string;
  readonly name: string;
  readonly selection: S;
}
interface MapProps<S> {
  readonly color: keyof Palette["colors"];
  readonly elapsed: string;
  readonly error?: string;
  readonly height: number;
  readonly id: string;
  readonly label: string;
  readonly mark: string;
  readonly name: string;
  readonly open: (selection: S) => void;
  readonly rows: readonly MapRow<S>[];
  readonly scale: string;
  readonly selected?: MapRow<S>;
  readonly start: number;
  readonly total: number;
  readonly width: number;
}

function timing(
  interval: MapRow<unknown>["interval"],
  start: number,
  total: number,
  width: number
) {
  if (!interval || total <= 0 || width <= 0) {
    return "";
  }
  const left = Math.max(
    0,
    Math.min(width - 1, Math.floor(((interval.start - start) * width) / total))
  );
  const right = Math.min(
    width,
    Math.ceil(((interval.end - start) * width) / total)
  );
  return " ".repeat(left) + "━".repeat(Math.max(1, right - left));
}

function Track<S>({
  row,
  selected,
  open,
  span,
  nameWidth,
  agentWidth,
  start,
  total,
  join,
}: Pick<MapProps<S>, "open" | "start" | "total"> & {
  row: MapRow<S>;
  selected: boolean;
  span: number;
  nameWidth: number;
  agentWidth: number;
  join?: string;
}) {
  const enter = useCallback(() => open(row.selection), [row.selection, open]);
  const color = roomTheme().colors[row.color];
  const depth = Math.min(
    row.depth,
    Math.max(0, Math.floor((nameWidth - 10) / 3))
  );
  return (
    <box flexShrink={0}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: Enter opens the highlighted track. */}
      <box
        backgroundColor={selected ? roomTheme().colors.muted : undefined}
        flexDirection="row"
        height={1}
        id={`track:${row.key}`}
        onMouseDown={enter}
      >
        <text fg={color} truncate width={nameWidth} wrapMode="none">
          {selected ? "› " : "  "}
          <span fg={roomTheme().border.color}>{"│  ".repeat(depth)}</span>
          {row.mark}{" "}
          <span fg={selected ? color : roomTheme().colors.foreground}>
            {row.name}
          </span>
        </text>
        {agentWidth > 0 && (
          <text
            fg={roomTheme().colors.mutedForeground}
            truncate
            width={agentWidth}
            wrapMode="none"
          >
            {row.agent ?? ""}
          </text>
        )}
        {span > 0 && (
          <text fg={color} width={span} wrapMode="none">
            {timing(row.interval, start, total, span)}
          </text>
        )}
        <text fg={color} wrapMode="none">
          {(row.elapsed || "—").padStart(9)}
        </text>
      </box>
      {join !== undefined && (
        <text fg={roomTheme().border.color} height={1} wrapMode="none">
          {"  "}
          {join}
        </text>
      )}
    </box>
  );
}

function connector(depth: number, next: number) {
  const trunk = "│  ".repeat(Math.min(depth, next));
  if (next > depth) {
    return `${trunk}├──╮`;
  }
  if (next < depth) {
    return `${trunk}├${"───".repeat(depth - next - 1)}──╯`;
  }
  return `${trunk}│`;
}

export function WorkflowMap<S>({
  width,
  height,
  rows,
  selected,
  start,
  total,
  scale,
  name,
  id,
  elapsed,
  error,
  color,
  mark,
  label,
  open,
}: MapProps<S>) {
  const agentWidth = width >= 84 ? 18 : 0;
  const span =
    width >= 46 && scale ? Math.floor((width - agentWidth - 9) * 0.52) : 0;
  const nameWidth = Math.max(1, width - agentWidth - span - 9);
  const spaced = height >= rows.length * 2 + 9;
  const count = Math.max(1, Math.floor((height - 7) / (spaced ? 2 : 1)));
  const index = selected ? rows.indexOf(selected) : 0;
  const offset = Math.max(
    0,
    Math.min(index - Math.floor(count / 2), rows.length - count)
  );
  const visible = rows.slice(offset, offset + count);
  return (
    <box flexGrow={1} overflow="hidden">
      <box flexDirection="row" height={1} justifyContent="space-between">
        <text
          fg={roomTheme().colors.foreground}
          flexShrink={1}
          truncate
          wrapMode="none"
        >
          <strong>{name}</strong> <span fg={roomTheme().colors.info}>{id}</span>
        </text>
        <text fg={roomTheme().colors[color]} flexShrink={0}>
          {" "}
          {mark} {label} · {elapsed}
        </text>
      </box>
      {error && (
        <text fg={roomTheme().colors.error} truncate wrapMode="none">
          {error}
        </text>
      )}
      <box flexDirection="row" height={1} marginTop={height >= 12 ? 1 : 0}>
        <text
          fg={roomTheme().colors.mutedForeground}
          width={nameWidth}
          wrapMode="none"
        >
          {" "}
          Step {rows.length > count ? ` ${index + 1}/${rows.length}` : ""}
        </text>
        {agentWidth > 0 && (
          <text fg={roomTheme().colors.mutedForeground} width={agentWidth}>
            Live work
          </text>
        )}
        {span > 0 && (
          <text
            fg={roomTheme().colors.mutedForeground}
            width={span}
            wrapMode="none"
          >
            0s{" ".repeat(Math.max(1, span - scale.length - 2))}
            {scale}
          </text>
        )}
        <text fg={roomTheme().colors.mutedForeground}> Time</text>
      </box>
      {visible.map((row, i) => {
        const next = visible[i + 1];
        return (
          <Track
            agentWidth={agentWidth}
            join={spaced && next ? connector(row.depth, next.depth) : undefined}
            key={row.key}
            nameWidth={nameWidth}
            open={open}
            row={row}
            selected={selected === row}
            span={span}
            start={start}
            total={total}
          />
        );
      })}
      {selected ? (
        <box flexShrink={0} marginTop={height >= 12 ? 1 : 0}>
          <text fg={roomTheme().border.color} wrapMode="none">
            {"─".repeat(Math.max(0, width))}
          </text>
          <text
            fg={roomTheme().colors[selected.color]}
            truncate
            wrapMode="none"
          >
            <strong>
              {selected.mark} {selected.name}
            </strong>{" "}
            · {selected.label}
          </text>
          <text
            fg={roomTheme().colors.mutedForeground}
            truncate
            wrapMode="none"
          >
            {selected.detail}
          </text>
        </box>
      ) : (
        <text fg={roomTheme().colors.mutedForeground}>
          No steps recorded yet.
        </text>
      )}
    </box>
  );
}
