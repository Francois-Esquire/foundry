import type { BoxRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useCallback, useState } from "react";
import { defineStories, story } from "textbook-sh";
import { renderResponsive } from "../responsive-frame";
import { Explorer } from "./explorer";
import { type Command, ink } from "./ink";
import { type Kind, type Moment, type Scenario, workspaces } from "./scenario";
import type { Route } from "./sheet";
import { type Detail, TimelineView } from "./timeline-view";

type Choice = "Approve" | "Decline" | "Developers" | "End users" | "Steer";
type Page = "main" | "evidence" | Choice;

interface Start {
  offline?: boolean;
  route?: Route;
  scenario?: Scenario;
  selected?: string;
}

const consequences: Record<Choice, string> = {
  Approve: "Allow this run to push docs/cli to origin.",
  Decline: "Skip the push and keep the draft.",
  Developers: "Continue writing for developers.",
  "End users": "Continue writing for end users.",
  Steer: "Only check internal redirects. Leave external URLs alone.",
};

function useNavigation(
  start: Start,
  setPage: (page: Page) => void,
  setId: (next: string) => void
) {
  const [history, setHistory] = useState<Route[]>([
    start.route ?? { view: "Activity" },
  ]);
  const route = history.at(-1) ?? { view: "Briefing" };
  const home = useCallback(() => setHistory([{ view: "Briefing" }]), []);
  const backPage = useCallback(
    () =>
      setHistory((items) =>
        items.length > 1 ? items.slice(0, -1) : [{ view: "Briefing" }]
      ),
    []
  );
  const replace = useCallback(
    (next: Route) => setHistory((items) => [...items.slice(0, -1), next]),
    []
  );
  const navigate = useCallback(
    (next: Route) => {
      if (next.view === "Activity") {
        setPage("main");
        if (next.event) {
          setId(next.event);
        }
      }
      setHistory((items) =>
        items.at(-1)?.view === next.view
          ? [...items.slice(0, -1), next]
          : [...items, next]
      );
    },
    [setPage, setId]
  );
  return {
    backPage,
    canGoBack: history.length > 1,
    home,
    navigate,
    replace,
    route,
  };
}

