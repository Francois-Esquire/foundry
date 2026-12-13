import type { MouseEvent } from "@opentui/core";
import { useCallback } from "react";
import { Button, ink } from "../control/ink";
import type { Entry } from "./feed";

interface ThreadProps {
  expanded: boolean;
  item: Entry;
  onReply: (item: Entry, answer: string) => void;
  onToggle: (id: string) => void;
  selected: boolean;
  unread: boolean;
}

function Request({ item, expanded, onReply }: ThreadProps) {
  const approval = item.kind === "Approvals";
  const color = approval ? ink.ask : ink.answered;
  const reply = useCallback(
    (value: string) => onReply(item, value),
    [item, onReply]
  );
  return (
    <box
      backgroundColor={approval ? "#241f18" : "#1d1b2a"}
      border={approval ? true : ["left"]}
      borderColor={color}
      borderStyle="rounded"
      paddingX={1}
      title={approval ? ` Approval · ${item.source} ` : ""}
    >
      {!approval && <text fg={color}>Reply needed · {item.source}</text>}
      <text fg={ink.paper}>
        <strong>{item.title}</strong>
      </text>
      {expanded ? (
        <>
          <text fg={ink.next}>{item.detail}</text>
          <text fg={ink.muted}>Asked {item.at}</text>
          <box
            columnGap={2}
            flexDirection="row"
            flexWrap="wrap"
            id={`choices-${item.id}`}
          >
            {item.choices?.map((value, index) => (
              <Button
                active={index === 0}
                color={color}
                key={value}
                label={` ${index + 1} ${value} `}
                run={reply}
                value={value}
              />
            ))}
          </box>
        </>
      ) : (
        <text fg={color}>{approval ? "Review permission ›" : "Reply ›"}</text>
      )}
    </box>
  );
}

function WorkflowResult({ item, expanded }: ThreadProps) {
  return (
    <box>
      <text fg={ink.result}>
        <strong>{item.source}</strong> {expanded ? "▾" : "▸"}{" "}
        {item.steps?.length} steps
      </text>
      <text fg={ink.paper}>{item.title}</text>
      {expanded && (
        <box paddingLeft={1}>
          {item.steps?.map((step, index, steps) => (
            <text fg={ink.next} key={step}>
              <span fg={ink.rule}>
                {index === steps.length - 1 ? "╰─ " : "├─ "}
              </span>
              {step}
            </text>
          ))}
          <text fg={ink.muted}>
            {item.at} · {item.detail}
          </text>
        </box>
      )}
    </box>
  );
}

function Post({ item, expanded }: ThreadProps) {
  if (item.kind === "Artifacts") {
    return (
      <box backgroundColor="#172638" paddingX={1}>
        <text fg={ink.result}>
          <strong>{item.title}</strong> {expanded ? "▾" : "▸"}{" "}
          <span fg={ink.next}> {item.source}</span>
        </text>
        <text fg={ink.paper}>{item.detail}</text>
        {expanded && (
          <>
            {item.steps?.map((line) => (
              <text
                fg={line.startsWith("+") ? ink.live : ink.failure}
                key={line}
              >
                {line}
              </text>
            ))}
            <text fg={ink.muted}>Shared at {item.at}</text>
          </>
        )}
      </box>
    );
  }
  const accent = item.kind === "Activity" ? ink.live : ink.answered;
  return (
    <box
      backgroundColor={
        item.kind === "Feedback" && !item.choices ? "#1d1b2a" : undefined
      }
    >
      <text fg={ink.paper}>
        <span fg={accent}>{item.source} </span> {item.title}
      </text>
      {item.response && <text fg={ink.live}>✓ {item.response}</text>}
      {expanded && (
        <text fg={ink.muted}>
          {item.response ? "Asked " : ""}
          {item.at} · {item.detail}
        </text>
      )}
    </box>
  );
}

const marks = {
  Activity: ["◉", ink.live],
  Approvals: ["◆──", ink.ask],
  Artifacts: ["▤──", ink.result],
  Feedback: ["?──", ink.answered],
  Results: ["├─╮", ink.result],
} as const;

function Stitch({ item, unread, selected }: ThreadProps) {
  const [symbol, tint] = marks[item.kind];
  const loop = item.kind === "Results";
  const cursor = unread ? "•" : " ";
  let node: string = symbol;
  if (item.response) {
    node = "◇";
  } else if (item.kind === "Feedback" && !item.choices) {
    node = "✎";
  }
  return (
    <box flexShrink={0} width={6}>
      <text fg={tint}>
        <span fg={ink.live}>{selected ? "›" : cursor} </span>
        {node}
      </text>
      <box flexDirection="row" flexGrow={1}>
        <box
          border={["left"]}
          borderColor={ink.rule}
          marginLeft={2}
          width={2}
        />
        {loop && <box border={["left"]} borderColor={tint} width={1} />}
      </box>
      <text fg={loop ? tint : ink.rule}>{loop ? "  ├─╯" : "  │"}</text>
    </box>
  );
}

function Body(props: ThreadProps) {
  const { item } = props;
  if (item.choices && !item.response) {
    return <Request {...props} />;
  }
  if (item.kind === "Results") {
    return <WorkflowResult {...props} />;
  }
  return <Post {...props} />;
}

export function ThreadEntry(props: ThreadProps) {
  const { item, onToggle, selected } = props;
  const click = useCallback(
    (event: MouseEvent) => {
      event.stopPropagation();
      onToggle(item.id);
    },
    [item.id, onToggle]
  );
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: The terminal also supports arrow keys and Enter.
    <box
      backgroundColor={selected ? ink.row : undefined}
      flexDirection="row"
      flexShrink={0}
      id={item.id}
      onMouseDown={click}
    >
      <Stitch {...props} />
      <box flexBasis={0} flexGrow={1} minWidth={0} paddingBottom={1}>
        <Body {...props} />
      </box>
    </box>
  );
}
