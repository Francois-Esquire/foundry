import { type ReactNode, useCallback } from "react";
import { Button, ink } from "../control/ink";
import { Now } from "./now";
import type { Portfolio } from "./projects";
import { Delivery, Ribbon } from "./ribbon";
import { hosts, type Work } from "./work";
import type { WorkspaceMenu } from "./workspace";

export const pages = {
  a: "Agents",
  artifacts: "Artifacts",
  b: "Task spend",
  c: "Cost drivers",
  home: "Dashboard",
  insights: "Insights",
  l: "Workflow experiments",
  library: "Library",
  p: "Project mix",
  q: "Work",
  r: "Infrastructure",
  settings: "Settings",
  t: "Work horizon",
  usage: "Usage",
} as const satisfies Record<Page, string>;
export type Page =
  | "a"
  | "b"
  | "c"
  | "home"
  | "l"
  | "p"
  | "q"
  | "r"
  | "t"
  | "library"
  | "artifacts"
  | "usage"
  | "insights"
  | "settings";
export function layout(width: number, height: number, showWork = true) {
  const side = Math.floor(width * 0.36);
  const gutter = width >= 92 ? 3 : 2;
  const split = showWork && width >= 78 && height >= 21;
  return {
    feedWidth: split ? width - side - 2 * gutter - 1 : width,
    gutter,
    side,
    split,
  };
}
export type Open = (page: Page, index?: number) => void;
export function Home({
  work,
  width,
  height,
  open,
  feed,
  model,
  menu,
  showWork,
}: {
  work: Work[];
  width: number;
  height: number;
  open: Open;
  feed: ReactNode;
  model: Portfolio;
  menu: WorkspaceMenu;
  showWork: boolean;
}) {
  const { side, split, feedWidth, gutter } = layout(width, height, showWork);
  const global = menu.scope === "all";
  const expanded = global && height >= 23 && width >= 55;
  const gap = height >= 16 ? 1 : 0;
  const top = expanded ? 7 : 3 + gap;
  const sandboxes = model.reports.reduce(
    (n, item) => n + hosts[item.project].sandboxes.length,
    0
  );
  const tasks = model.reports.reduce((n, item) => n + item.tasks, 0);
  const first = model.reports.reduce((n, item) => n + item.first, 0);
  const budget = model.reports.reduce((n, item) => n + item.budget, 0);
  const report = {
    budget,
    count: model.portfolio.count,
    first,
    minutes: model.minutes,
    project: menu.scope,
    spend: model.portfolio.spend,
    tasks,
  };
  const costs = useCallback(() => open("c"), [open]);
  const resources = useCallback(() => open("r"), [open]);
  return (
    <box height="100%" width="100%">
      {expanded ? (
        <box flexShrink={0} marginTop={1}>
          <box flexDirection="row" justifyContent="space-between">
            <text fg={ink.muted}>{`Last 30 days · ${tasks} tasks`}</text>
            <Button
              color={ink.muted}
              label={`${sandboxes} sandboxes`}
              run={resources}
            />
          </box>
          <Ribbon
            activity
            model={model}
            onSpend={costs}
            select={menu.pickProject}
            width={width}
          />
        </box>
      ) : (
        <box flexShrink={0} marginTop={gap}>
          <Delivery
            onResources={resources}
            onSpend={costs}
            report={report}
            sandboxes={sandboxes}
            width={width}
          />
        </box>
      )}
      <box
        flexBasis={0}
        flexDirection="row"
        flexGrow={1}
        marginTop={gap}
        minHeight={0}
      >
        <box
          height="100%"
          paddingBottom={height >= 20 ? 1 : 0}
          width={feedWidth}
        >
          {feed}
        </box>
        {split && (
          <box
            border={["left"]}
            borderColor={ink.rule}
            flexShrink={0}
            marginLeft={gutter}
            paddingLeft={gutter}
            width={side + gutter + 1}
          >
            <Now
              global={global}
              height={height - top - gap - 1}
              open={open}
              width={side - 2}
              work={work}
            />
          </box>
        )}
      </box>
    </box>
  );
}
