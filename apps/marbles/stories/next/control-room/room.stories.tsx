import type { BoxRenderable, ScrollBoxRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useCallback, useMemo, useRef, useState } from "react";
import { defineStories, story } from "textbook-sh";
import { type Replay, ReplayKeys } from "../../views/replay-keys";
import { ActivityFeed } from "../activity-feed/activity-feed";
import { useFeed } from "../activity-feed/use-feed";
import { ink } from "../control/ink";
import { renderResponsive } from "../responsive-frame";
import { currentRun, type RunId } from "../workflow/docs-refresh";
import { useDocsRefresh } from "../workflow/use-docs-refresh";
import { Workflow } from "../workflow/workflow";
import { Band, bandData } from "./band";
import {
  artifactItems,
  Collection,
  libraryItems,
  type Resource,
} from "./collection";
import { Home, layout, type Open, type Page, pages } from "./dashboard";
import { Lab } from "./lab";
import { type Destination, searchItems } from "./navigation";
import type { Selection } from "./parts";
import { forScope, type Portfolio, views } from "./projects";
import { Queue } from "./queue";
import { Insights, Usage } from "./reports";
import { availableAgents, Resources } from "./resources";
import { Pareto, ProjectPanel } from "./ribbon";
import { SearchOverlay, searchKey, useSearch } from "./search";
import { Footer, Header, Settings, settings } from "./shell";
import { type Trial, trials } from "./trials";
import { type Work, workNow } from "./work";
import { useWorkspace, WorkspaceOverlay } from "./workspace";

