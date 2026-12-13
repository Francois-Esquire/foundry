import type { MouseEvent } from "@opentui/core";
import { useCallback } from "react";
import type { Kind } from "./scenario";

export const ink = {
  answered: "#b0a0d6",
  ask: "#ffca68",
  base: "#10141b",
  failure: "#ff807b",
  live: "#60dfbc",
  muted: "#9ba9bc",
  next: "#a5b3c7",
  paper: "#e3e8ee",
  result: "#81baff",
  row: "#212c3a",
  rule: "#394758",
};
const glyph: Record<Kind, string> = {
  answered: "◇",
  ask: "◆",
  failure: "×",
  live: "◉",
  next: "○",
  result: "●",
};

interface Command {
  color?: string;
  key: string;
  label: string;
  run: () => void;
}

export function Button({
  label,
  value = "",
  run,
  color = ink.paper,
  active = false,
}: {
  label: string;
  value?: string;
  run: (value: string) => void;
  color?: string;
  active?: boolean;
}) {
  const press = useCallback(
    (event: MouseEvent) => {
      event.stopPropagation();
      event.preventDefault();
      run(value);
    },
    [run, value]
  );
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Terminal buttons share the story's keyboard commands.
    <box
      backgroundColor={active ? color : undefined}
      flexShrink={0}
      height={1}
      onMouseDown={press}
    >
      <text fg={active ? ink.base : color} wrapMode="none">
        {active ? <strong>{label}</strong> : label}
      </text>
    </box>
  );
}

/** @public Shared with optional Textbook experiments. */
export { type Command, glyph };
