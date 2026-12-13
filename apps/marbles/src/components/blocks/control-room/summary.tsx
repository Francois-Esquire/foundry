import { Action } from "~/components/ui/action";
import { roomTheme } from "~/components/ui/theme";
import type { DashboardMetricsView } from "../dashboard-metrics";

const segments = [
  ["complete", "info"],
  ["running", "accent"],
  ["waiting", "warning"],
  ["queued", "secondary"],
  ["failed", "error"],
  ["cancelled", "mutedForeground"],
] as const;

export function Delivery({
  metrics,
  width,
  spendScope,
  resources,
  openAgents,
  openUsage,
}: {
  readonly resources: string;
  readonly openAgents: () => void;
  readonly openUsage: () => void;
  readonly metrics: DashboardMetricsView;
  readonly width: number;
  readonly spendScope: string;
}) {
  const { counts, spend, successRate } = metrics;
  const total = segments.reduce((count, [name]) => count + counts[name], 0);
  let sum = 0;
  return (
    <box flexShrink={0}>
      <box flexDirection="row" height={1} justifyContent="space-between">
        <text
          fg={roomTheme().colors.foreground}
          flexShrink={1}
          truncate
          wrapMode="none"
        >
          <strong>
            {width >= 72 ? "Dashboard    " : ""}
            {total} Runs
          </strong>{" "}
          <span fg={roomTheme().colors.accent}>{successRate} passed</span>
          {width >= 60
            ? `   ${counts.waiting} waiting   ${counts.queued} queued`
            : ""}
        </text>
        <box
          flexDirection="row"
          flexShrink={0}
          gap={2}
          maxWidth={Math.floor(width * 0.55)}
        >
          {width >= 80 && (
            <Action
              id="summary:agents"
              label={resources}
              onAction={openAgents}
              truncate
              value=""
            />
          )}
          {width >= 110 && !spendScope && (
            <text
              fg={roomTheme().colors.mutedForeground}
              truncate
              wrapMode="none"
            >
              {spend.detail}
            </text>
          )}
          <Action
            color={roomTheme().colors.foreground}
            id="summary:usage"
            label={spendScope + spend.value}
            onAction={openUsage}
            truncate
            value=""
          />
        </box>
      </box>
      <text fg={roomTheme().border.color} height={1} wrapMode="none">
        {total === 0 && "─".repeat(width)}
        {segments.map(([name, color]) => {
          if (!total) {
            return null;
          }
          const left = Math.round((sum * width) / total);
          sum += counts[name];
          const cells = Math.round((sum * width) / total) - left;
          return (
            <span fg={roomTheme().colors[color]} key={name}>
              {"━".repeat(cells)}
            </span>
          );
        })}
      </text>
    </box>
  );
}