const pairs: Partial<Record<Page, Page>> = {
  a: "r",
  b: "c",
  c: "p",
  insights: "l",
  p: "b",
  q: "t",
  r: "a",
  t: "q",
  usage: "c",
} as const;
function Panel({
  model,
  band,
  experiments,
  page,
  work,
  caseIndex,
  open,
  library,
  artifacts,
  preferences,
  toggle,
  ...selection
}: Selection & {
  open: Open;
  library: Resource[];
  artifacts: Resource[];
  preferences: boolean[];
  toggle: (i: number) => void;
  model: Portfolio;
  band: ReturnType<typeof bandData>;
  experiments: Trial[];
  page: Page;
  work: Work[];
  caseIndex: number;
}) {
  switch (page) {
    case "library":
    case "artifacts":
      return (
        <Collection
          {...selection}
          items={page === "library" ? library : artifacts}
          title={pages[page]}
        />
      );
    case "settings":
      return (
        <Settings
          index={selection.index}
          toggle={toggle}
          values={preferences}
        />
      );
    case "usage":
      return <Usage model={model} open={open} width={selection.width} />;
    case "insights":
      return <Insights model={model} open={open} width={selection.width} />;
    case "b":
      return <Band {...selection} model={band} />;
    case "p":
      return <ProjectPanel model={model} {...selection} />;
    case "c":
      return <Pareto ledger={model.rows} {...selection} />;
    case "q":
    case "t":
      return <Queue {...selection} time={page === "t"} work={work} />;
    case "r":
    case "a":
      return (
        <Resources
          workspaces={model.reports.map((row) => row.project)}
          {...selection}
          byAgent={page === "a"}
          work={work}
        />
      );
    case "l":
      return (
        <Lab {...selection} caseIndex={caseIndex} experiments={experiments} />
      );
    default:
      return null;
  }
}
function Studio({ start, palette }: { start: Page; palette?: string }) {
  const [size, setSize] = useState({ height: 30, width: 76 });
  const measure = useCallback(function resize(this: BoxRenderable) {
    setSize({ height: this.height, width: this.width });
  }, []);
  const [page, setPage] = useState<Page>(start);
  const [index, setIndex] = useState(0);
  const [caseIndex, setCase] = useState(0);
  const scroll = useRef<ScrollBoxRenderable>(null);
  const [previous, setPrevious] = useState<Page>("home");
  const [preferences, setPreferences] = useState([true, true]);
  const search = useSearch(palette);
  const searching = search.query !== undefined;
  const select = useCallback((i: number) => {
    setIndex(i);
    setCase(0);
    scroll.current?.scrollTo(0);
  }, []);
  const toggle = useCallback(
    (i: number) => {
      select(i);
      setPreferences((prev) =>
        prev.map((value, n) => (n === i ? !value : value))
      );
    },
    [select]
  );
  const [run, setRun] = useState<{ id: RunId; visit: number }>();
  const enterRun = useCallback(
    (id: RunId) => setRun((last) => ({ id, visit: (last?.visit ?? 0) + 1 })),
    []
  );
  const closeRun = useCallback(() => setRun(undefined), []);
  const menu = useWorkspace(start === "home" ? "foundry" : "all", (): void => {
    select(0);
    closeRun();
    docs.setEditing(false);
    feed.props.onFilter("All");
  });
  const { scope } = menu;
  const feed = useFeed(
    !(run || searching) && page === "home" && menu.cursor === undefined,
    scope
  );
  const docs = useDocsRefresh(feed);
  const model = useMemo(() => forScope(scope), [scope]);
  const { reports } = model;
  const band = bandData(reports);
  const projects = reports.map((row) => row.project);
  const agents = availableAgents(projects);
  const experiments = trials.filter(
    (t) => scope === "all" || scope === t.project
  );
  const work = workNow(feed.items, docs.current).filter(
    (row) => scope === "all" || row.project === scope
  );
  const library = libraryItems(scope, projects, work);
  const artifacts = artifactItems(scope, feed.items);
  const matches = searchItems(
    { agents, artifacts, band, library, projects, scopes: menu.options, work },
    search.query ?? ""
  );
  const { width, height } = size;
  const [showWork = true, showHints = true] = preferences;
  const { feedWidth, split } = layout(width, height, showWork);
  const count = {
    a: agents.length,
    artifacts: artifacts.length,
    b: band.items.length,
    c: views.length,
    home: 0,
    insights: 0,
    l: experiments.length,
    library: library.length,
    p: reports.length,
    q: work.length,
    r: reports.length,
    settings: settings.length,
    t: work.length,
    usage: 0,
  }[page];
  const open: Open = useCallback(
    (next: Page, position = 0) => {
      closeRun();
      docs.setEditing(false);
      setPrevious(next === "settings" && page !== "settings" ? page : "home");
      setPage(next);
      select(position);
    },
    [page, select, closeRun, docs.setEditing]
  );
  const homeOpen: Open = useCallback(
    (next, position) => {
      if (
        next === "q" &&
        position !== undefined &&
        work[position]?.run === currentRun
      ) {
        enterRun(currentRun);
      } else {
        open(next, position);
      }
    },
    [open, work, enterRun]
  );
  const other = pairs[page];
  const back = useCallback(() => open(previous), [open, previous]);
  const showSettings = useCallback(
    () => (page === "settings" ? back() : open("settings")),
    [page, open, back]
  );
  const showSearch = useCallback(() => {
    menu.close();
    search.change(searching ? undefined : "");
  }, [menu.close, search.change, searching]);
  const visit = useCallback(
    (item: Destination) => {
      if (item.scope) {
        menu.choose(menu.options.indexOf(item.scope));
      }
      if (item.filter) {
        feed.props.onFilter(item.filter);
      }
      if (item.run) {
        docs.setEditing(false);
        enterRun(item.run);
      } else if (item.page) {
        open(item.page, item.index);
      }
      search.change();
    },
    [
      menu.choose,
      menu.options,
      open,
      search.change,
      feed.props.onFilter,
      enterRun,
      docs.setEditing,
    ]
  );
  const flip = useCallback(() => {
    if (other) {
      open(other, page === "q" || page === "t" ? index : 0);
    }
  }, [index, page, open, other]);
  function navigate(name: string) {
    if (!count) {
      return;
    }
    const d = name === "up" || name === "left" ? -1 : 1;
    if (page === "l" && (name === "up" || name === "down")) {
      setCase((caseIndex + d + 6) % 6);
    } else {
      select((index + d + count) % count);
    }
  }
  function pageKey(name: string) {
    switch (name) {
      case "return":
        if ((page === "q" || page === "t") && work[index]?.run === currentRun) {
          enterRun(currentRun);
        }
        if (page === "settings") {
          toggle(index);
        }
        if (page === "usage" || page === "insights") {
          flip();
        }
        break;
      case "pagedown":
        scroll.current?.scrollBy(1, "viewport");
        break;
      case "pageup":
        scroll.current?.scrollBy(-1, "viewport");
        break;
      case "tab":
        flip();
        break;
      case "up":
      case "down":
      case "left":
      case "right": {
        navigate(name);
        break;
      }
      default:
        break;
    }
  }
  useKeyboard((key) => {
    if (key.ctrl || key.meta || key.super) {
      if (key.name === "k") {
        key.preventDefault();
        showSearch();
      }
      return;
    }
    if (searching) {
      searchKey(key, search, matches, visit);
      return;
    }
    if (run && docs.editing && menu.cursor === undefined) {
      return;
    }
    if (key.sequence === "/" || key.name === "/") {
      key.preventDefault();
      showSearch();
      return;
    }
    if (menu.handle(key.name)) {
      return;
    }
    if (run) {
      return;
    }
    pageShortcut(key.name);
  });
  function pageShortcut(name: string) {
    if (name === "escape") {
      back();
      return;
    }
    if (name.length === 1 && Object.hasOwn(pages, name)) {
      open(name as Page);
      return;
    }
    if (page === "home") {
      return;
    }
    pageKey(name);
  }
  return (
    <box backgroundColor={ink.base} height="100%" paddingX={1} width="100%">
      <box height="100%" onSizeChange={measure} width="100%">
        <Header
          menu={menu}
          onSearch={showSearch}
          onSettings={showSettings}
          width={width}
        />
        <box flexBasis={0} flexGrow={1} minHeight={0}>
          {run && (
            <Workflow
              demo={docs}
              enabled={!searching && menu.cursor === undefined}
              exit={closeRun}
              height={height}
              hints={showHints}
              initial={run.id}
              key={run.visit}
              width={width}
            />
          )}
          {!run && page === "home" && (
            <Home
              feed={
                <ActivityFeed
                  {...feed.props}
                  compact
                  hideScrollbar={split}
                  width={feedWidth}
                />
              }
              height={height}
              menu={menu}
              model={model}
              open={homeOpen}
              showWork={showWork}
              width={width}
              work={work}
            />
          )}
          {!run && page !== "home" && (
            <scrollbox
              contentOptions={{ paddingRight: 1 }}
              flexGrow={1}
              marginTop={height >= 14 ? 1 : 0}
              minHeight={0}
              ref={scroll}
              scrollX={false}
              verticalScrollbarOptions={{
                showArrows: false,
                trackOptions: {
                  backgroundColor: ink.base,
                  foregroundColor: ink.rule,
                },
              }}
              wrapperOptions={{ flexBasis: 0 }}
            >
              <Panel
                artifacts={artifacts}
                band={band}
                caseIndex={caseIndex}
                experiments={experiments}
                index={index}
                library={library}
                model={model}
                open={open}
                page={page}
                preferences={preferences}
                select={select}
                toggle={toggle}
                width={Math.max(8, width - 2)}
                work={work}
              />
            </scrollbox>
          )}
        </box>
        {!run && (
          <Footer
            back={back}
            hint={
              (page === "q" || page === "t") && work[index]?.run === currentRun
                ? `↵ Open run   ${hint(page, other, width)}`
                : hint(page, other, width)
            }
            page={page}
            showHints={showHints}
            width={width}
          />
        )}
        <WorkspaceOverlay menu={menu} width={width} />
        {searching && (
          <SearchOverlay
            height={height}
            matches={matches}
            run={visit}
            search={search}
            width={width}
          />
        )}
      </box>
    </box>
  );
}
function hint(page: Page, other: Page | undefined, width: number) {
  if (page === "home") {
    return width >= 55 ? "←→ Filter    ↵ Open    / Search" : "/ Search";
  }
  if (page === "settings") {
    return "↑↓ Select   ↵ Toggle";
  }
  if (page === "l") {
    return "←→ Trial   ↑↓ Case";
  }
  if (other) {
    return `tab ${pages[other]}`;
  }
  return "↑↓ Select";
}
function example(name: string, start: Page, description: string) {
  return story({
    description,
    name,
    render: (renderer) => renderResponsive(renderer, <Studio start={start} />),
  });
}
export default defineStories({
  component: "ControlRoom",
  description:
    "Simulated operations across four projects. Esc returns to the dashboard. Use PgUp and PgDn for short panes.",
  title: "Next/Control room",
});
export const Dashboard = example(
  "Dashboard",
  "home",
  "Use ⌘K, Ctrl+K or / to search and open pages. Press w to change workspace."
);
export const Mix = example(
  "Project ribbon",
  "p",
  "Select a project with the arrows. Tab opens task spend, then cost drivers."
);
export const Costs = example(
  "Cost drivers",
  "c",
  "Use the arrows to change the cost grouping."
);
export const QueueBoard = example(
  "Work",
  "q",
  "Select a task to follow its run and jobs. Tab changes the time view."
);
export const Horizon = example(
  "Work horizon",
  "t",
  "Observed work and scheduled starts around 14:30. Tab returns to the queue."
);
export const Catalog = example(
  "Infrastructure",
  "r",
  "Follow a workspace to its runtime, sandbox pool, agents and catalog."
);
export const Agents = example(
  "Agent coverage",
  "a",
  "Look up an agent across workspaces and see its current assignments."
);
export const Experiments = example(
  "Workflow experiments",
  "l",
  "Left and right select a change. Up and down compare a saved case across both versions."
);
export const Spend = example(
  "Task spend",
  "b",
  "Each segment is a share of spend. Select a letter below or use the arrows to see task outcomes and agent charges."
);

