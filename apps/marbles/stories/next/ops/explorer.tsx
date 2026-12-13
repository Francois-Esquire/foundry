import { useKeyboard } from "@opentui/react";
import { useCallback } from "react";
import { briefing, feed } from "./briefing";
import {
  audit,
  autonomy,
  capacity,
  environments,
  health,
  progress,
  projectView,
  quality,
  workflow,
} from "./operations";
import type { Lane } from "./scenario";
import { type Context, type Route, type Sheet, SheetView } from "./sheet";
import { Timeline } from "./timeline";

function page(context: Context, lanes: Lane[]): Sheet {
  const { route, width } = context;
  switch (route.view) {
    case "Project":
      return projectView(route.project ?? "foundry", width);
    case "Workflow":
      return workflow(context);
    case "Environments":
      return environments(context);
    case "Health":
      return health();
    case "Progress":
      return progress(context);
    case "Capacity":
      return capacity(context);
    case "Quality":
      return quality(context);
    case "Autonomy":
      return autonomy();
    case "Audit":
      return audit();
    case "Output":
    case "Attention":
      return feed(lanes, context);
    default:
      return briefing(lanes, width);
  }
}

export function Explorer({
  context,
  lanes,
  navigate,
  replace,
  back,
  home,
}: {
  context: Context;
  lanes: Lane[];
  navigate: (route: Route) => void;
  replace: (route: Route) => void;
  back: () => void;
  home: () => void;
}) {
  const { route } = context;
  const split =
    route.view === "Briefing" && context.width >= 119 && context.height >= 24;
  const focusEvent = useCallback(
    (event: string) => navigate({ event, view: "Activity" }),
    [navigate]
  );
  const sheet = page(split ? { ...context, width: 61 } : context, lanes);
  const count = sheet.rows.length;
  const index = Math.min(route.index ?? 0, count - 1);
  const target = sheet.rows[index]?.to;
  const open = useCallback(() => {
    if (target) {
      navigate(target);
    }
  }, [target, navigate]);
  const choose = useCallback(
    (next: number) => {
      if (next === index) {
        open();
        return;
      }
      replace({ ...route, index: next });
    },
    [index, open, replace, route]
  );
  useKeyboard((key) => {
    if (key.ctrl || key.meta) {
      return;
    }
    switch (key.name) {
      case "up":
      case "down":
        replace({
          ...route,
          index: (index + (key.name === "up" ? -1 : 1) + count) % count,
        });
        break;
      case "return":
        open();
        break;
      case "escape":
        back();
        break;
      case "h":
        home();
        break;
      default:
        break;
    }
  });
  return (
    <SheetView
      {...context}
      aside={
        split ? (
          <Timeline
            lanes={lanes}
            onSelect={focusEvent}
            spaced
            width={context.width - 64}
          />
        ) : undefined
      }
      back={back}
      choose={choose}
      home={home}
      index={index}
      open={open}
      sheet={sheet}
    />
  );
}
