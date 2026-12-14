import { theme } from "~/components/ui/theme";
import type { LibraryKind, LibraryRecentRun, RunStatusKind } from "../types";

function runStatusMeta(status: RunStatusKind): {
  readonly color: string;
  readonly glyph: string;
  readonly label: string;
} {
  const meta: Readonly<
    Record<
      RunStatusKind,
      { readonly color: string; readonly glyph: string; readonly label: string }
    >
  > = {
    complete: { color: theme.colors.success, glyph: "✓", label: "complete" },
    failed: { color: theme.colors.error, glyph: "✕", label: "failed" },
    queued: {
      color: theme.colors.mutedForeground,
      glyph: "○",
      label: "queued",
    },
    running: { color: theme.colors.accent, glyph: "●", label: "running" },
    waiting: { color: theme.colors.warning, glyph: "!", label: "waiting" },
  };
  return meta[status];
}

interface RecentRunsListProps {
  readonly kind: LibraryKind;
  readonly runs: readonly LibraryRecentRun[];
}

export function RecentRunsList({ kind, runs }: RecentRunsListProps) {
  return (
    <box flexDirection="column" flexShrink={0} gap={0} minWidth={0}>
      <text fg={theme.colors.mutedForeground} wrapMode="none">
        <strong>Recent runs</strong>
      </text>
      {runs.length > 0 ? (
        runs.map((run) => {
          const meta = runStatusMeta(run.status);
          const parts = [run.started, run.elapsed, run.cost].filter(Boolean);
          return (
            <box
              flexDirection="row"
              flexShrink={0}
              gap={1}
              key={run.id}
              minWidth={0}
            >
              <text fg={meta.color} flexShrink={0} wrapMode="none">
                {meta.glyph} {meta.label}
              </text>
              <text
                fg={theme.colors.mutedForeground}
                minWidth={0}
                truncate
                wrapMode="none"
              >
                · {parts.join(" · ")}
              </text>
            </box>
          );
        })
      ) : (
        <text fg={theme.colors.mutedForeground}>
          {kind === "skill"
            ? "Preloaded into agents · no standalone runs."
            : "No recent runs yet."}
        </text>
      )}
    </box>
  );
}