function OperationsHarness({ start }: { start: Start }) {
  const [size, setSize] = useState({ height: 24, width: 80 });
  const measure = useCallback(function measureFrame(this: BoxRenderable) {
    setSize({ height: this.height, width: this.width });
  }, []);
  const [scenario, setScenario] = useState<Scenario>(start.scenario ?? {});
  const [offline, setOffline] = useState(start.offline ?? false);
  const [owner, setOwner] = useState("foundry");
  const [id, setId] = useState(start.selected ?? "publish");
  const [page, setPage] = useState<Page>("main");
  const { route, home, backPage, navigate, replace, canGoBack } = useNavigation(
    start,
    setPage,
    setId
  );
  const lanes = workspaces(scenario);
  const all = lanes.flatMap((row) => row.events);
  const laneIndex = lanes.findIndex((row) =>
    row.events.some((event) => event.id === id)
  );
  const lane = lanes[laneIndex];
  const selected = all.find((event) => event.id === id);
  const padding = size.width >= 96 ? 3 : 1;
  const width = Math.max(0, size.width - 2 * padding);
  const compact = width < 102;

  const select = useCallback((next: string) => {
    setPage("main");
    setId(next);
  }, []);
  function reset() {
    setScenario(start.scenario ?? {});
    setOffline(start.offline ?? false);
    setOwner("foundry");
    select(start.selected ?? "publish");
  }
  function move(delta: number, vertical: boolean) {
    if (!lane) {
      return;
    }
    const next = vertical
      ? lanes[(laneIndex + delta + lanes.length) % lanes.length]?.focus
      : lane.events[
          (lane.events.findIndex((item) => item.id === id) +
            delta +
            lane.events.length) %
            lane.events.length
        ]?.id;
    if (next) {
      select(next);
    }
  }
  function matching(kind: Kind) {
    return all.filter((event) => event.kind === kind);
  }
  function jump(kind: Kind) {
    const items = matching(kind);
    const next =
      items[(items.findIndex((item) => item.id === id) + 1) % items.length];
    if (next) {
      select(next.id);
    }
  }
  function summary(kind: Kind, noun: string, color: string): Command[] {
    const count = matching(kind).length;
    return count
      ? [
          {
            color,
            key: "",
            label: `${count} ${noun}${count === 1 || kind === "live" || kind === "next" ? "" : "s"}`,
            run: () => jump(kind),
          },
        ]
      : [];
  }
  const summaries = [
    ...summary("ask", "decision", ink.ask),
    ...summary("failure", "failure", ink.failure),
    ...summary("live", "running", ink.live),
    ...summary("result", "result", ink.result),
    ...summary("next", compact ? "due" : "upcoming", ink.next),
  ];
  function commit(choice: Choice) {
    if (offline) {
      return;
    }
    if (choice === "Steer") {
      setScenario({ ...scenario, steered: true });
      select("review");
    } else if (choice === "Approve" || choice === "Decline") {
      setScenario({ ...scenario, publication: choice });
      select("report");
    } else {
      setScenario({ ...scenario, audience: choice });
      select("notes");
    }
  }
  const back: Command = {
    key: "escape",
    label: "Back",
    run: () => setPage("main"),
  };
  function actions(event: Moment) {
    const commands: Command[] = [];
    if (event.evidence) {
      commands.push({
        key: "return",
        label: event.id === "error" ? "Read log" : "Review diff",
        run: () => setPage("evidence"),
      });
    }
    commands.push(...controls(event));
    if (event.kind === "answered" || event.id === "diff") {
      commands.push({ key: "l", label: "Follow →", run: () => move(1, false) });
    }
    if (event.kind === "next" || event.kind === "failure") {
      commands.push({
        key: "p",
        label: "Previous event",
        run: () => move(-1, false),
      });
    }
    if (!commands.length) {
      commands.push({
        key: "return",
        label: "Next event",
        run: () => move(1, false),
      });
    }
    return commands;
  }
  function controls(event: Moment): Command[] {
    if (offline) {
      return [];
    }
    if (event.kind === "ask") {
      const choices: Choice[] =
        event.id === "publish"
          ? ["Approve", "Decline"]
          : ["Developers", "End users"];
      return choices.map((choice) => ({
        key: choice.charAt(0).toLowerCase(),
        label: choice,
        run: () => setPage(choice),
      }));
    }
    if (event.id !== "review" || event.kind !== "live" || scenario.steered) {
      return [];
    }
    return owner === "website"
      ? [{ key: "s", label: "Steer agent", run: () => setPage("Steer") }]
      : [
          {
            key: "w",
            label: "Control website",
            run: () => setOwner("website"),
          },
        ];
  }
  function inspect(event: Moment): Detail {
    if (page === "evidence" && event.evidence) {
      return {
        actions: [back],
        lines: event.evidence.lines,
        title: event.evidence.name,
      };
    }
    if (page !== "main" && page !== "evidence") {
      return {
        actions: [
          {
            key: "return",
            label: page === "Steer" ? "Send instruction" : "Confirm answer",
            run: () => commit(page),
          },
          back,
        ],
        lines: [consequences[page]],
        title: `${page} · ${lane?.name} / ${event.source}?`,
      };
    }
    const lines = [event.body];
    if (offline) {
      lines.push("Last update 14:30 · controls disabled");
    }
    return { actions: actions(event), lines, title: event.title };
  }
  const detail = selected && inspect(selected);
  const shortcuts: Command[] = [
    ...(matching("ask").length
      ? [
          {
            key: "n",
            label: compact ? "Next" : "Next decision",
            run: () => jump("ask"),
          },
        ]
      : []),
    {
      key: "o",
      label: offline ? "Reconnect" : "Disconnect",
      run: () => {
        setPage("main");
        setOffline(!offline);
      },
    },
    { key: "r", label: "Reset", run: reset },
    { key: "h", label: "Home", run: home },
    ...(canGoBack && page === "main"
      ? [{ key: "escape", label: "Back", run: backPage }]
      : []),
  ];
  useKeyboard((key) => {
    if (route.view !== "Activity" || key.ctrl || key.meta) {
      return;
    }
    const command = [...(detail?.actions ?? []), ...shortcuts].find(
      (item) => item.key === key.name
    );
    if (command) {
      command.run();
      return;
    }
    switch (key.name) {
      case "left":
        move(-1, false);
        break;
      case "right":
        move(1, false);
        break;
      case "up":
        move(-1, true);
        break;
      case "down":
        move(1, true);
        break;
      default:
        break;
    }
  });
  return (
    <box
      backgroundColor={ink.base}
      flexDirection="column"
      height="100%"
      onSizeChange={measure}
      paddingX={padding}
      paddingY={size.height >= 29 ? 1 : 0}
      width="100%"
    >
      {route.view === "Activity" ? (
        lane &&
        selected &&
        detail && (
          <TimelineView
            detail={detail}
            height={size.height}
            lanes={lanes}
            offline={offline}
            onSelect={select}
            owner={owner}
            selected={selected}
            shortcuts={shortcuts}
            summaries={summaries}
            width={width}
            workspace={lane.name}
          />
        )
      ) : (
        <Explorer
          back={backPage}
          context={{
            height: size.height - (size.height >= 29 ? 2 : 0),
            route,
            width,
          }}
          home={home}
          lanes={lanes}
          navigate={navigate}
          replace={replace}
        />
      )}
    </box>
  );
}

