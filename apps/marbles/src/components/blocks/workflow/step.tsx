import type { ReactNode } from "react";
import { Action } from "~/components/ui/action";
import { type Palette, roomTheme } from "~/components/ui/theme";

interface StepNode<S> {
  readonly color: keyof Palette["colors"];
  readonly key: string;
  readonly mark: string;
  readonly name: string;
  readonly selection: S;
}

export function StepThread<S>({
  title,
  back,
  open,
  nodes,
  activeKey,
  status,
  tone,
  detail,
  request,
  children,
  focused,
  compact,
}: {
  readonly title: string;
  readonly back: S;
  readonly open: (value: S) => void;
  readonly nodes: readonly StepNode<S>[];
  readonly activeKey: string;
  readonly status: string;
  readonly tone: keyof Palette["colors"];
  readonly detail: string;
  readonly request?: string;
  readonly children: ReactNode;
  readonly focused: boolean;
  readonly compact: boolean;
}) {
  return (
    <box flexGrow={1} minHeight={0}>
      <box flexShrink={0} gap={compact ? 0 : 1} marginBottom={compact ? 0 : 1}>
        <box flexDirection="row" gap={2} height={1}>
          <Action
            color={roomTheme().colors.info}
            label={`‹ ${title}`}
            onAction={open}
            truncate
            value={back}
          />
          <text fg={roomTheme().colors[tone]} truncate wrapMode="none">
            {status}
          </text>
        </box>
        {!compact && (
          <box flexDirection="row" gap={1} height={1}>
            {nodes.map((node) => (
              <Action
                active={node.key === activeKey}
                color={roomTheme().colors[node.color]}
                key={node.key}
                label={`${node.mark} ${node.name}`}
                onAction={open}
                truncate
                value={node.selection}
              />
            ))}
          </box>
        )}
        <text fg={roomTheme().colors.foreground} truncate wrapMode="none">
          <strong>{detail}</strong>
        </text>
        {request && (
          <text
            bg={roomTheme().colors.muted}
            fg={roomTheme().colors.warning}
            truncate
            wrapMode="none"
          >
            ◆ i Answer · {request}
          </text>
        )}
      </box>
      <scrollbox
        flexGrow={1}
        focused={focused}
        scrollX={false}
        stickyScroll
        stickyStart="bottom"
        verticalScrollbarOptions={{
          showArrows: false,
          trackOptions: {
            backgroundColor: roomTheme().colors.background,
            foregroundColor: roomTheme().border.color,
          },
        }}
        viewportCulling={false}
        wrapperOptions={{ flexBasis: 0 }}
      >
        {children}
      </scrollbox>
    </box>
  );
}
