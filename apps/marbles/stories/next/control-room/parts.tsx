import type { ReactNode } from "react";
import { useCallback } from "react";
import { Button, ink } from "../control/ink";
import type { Project } from "../control/ledger";

export const colors: Record<Project, string> = {
  foundry: ink.result,
  handbook: "#c0a0ef",
  spyglass: "#ffae79",
  website: ink.live,
};
export function Title({ name, meta }: { name: string; meta?: string }) {
  return (
    <box
      flexDirection="row"
      flexShrink={0}
      flexWrap="wrap"
      justifyContent="space-between"
    >
      <text fg={ink.paper}>
        <strong>{name}</strong>
      </text>
      {meta && <text fg={ink.muted}>{meta}</text>}
    </box>
  );
}
export function Rule({ width }: { width: number }) {
  return (
    <text fg={ink.rule} flexShrink={0} wrapMode="none">
      {"─".repeat(Math.max(0, width))}
    </text>
  );
}
export function Note({
  children,
  color = ink.result,
}: {
  children: ReactNode;
  color?: string;
}) {
  return (
    <box
      backgroundColor="#18212e"
      border={["left"]}
      borderColor={color}
      flexShrink={0}
      paddingX={1}
    >
      {children}
    </box>
  );
}
export interface Selection {
  index: number;
  select: (index: number) => void;
  width: number;
}
export function Choices({
  names,
  index,
  select,
}: Omit<Selection, "width"> & { names: readonly string[] }) {
  return (
    <box columnGap={1} flexDirection="row" flexShrink={0} flexWrap="wrap">
      {names.map((name, i) => (
        <Pick
          active={i === index}
          color={i === index ? ink.live : ink.next}
          index={i}
          key={name}
          label={` ${name} `}
          select={select}
        />
      ))}
    </box>
  );
}

export function Pick({
  index,
  select,
  ...props
}: Omit<Selection, "width"> & {
  label: string;
  color: string;
  active?: boolean;
}) {
  const choose = useCallback(() => select(index), [select, index]);
  return <Button {...props} run={choose} />;
}
