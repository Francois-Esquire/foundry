import type { ReactNode } from "react";
import { Action } from "~/components/ui/action";
import { SelectableRow } from "~/components/ui/selectable-row";
import { Text } from "~/components/ui/text";
import { TextInput } from "~/components/ui/text-input";
import { ink } from "../control/ink";

export interface PaletteCommand {
  readonly category: string;
  readonly id: string;
  readonly label: string;
  readonly shortcut?: string;
}

export interface CommandPaletteProps {
  readonly commands: readonly PaletteCommand[];
  readonly highlightedIndex: number;
  readonly onClose: () => void;
  readonly onQuery?: (query: string) => void;
  readonly onRun: (id: string) => void;
  readonly preview?: ReactNode;
  readonly query: string;
  readonly status?: string;
  readonly width?: number;
}

/**
 * Floating modal command palette with its own solid surface and focus border.
 */
export function CommandPalette({
  commands,
  highlightedIndex,
  onClose,
  onRun,
  query,
  preview,
  onQuery,
  width = 72,
  status,
}: CommandPaletteProps) {
  return (
    <box
      backgroundColor={ink.base}
      border
      borderColor={ink.rule}
      borderStyle="rounded"
      flexDirection="column"
      flexShrink={1}
      maxWidth={72}
      paddingX={1}
      width="100%"
    >
      <box
        border={["bottom"]}
        borderColor={ink.rule}
        flexDirection="row"
        justifyContent="space-between"
      >
        <box
          flexDirection="row"
          flexGrow={1}
          gap={1}
          marginRight={1}
          minWidth={0}
        >
          <text fg={ink.result} flexShrink={0} wrapMode="none">
            ›
          </text>
          {onQuery ? (
            <TextInput
              cursorColor={ink.live}
              flexGrow={1}
              focused
              focusedBackgroundColor={ink.base}
              focusedTextColor={ink.paper}
              minWidth={0}
              onInput={onQuery}
              placeholder={
                width < 46 ? "Search…" : "Search pages, runs, agents, files…"
              }
              placeholderColor={ink.muted}
              value={query}
            />
          ) : (
            <Text
              fg={query ? ink.paper : ink.muted}
              minWidth={0}
              truncate
              wrapMode="none"
            >
              {query || "Type a command, workspace, or agent…"}
            </Text>
          )}
        </box>
        <Action label="Esc" onAction={onClose} value="close" />
      </box>

      {commands.length === 0 && !preview && (
        <box paddingY={1}>
          <text fg={ink.muted}>No matches</text>
        </box>
      )}
      {commands.length > 0 && (
        <box flexDirection="column" paddingTop={status ? 1 : 0}>
          {commands.map((cmd, idx) => (
            <SelectableRow
              id={`palette:${cmd.id}`}
              key={cmd.id}
              onSelect={onRun}
              selected={idx === highlightedIndex}
              value={cmd.id}
            >
              {cmd.category !== "Page" && width >= 39 && (
                <text fg={ink.muted} flexShrink={0} width={10} wrapMode="none">
                  {cmd.category}
                </text>
              )}
              <Text
                fg={idx === highlightedIndex ? ink.live : ink.paper}
                flexGrow={1}
                minWidth={0}
                truncate
                wrapMode="none"
              >
                {cmd.label}
              </Text>
              {cmd.shortcut &&
                (cmd.category !== "Page" || width >= 48) &&
                width >=
                  cmd.shortcut.length +
                    cmd.label.length +
                    (cmd.category === "Page" ? 9 : 20) && (
                  <text fg={ink.muted} flexShrink={0} wrapMode="none">
                    {cmd.shortcut}
                  </text>
                )}
            </SelectableRow>
          ))}
        </box>
      )}
      {preview}
      {status && (
        <text fg={ink.muted} marginTop={1} truncate wrapMode="none">
          {status}
        </text>
      )}
    </box>
  );
}
