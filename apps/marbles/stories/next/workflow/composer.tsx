import { useCallback } from "react";
import { TextInput } from "~/components/ui/text-input";
import { Button, ink } from "../control/ink";
import type { DocsDemo } from "./use-docs-refresh";

export function Composer({
  demo,
  enabled,
  width,
}: {
  demo: DocsDemo;
  enabled: boolean;
  width: number;
}) {
  const { setEditing, editing, draft, send, setDraft, pass } = demo;
  const edit = useCallback(() => setEditing(true), [setEditing]);
  return (
    <box border={["top"]} borderColor={ink.rule} flexShrink={0}>
      <box
        columnGap={1}
        flexDirection="row"
        flexShrink={0}
        flexWrap="wrap"
        justifyContent="space-between"
      >
        <text fg={ink.live}>Steer Verifier · interrupts turn</text>
        {!editing && (
          <Button color={ink.muted} label="p Simulate pass" run={pass} />
        )}
      </box>
      <box backgroundColor={ink.row} flexDirection="row" height={1}>
        {editing ? (
          <TextInput
            backgroundColor={ink.row}
            cursorColor={ink.live}
            flexBasis={0}
            flexGrow={1}
            focused={enabled}
            focusedBackgroundColor={ink.row}
            focusedTextColor={ink.paper}
            minWidth={0}
            onInput={setDraft}
            onSubmit={send}
            placeholder="Give guidance…"
            placeholderColor={ink.muted}
            value={draft}
          />
        ) : (
          <Button
            color={draft ? ink.paper : ink.next}
            label={`s  ${draft || "Give guidance…"}`.slice(0, width)}
            run={edit}
          />
        )}
        {editing && <Button color={ink.live} label=" Send ↵ " run={send} />}
      </box>
    </box>
  );
}