export const Search = story({
  description:
    "Search the workspace or select a page with the arrows and Enter.",
  name: "Command menu",
  render: (renderer) =>
    renderResponsive(renderer, <Studio palette="" start="home" />),
});
export const Peek = story({
  description:
    "Space previews a search result. Browse with ↑↓, open with Enter or return to search with Esc.",
  name: "Resource preview",
  render: (renderer) =>
    renderResponsive(renderer, <Studio palette="doc" start="home" />),
});
export const Library = example(
  "Library",
  "library",
  "Browse workflows, agents, skills and triggers."
);
export const Artifacts = example(
  "Artifacts",
  "artifacts",
  "Inspect published files and their source workflows."
);
export const UsagePage = example(
  "Usage",
  "usage",
  "Review spend and agent time by provider and agent."
);
export const InsightsPage = example(
  "Insights",
  "insights",
  "Review delivery outcomes and compare workflow changes."
);
export const Preferences = example(
  "Settings",
  "settings",
  "Adjust this session’s dashboard and shortcut hints."
);

function dashboardState(name: string, description: string, replay: Replay) {
  return story({
    description,
    name,
    render: (renderer) =>
      renderResponsive(
        renderer,
        <ReplayKeys replay={replay}>
          <Studio start="home" />
        </ReplayKeys>
      ),
  });
}
export const GlobalDashboard = dashboardState(
  "Dashboard · Global",
  "Compare activity across workspaces. Press w to change scope.",
  { keys: ["w", "up", "return"], shows: "10 tasks" }
);
export const WorkspacePicker = dashboardState(
  "Dashboard · Workspace picker",
  "Use ↑↓ to select a workspace. Enter switches scope and Esc dismisses the picker.",
  { keys: ["w"], shows: "4 workspaces" }
);
export const Approval = dashboardState(
  "Dashboard · Approval",
  "Review the permission request in place. Search for R-214 to follow the same run.",
  { keys: ["return"], shows: "1 Approve once" }
);
export const Result = dashboardState(
  "Dashboard · Result",
  "Follow the three completed steps. Enter folds the result.",
  { keys: ["down", "down", "return"], shows: "Builder added a replay guard" }
);
export const NarrowDashboard = story({
  description:
    "Workspace at up to 44 columns. Open Work through search when In progress collapses.",
  name: "Dashboard · Narrow",
  render: (renderer) =>
    renderResponsive(
      renderer,
      <box height="100%" maxWidth={44} width="100%">
        <Studio start="home" />
      </box>
    ),
});
