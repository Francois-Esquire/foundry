import type { BoxRenderable } from "@opentui/core";
import { useCallback, useState } from "react";
import { Action } from "~/components/ui/action";
import { Panel } from "~/components/ui/panel";
import { Text } from "~/components/ui/text";
import { theme } from "~/components/ui/theme";
import type { LibraryKind, ProtoLibraryItem } from "../types";
import { kindColor } from "./library-row";
import { RecentRunsList } from "./recent-runs-list";

const COMPACT_WIDTH = 58;

const PREVIEW_TITLES: Readonly<Record<LibraryKind, string>> = {
  agent: "Prompt excerpt",
  skill: "Skill summary",
  trigger: "Trigger details",
  workflow: "Workflow steps",
};

function triggerStatusColor(
  status: NonNullable<ProtoLibraryItem["status"]>
): string {
  const colors: Readonly<
    Record<NonNullable<ProtoLibraryItem["status"]>, string>
  > = {
    failed: theme.colors.error,
    paused: theme.colors.mutedForeground,
    waiting: theme.colors.warning,
    watching: theme.colors.success,
  };
  return colors[status];
}

function launchActionLabel(kind: LibraryKind): string {
  return kind === "trigger" ? "[Run now]" : "[Launch]";
}

function inspectorBorderHint(launchable: boolean): string | undefined {
  return launchable ? " r launch " : undefined;
}

function MetadataRow({
  bold = false,
  label,
  value,
  valueColor,
}: {
  readonly bold?: boolean;
  readonly label: string;
  readonly value: string;
  readonly valueColor?: string;
}) {
  return (
    <box flexDirection="row" flexShrink={0} gap={1} minWidth={0}>
      <text
        fg={theme.colors.mutedForeground}
        flexShrink={0}
        width={9}
        wrapMode="none"
      >
        {label}
      </text>
      <text
        fg={valueColor ?? theme.colors.foreground}
        minWidth={0}
        truncate
        wrapMode="none"
      >
        {bold ? <strong>{value}</strong> : value}
      </text>
    </box>
  );
}

interface LibraryInspectorProps {
  readonly active: boolean;
  readonly item: ProtoLibraryItem | undefined;
  readonly launchNotice?: string;
  readonly onLaunch: (item: ProtoLibraryItem) => void;
}

export function LibraryInspector({
  active,
  item,
  launchNotice,
  onLaunch,
}: LibraryInspectorProps) {
  const [measuredWidth, setMeasuredWidth] = useState(0);
  const measure = useCallback(function measureInspector(this: BoxRenderable) {
    setMeasuredWidth(this.width);
  }, []);
  const isNarrow = measuredWidth > 0 && measuredWidth < COMPACT_WIDTH;

  if (!item) {
    return (
      <box
        flexDirection="column"
        flexGrow={1}
        minHeight={0}
        minWidth={0}
        onSizeChange={measure}
      >
        <Panel active={active} title="Inspector">
          <text fg={theme.colors.mutedForeground}>
            No library items match the current facet and workspace scope.
          </text>
        </Panel>
      </box>
    );
  }

  const scopeBadge = item.scope === "global" ? "Global" : item.workspaceName;

  return (
    <box
      flexDirection="column"
      flexGrow={1}
      minHeight={0}
      minWidth={0}
      onSizeChange={measure}
    >
      <Panel
        active={active}
        borderHint={inspectorBorderHint(item.launchable)}
        resetKey={item.id}
        title={item.name}
      >
        <box flexDirection="column" gap={1} minWidth={0}>
          <box
            flexDirection="row"
            flexShrink={0}
            gap={1}
            justifyContent="space-between"
            minWidth={0}
          >
            <box flexDirection="row" flexShrink={1} gap={1} minWidth={0}>
              <text fg={kindColor(item.kind)} flexShrink={0} wrapMode="none">
                <strong>[{item.kind}]</strong>
              </text>
              <Text minWidth={0} truncate wrapMode="none">
                <strong>{item.name}</strong>
              </Text>
            </box>
            <text
              fg={
                item.scope === "global"
                  ? theme.colors.accent
                  : theme.colors.mutedForeground
              }
              flexShrink={0}
              wrapMode="none"
            >
              {scopeBadge}
            </text>
          </box>

          <box flexDirection="column" flexShrink={0} gap={0} minWidth={0}>
            <MetadataRow label="Origin" value={item.originLabel} />
            {item.model && (
              <MetadataRow
                label="Model"
                value={item.model}
                valueColor={theme.colors.info}
              />
            )}
            {item.schedule && (
              <MetadataRow label="Schedule" value={item.schedule} />
            )}
            {item.status && (
              <MetadataRow
                bold
                label="Status"
                value={item.status}
                valueColor={triggerStatusColor(item.status)}
              />
            )}
            {item.skills && item.skills.length > 0 && (
              <MetadataRow
                label="Skills"
                value={item.skills.map((skill) => `#${skill}`).join("  ")}
                valueColor={theme.colors.accent}
              />
            )}
          </box>

          <box flexDirection="column" flexShrink={0} gap={0} minWidth={0}>
            <Text>{item.description}</Text>
          </box>

          {item.preview.length > 0 && (
            <box
              backgroundColor={theme.colors.muted}
              flexDirection="column"
              flexShrink={0}
              gap={0}
              minWidth={0}
              paddingX={1}
            >
              <text fg={theme.colors.mutedForeground} wrapMode="none">
                <strong>{PREVIEW_TITLES[item.kind]}</strong>
              </text>
              {item.preview.map((line) => (
                <Text key={line}>{line}</Text>
              ))}
            </box>
          )}

          <RecentRunsList kind={item.kind} runs={item.recentRuns} />

          <box flexDirection="row" flexShrink={0} gap={2} minWidth={0}>
            {item.launchable ? (
              <Action
                active
                label={launchActionLabel(item.kind)}
                onAction={onLaunch}
                value={item}
              />
            ) : (
              <text fg={theme.colors.mutedForeground} wrapMode="none">
                Read-only skill · auto-loaded by agents
              </text>
            )}
            {item.launchable && !isNarrow && (
              <text fg={theme.colors.mutedForeground} wrapMode="none">
                r to run
              </text>
            )}
            {launchNotice && (
              <text
                fg={theme.colors.success}
                minWidth={0}
                truncate
                wrapMode="none"
              >
                <strong>✓ {launchNotice}</strong>
              </text>
            )}
          </box>
        </box>
      </Panel>
    </box>
  );
}
