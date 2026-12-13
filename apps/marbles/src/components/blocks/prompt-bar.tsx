import { InputRow } from "~/components/ui/input-row";
import { TextInput } from "~/components/ui/text-input";
import { roomTheme } from "~/components/ui/theme";

type PromptKind = "steer" | "resume";

const HINT = "Enter send · Esc cancel";

function promptLabels(kind: PromptKind, stepId: string): readonly string[] {
  const short = `${kind} ${stepId} ›`;
  return kind === "steer"
    ? [short]
    : [`resume ${stepId} · prompt optional ›`, short];
}

type PromptLabels =
  | { readonly labels: readonly string[] }
  | { readonly kind: PromptKind; readonly stepId: string };

export function PromptBar({
  stacked,
  draft,
  focused,
  onInput,
  onSubmit,
  ...label
}: {
  readonly stacked?: boolean;
  readonly draft: string;
  readonly focused: boolean;
  readonly onInput: (value: string) => void;
  readonly onSubmit: () => void;
} & PromptLabels) {
  if (stacked && "labels" in label) {
    return (
      <box flexShrink={0} height={2}>
        <text
          fg={roomTheme().colors.accent}
          height={1}
          truncate
          wrapMode="none"
        >
          {label.labels[0]}
        </text>
        <TextInput
          backgroundColor={roomTheme().colors.muted}
          cursorColor={roomTheme().colors.accent}
          focused={focused}
          focusedBackgroundColor={roomTheme().colors.muted}
          focusedTextColor={roomTheme().colors.foreground}
          onInput={onInput}
          onSubmit={onSubmit}
          value={draft}
        />
      </box>
    );
  }
  return (
    <InputRow
      focused={focused}
      hint={HINT}
      labels={
        "labels" in label
          ? label.labels
          : promptLabels(label.kind, label.stepId)
      }
      onInput={onInput}
      onSubmit={onSubmit}
      value={draft}
    />
  );
}
