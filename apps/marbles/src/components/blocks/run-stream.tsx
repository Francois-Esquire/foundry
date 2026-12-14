import {
  Thread,
  type ThreadItem,
  type ThreadView,
} from "~/components/blocks/thread";
import { Text } from "~/components/ui/text";
import { theme } from "~/components/ui/theme";

export interface RunStreamView {
  readonly lines: readonly string[];
  readonly live: boolean;
  readonly received: boolean;
  readonly thread?: readonly ThreadItem[];
}

export function RunStream({
  stream,
  tail,
  ...view
}: Omit<ThreadView, "items"> & {
  readonly stream: RunStreamView;
  readonly tail: number;
}) {
  const { lines, live, received, thread } = stream;
  if (!(live || received)) {
    return <Text>No output to show for this run.</Text>;
  }
  return (
    <box flexDirection="column" flexShrink={0}>
      {!received && <Text>Waiting for output…</Text>}
      {thread ? (
        <Thread items={thread} {...view} />
      ) : (
        lines.map((line, index) => (
          <Text height={1} key={`${String(index)}:${line}`} wrapMode="none">
            {line}
          </Text>
        ))
      )}
      <text fg={theme.colors.mutedForeground} marginTop={view.history ? 1 : 0}>
        {live ? "Live" : "Ended"} ·{" "}
        {thread ? "thread" : `last ${String(tail)} lines`}
        {view.history ? "" : " · leaving this tab does not stop the work"}
      </text>
    </box>
  );
}
