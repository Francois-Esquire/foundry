import { useCallback, useState } from "react";
import { Button, ink } from "../control/ink";
import { type Project, projects } from "../control/ledger";
import { colors, Pick } from "./parts";
import { order, type Scope } from "./projects";

export function useWorkspace(initial: Scope, reset: () => void) {
  const [scope, setScope] = useState(initial);
  const [cursor, setCursor] = useState<number>();
  const options: Scope[] = ["all", ...order];
  const toggle = () =>
    setCursor(cursor === undefined ? options.indexOf(scope) : undefined);
  const close = useCallback(() => setCursor(undefined), []);
  function choose(i: number) {
    const next = options[i];
    if (next && next !== scope) {
      setScope(next);
      reset();
    }
    close();
  }
  function handle(key: string) {
    if (key === "w") {
      toggle();
      return true;
    }
    if (cursor === undefined) {
      return false;
    }
    if (key === "escape") {
      close();
    }
    if (key === "return") {
      choose(cursor);
    }
    if (key === "down") {
      setCursor((cursor + 1) % options.length);
    }
    if (key === "up") {
      setCursor((cursor + options.length - 1) % options.length);
    }
    return true;
  }
  const pickProject = (i: number) => choose(i + 1);
  return { choose, close, cursor, handle, options, pickProject, scope, toggle };
}
export type WorkspaceMenu = ReturnType<typeof useWorkspace>;
export function WorkspaceTrigger({ menu }: { menu: WorkspaceMenu }) {
  const { scope, toggle } = menu;
  const global = scope === "all";
  return (
    <box flexDirection="row" flexShrink={0}>
      <Button
        color={global ? ink.paper : colors[scope]}
        label={`${global ? "Global" : scope} ▾`}
        run={toggle}
      />
    </box>
  );
}
function label(key: Project | "all", size: number, count: number) {
  const title = key === "all" ? "Global" : key;
  const detail = key === "all" ? `${count} workspaces` : projects[key].host;
  return size >= 29 ? title.padEnd(12) + detail : title;
}
export function WorkspaceOverlay({
  menu,
  width,
}: {
  menu: WorkspaceMenu;
  width: number;
}) {
  const { cursor, scope, choose, options, close } = menu;
  if (cursor === undefined) {
    return null;
  }
  const size = Math.min(34, width);
  return (
    <box
      height="100%"
      left={0}
      position="absolute"
      top={0}
      width="100%"
      zIndex={20}
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions: Escape closes the terminal menu. */}
      <box height="100%" onMouseDown={close} position="absolute" width="100%" />
      <box
        backgroundColor={ink.base}
        border
        borderColor={ink.rule}
        borderStyle="rounded"
        left={Math.min(10, width - size)}
        position="absolute"
        top={1}
        width={size}
      >
        {options.map((key, i) => (
          <Pick
            active={cursor === i}
            color={key === "all" ? ink.paper : colors[key]}
            index={i}
            key={key}
            label={` ${key === scope ? "✓" : " "} ${label(key, size, options.length - 1)}`
              .padEnd(size - 2)
              .slice(0, size - 2)}
            select={choose}
          />
        ))}
      </box>
    </box>
  );
}
