import { useCallback } from "react";
import { Button, ink } from "../control/ink";
import { type Page, pages } from "./dashboard";
import { Title } from "./parts";
import { type WorkspaceMenu, WorkspaceTrigger } from "./workspace";

export function Header({
  menu,
  width,
  onSearch,
  onSettings,
}: {
  menu: WorkspaceMenu;
  width: number;
  onSearch: () => void;
  onSettings: () => void;
}) {
  const compact = width < 36;
  const searchLabel = width < 47 ? " Search ⌘K " : " Search          ⌘K ";
  return (
    <box flexDirection="row" flexShrink={0} justifyContent="space-between">
      <box columnGap={compact ? 1 : 2} flexDirection="row">
        <text fg={ink.paper}>
          <span fg={ink.live}>◒</span>
          {!compact && <strong> marbles</strong>}
        </text>
        <WorkspaceTrigger menu={menu} />
      </box>
      <box columnGap={width >= 46 ? 3 : 1} flexDirection="row">
        <box backgroundColor={ink.row}>
          <Button
            color={ink.next}
            label={compact ? " ⌘K " : searchLabel}
            run={onSearch}
          />
        </box>
        <Button
          color={ink.paper}
          label={width >= 65 ? "⚙ Settings" : "⚙"}
          run={onSettings}
        />
      </box>
    </box>
  );
}

export function Footer({
  page,
  hint,
  width,
  back,
  showHints,
}: {
  page: Page;
  hint: string;
  width: number;
  back: () => void;
  showHints: boolean;
}) {
  const home = page === "home";
  const label = home ? "Dashboard" : "esc Back";
  return (
    <box flexDirection="row" flexShrink={0} justifyContent="space-between">
      {home ? (
        <text fg={ink.muted}>{label}</text>
      ) : (
        <Button color={ink.next} label={label} run={back} />
      )}
      {showHints && width >= hint.length + label.length + 2 && (
        <text fg={ink.muted}>{hint}</text>
      )}
    </box>
  );
}

export const settings = ["In progress column", "Keyboard hints"] as const;
export function Settings({
  values,
  index,
  toggle,
}: {
  values: boolean[];
  index: number;
  toggle: (i: number) => void;
}) {
  const press = useCallback((v: string) => toggle(Number(v)), [toggle]);
  return (
    <box gap={1}>
      <Title meta="This session" name={pages.settings} />
      {settings.map((name, i) => (
        <box
          backgroundColor={i === index ? ink.row : undefined}
          flexDirection="row"
          flexWrap="wrap"
          justifyContent="space-between"
          key={name}
        >
          <Button
            label={(index === i ? "› " : "  ") + name}
            run={press}
            value={String(i)}
          />
          <Button
            color={values[i] ? ink.live : ink.next}
            label={values[i] ? "On" : "Off"}
            run={press}
            value={String(i)}
          />
        </box>
      ))}
      <text fg={ink.muted}>
        The dashboard uses one column in small terminals.
      </text>
    </box>
  );
}
