import type { ReactNode } from "react";
import { hud } from "@/model/palette";
import type { PortraitSize } from "@/model/sprite";

export function PortraitBay({
  portrait,
  quip,
  size,
}: {
  readonly portrait: ReactNode;
  readonly quip: string;
  readonly size: PortraitSize;
}) {
  if (size === "small") {
    return (
      <box flexDirection="row" gap={1}>
        {portrait}
        <box flexDirection="column" flexShrink={1} justifyContent="center">
          <text fg={hud.bright}>{`❝ ${quip} ❞`}</text>
        </box>
      </box>
    );
  }
  return (
    <box flexDirection="column">
      {portrait}
      <box
        backgroundColor={hud.tint}
        flexDirection="row"
        height={1}
        justifyContent="center"
      >
        <text fg={hud.bright} wrapMode="none">
          {`❝ ${quip} ❞`}
        </text>
      </box>
    </box>
  );
}