function render(start: Start) {
  return (renderer: Parameters<typeof renderResponsive>[0]) =>
    renderResponsive(renderer, <OperationsHarness start={start} />);
}

export default defineStories({
  component: "Operations",
  description:
    "Future operational concepts: horizontal multi-workspace Timeline, While-you-were-away Briefing, and Environments / Quality / Autonomy / Progress / Capacity / Health analytics. All data and actions are simulated.",
  title: "Next/Operations",
});

export const TimelineLive = story({
  description:
    "Horizontal multi-workspace time-ruler timeline. Review a diff, answer a request, or press n to cycle decisions.",
  name: "Timeline",
  render: render({}),
});

export const TimelineQuiet = story({
  description: "Completed work and upcoming schedules with no open decisions.",
  name: "Timeline quiet",
  render: render({
    scenario: { audience: "Developers", publication: "Approve", quiet: true },
    selected: "report",
  }),
});

export const TimelineOffline = story({
  description: "Inspect the last timeline snapshot, then reconnect with o.",
  name: "Timeline offline",
  render: render({ offline: true }),
});

export const Briefing = story({
  description:
    "While-you-were-away overview across operational dimensions (splits with the Timeline on wide terminals).",
  name: "Briefing",
  render: render({ route: { view: "Briefing" } }),
});

export const Environments = story({
  description: "Follow local and simulated remote workspaces into workflows.",
  name: "Environments",
  render: render({ route: { view: "Environments" } }),
});

export const Quality = story({
  description: "Inspect first-pass delivery, regressions and intervention.",
  name: "Quality",
  render: render({ route: { view: "Quality" } }),
});

export const Autonomy = story({
  description: "Compare delegation policies and sample the decision history.",
  name: "Autonomy",
  render: render({ route: { view: "Autonomy" } }),
});

export const Progress = story({
  description: "Trace delivery time, rework paths and approval gates.",
  name: "Progress",
  render: render({ route: { view: "Progress" } }),
});

export const Capacity = story({
  description: "Inspect provider windows, worker slots and sandbox occupancy.",
  name: "Capacity",
  render: render({ route: { view: "Capacity" } }),
});

export const Health = story({
  description: "Follow failing monitor check history into timeline logs.",
  name: "Health",
  render: render({ route: { view: "Health" } }),
});
