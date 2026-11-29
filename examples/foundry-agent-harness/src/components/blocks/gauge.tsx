import { hud } from "@/model/palette";

export function Gauge({
  cells,
  level,
  tone,
}: {
  readonly cells: number;
  readonly level: number;
  readonly tone: string;
}) {
  const filled = Math.round(Math.min(Math.max(level, 0), 1) * cells);
  return (
    <text wrapMode="none">
      <span fg={hud.bronze}>▕</span>
      <span fg={tone}>{"▰".repeat(filled)}</span>
      <span fg={hud.trough}>{"▱".repeat(cells - filled)}</span>
      <span fg={hud.bronze}>▏</span>
    </text>
  );
}
