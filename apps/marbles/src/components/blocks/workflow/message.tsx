import type { ReactNode } from "react";
import { Text } from "~/components/ui/text";
import { type Palette, theme } from "~/components/ui/theme";
import type { JsonValue } from "~/model/json";

export function StepMessage({
  title,
  children,
  tone = "info",
  mark = "●",
}: {
  readonly title: string;
  readonly children: ReactNode;
  readonly tone?: keyof Palette["colors"];
  readonly mark?: string;
}) {
  return (
    <box flexShrink={0} marginBottom={1}>
      <text fg={theme.colors[tone]} truncate wrapMode="none">
        <strong>
          {mark} {title}
        </strong>
      </text>
      <box
        border={["left"]}
        borderColor={theme.border.color}
        flexShrink={0}
        paddingLeft={1}
      >
        {children}
      </box>
    </box>
  );
}

function preview(value: JsonValue) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const lines = text.split("\n");
  if (lines.length > 6 || text.length > 360) {
    return `${lines.slice(0, 5).join("\n").slice(0, 360)}…   [ ] inspect`;
  }
  return text;
}
export function StepValue({
  title,
  value,
}: {
  readonly title: string;
  readonly value: JsonValue;
}) {
  return (
    <StepMessage mark="◇" title={title} tone="secondary">
      <Text wrapMode="word">{preview(value)}</Text>
    </StepMessage>
  );
}
