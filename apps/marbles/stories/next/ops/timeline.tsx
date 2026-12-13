import { Button, glyph, ink } from "./ink";
import { clock, END, type Lane, type Moment, NOW } from "./scenario";

function column(minute: number, width: number) {
  return Math.round((minute / END) * (width - 1));
}

function Ruler({ width }: { width: number }) {
  const ticks = width >= 34 ? [0, 10, 20, NOW, END] : [0, NOW];
  return (
    <box height={1} width={width}>
      {ticks.map((t) => {
        const label = t === NOW ? "NOW" : clock(t);
        const left = Math.max(
          0,
          Math.min(
            width - label.length,
            column(t, width) - Math.floor(label.length / 2)
          )
        );
        return (
          <text
            fg={t === NOW ? ink.live : ink.muted}
            key={t}
            left={left}
            position="absolute"
          >
            {label}
          </text>
        );
      })}
    </box>
  );
}

interface TimelineProps {
  lanes: Lane[];
  onSelect: (id: string) => void;
  selected?: Moment;
  spaced: boolean;
  width: number;
}

function Track({
  lane,
  selected,
  width,
  onSelect,
}: Omit<TimelineProps, "lanes" | "spaced"> & { lane: Lane }) {
  const now = column(NOW, width);
  return (
    <box flexShrink={0} height={1} width={width}>
      <text fg={ink.rule}>{"·".repeat(width)}</text>
      {lane.events.map((event) => {
        const end = column(event.minute, width);
        const start = column(event.start ?? event.minute, width);
        return (
          <box
            flexDirection="row"
            height={1}
            key={event.id}
            left={start}
            position="absolute"
            top={0}
          >
            {end > start && (
              <text fg={ink[event.kind]}>{"─".repeat(end - start)}</text>
            )}
            {event.kind === "ask" && (
              <text fg={ink.ask}>{"┄".repeat(now - end)}</text>
            )}
          </box>
        );
      })}
      <text fg={ink.live} left={now} position="absolute" top={0}>
        │
      </text>
      {lane.events.map((event) => {
        const active = event.id === selected?.id;
        const wide =
          active &&
          width >= 36 &&
          lane.events.every(
            (other) =>
              other === event ||
              Math.abs(
                column(other.minute, width) - column(event.minute, width)
              ) > 1
          );
        return (
          <box
            height={1}
            key={event.id}
            left={column(event.minute, width) - (wide ? 1 : 0)}
            position="absolute"
            top={0}
          >
            <Button
              active={active}
              color={ink[event.kind]}
              label={wide ? ` ${glyph[event.kind]} ` : glyph[event.kind]}
              run={onSelect}
              value={event.id}
            />
          </box>
        );
      })}
    </box>
  );
}

export function Timeline({
  lanes,
  selected,
  width,
  spaced,
  onSelect,
}: TimelineProps) {
  const showLabel = width >= 72;
  const labelWidth = showLabel ? 23 : 0;
  const nameWidth = 13;
  const trackWidth = Math.max(1, width - nameWidth - labelWidth);
  const kinds = ["ask", "failure", "result", "live", "next"] as const;
  return (
    <box flexDirection="column" flexShrink={0}>
      <box flexDirection="row" height={1}>
        <text fg={ink.muted} width={nameWidth}>
          Workspace
        </text>
        <Ruler width={trackWidth} />
        {showLabel && (
          <text fg={ink.muted} width={labelWidth}>
            {"    Focus"}
          </text>
        )}
      </box>
      {lanes.map((lane) => {
        const current = lane.events.find((item) => item.id === selected?.id);
        const focus =
          current ?? lane.events.find((item) => item.id === lane.focus);
        if (!focus) {
          return null;
        }

        return (
          <box flexDirection="column" key={lane.name}>
            {spaced && (
              <text fg={ink.rule}>
                {" ".repeat(nameWidth + column(NOW, trackWidth))}│
              </text>
            )}
            <box
              backgroundColor={current ? ink.row : undefined}
              flexDirection="row"
              height={1}
            >
              <box width={nameWidth}>
                <Button
                  color={current ? ink.paper : ink.muted}
                  label={`${current ? "›" : " "} ${lane.name}`}
                  run={onSelect}
                  value={focus.id}
                />
              </box>
              <Track
                lane={lane}
                onSelect={onSelect}
                selected={selected}
                width={trackWidth}
              />
              {showLabel && (
                <box paddingLeft={4} width={labelWidth}>
                  <Button
                    color={ink[focus.kind]}
                    label={focus.label}
                    run={onSelect}
                    value={focus.id}
                  />
                </box>
              )}
            </box>
          </box>
        );
      })}
      {width >= 51 && (
        <box
          flexDirection="row"
          gap={width > 70 ? 3 : 1}
          marginTop={spaced ? 1 : 0}
        >
          {kinds.map((kind) => (
            <text fg={ink.muted} key={kind}>
              <span fg={ink[kind]}>{glyph[kind]}</span>{" "}
              {
                {
                  ask: "decision",
                  failure: "failure",
                  live: "running",
                  next: "scheduled",
                  result: "result",
                }[kind]
              }
            </text>
          ))}
        </box>
      )}
    </box>
  );
}
