import type { ScrollBoxRenderable } from "@opentui/core";
import type { Ref } from "react";
import { ink } from "../control/ink";
import type { Destination } from "./navigation";

const words = /(\s+)/;
function Excerpt({ line, query }: { line: string; query: string }) {
  let color: string = ink.next;
  if (line.startsWith("+")) {
    color = ink.live;
  }
  if (line.startsWith("−")) {
    color = ink.failure;
  }
  const terms = query
    .toLowerCase()
    .split(words)
    .filter((word) => word.trim());
  let offset = 0;
  return (
    <text fg={ink.next}>
      {line.split(words).map((word) => {
        const start = offset;
        offset += word.length;
        const match = terms.some((term) => word.toLowerCase().includes(term));
        return (
          <span fg={match ? ink.ask : color} key={start}>
            {word}
          </span>
        );
      })}
    </text>
  );
}

export function ResourcePreview({
  item,
  query,
  height,
  standalone,
  scroll,
}: {
  item: Destination;
  query: string;
  height: number;
  standalone: boolean;
  scroll: Ref<ScrollBoxRenderable>;
}) {
  return (
    <box
      border={standalone ? false : ["top"]}
      borderColor={ink.rule}
      flexShrink={0}
      height={height}
      paddingTop={height >= 7 ? 1 : 0}
    >
      <text fg={ink.live} flexShrink={0} truncate wrapMode="none">
        <strong>{item.label}</strong>
        {!standalone && <span fg={ink.muted}> · {item.category}</span>}
      </text>
      <scrollbox
        contentOptions={{ paddingRight: 1 }}
        flexBasis={0}
        flexGrow={1}
        minHeight={0}
        ref={scroll}
        scrollX={false}
        verticalScrollbarOptions={{
          showArrows: false,
          trackOptions: {
            backgroundColor: ink.base,
            foregroundColor: ink.rule,
          },
        }}
        wrapperOptions={{ flexBasis: 0 }}
      >
        {item.preview?.map((line) => (
          <box flexShrink={0} key={line}>
            <Excerpt line={line} query={query} />
          </box>
        ))}
        {!item.preview && (
          <text fg={ink.next}>{item.shortcut ?? "Open this view"}</text>
        )}
      </scrollbox>
    </box>
  );
}
