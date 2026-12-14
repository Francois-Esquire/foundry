import type { BoxRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useCallback, useState } from "react";
import { defineStories, story } from "textbook-sh";
import { LIBRARY_ITEMS, matchesScope } from "../fixtures";
import { renderResponsive } from "../responsive-frame";
import type {
  LibraryRecentRun,
  ProtoLibraryItem,
  WorkspaceScopeId,
} from "../types";
import { LibraryInspector } from "./library-inspector";
import { LibraryList } from "./library-list";

const SPLIT_WIDTH = 96;

const MIXED_RUNS: readonly LibraryRecentRun[] = [
  {
    cost: "$0.14",
    elapsed: "41s",
    id: "r-running",
    started: "2m ago",
    status: "running",
  },
  {
    cost: "$0.19",
    elapsed: "2m 04s",
    id: "r-waiting",
    started: "6m ago",
    status: "waiting",
  },
  {
    cost: "$0.42",
    elapsed: "1m 18s",
    id: "r-complete",
    started: "18m ago",
    status: "complete",
  },
  {
    elapsed: "9s",
    id: "r-failed",
    started: "1h ago",
    status: "failed",
  },
  {
    elapsed: "0s",
    id: "r-queued",
    started: "just now",
    status: "queued",
  },
];

interface SkillsLibraryHarnessProps {
  readonly initialLaunchNotice?: string;
  readonly initialSelectedId?: string;
  readonly items: readonly ProtoLibraryItem[];
  readonly scope: WorkspaceScopeId;
  readonly title?: string;
}

function SkillsLibraryHarness({
  initialLaunchNotice,
  initialSelectedId,
  items,
  scope,
  title,
}: SkillsLibraryHarnessProps) {
  const [width, setWidth] = useState(120);
  const measure = useCallback(function measureSplit(this: BoxRenderable) {
    setWidth(this.width);
  }, []);
  const [selectedId, setSelectedId] = useState<string | undefined>(
    initialSelectedId ?? items[0]?.id
  );
  const [launchNotice, setLaunchNotice] = useState<string | undefined>(
    initialLaunchNotice
  );

  const selectedIndex = Math.max(
    0,
    selectedId ? items.findIndex((item) => item.id === selectedId) : 0
  );
  const selected = items[selectedIndex];

  const move = useCallback(
    (delta: number) => {
      if (items.length === 0) {
        return;
      }
      const next = items[(selectedIndex + delta + items.length) % items.length];
      if (next) {
        setSelectedId(next.id);
        setLaunchNotice(undefined);
      }
    },
    [items, selectedIndex]
  );

  const handleLaunch = useCallback((target: ProtoLibraryItem) => {
    if (!target.launchable) {
      return;
    }
    const verb = target.kind === "trigger" ? "Triggered" : "Launched";
    setLaunchNotice(`${verb} ${target.name}`);
  }, []);

  useKeyboard((key) => {
    if (key.ctrl || key.meta) {
      return;
    }
    if (key.name === "up" || key.name === "k") {
      move(-1);
    } else if (key.name === "down" || key.name === "j") {
      move(1);
    } else if (key.name === "r" && selected?.launchable) {
      handleLaunch(selected);
    }
  });

  const sideBySide = width >= SPLIT_WIDTH;

  return (
    <box
      flexDirection={sideBySide ? "row" : "column"}
      flexGrow={1}
      gap={1}
      minHeight={0}
      minWidth={0}
      onSizeChange={measure}
    >
      <box
        flexDirection="column"
        flexGrow={1}
        minHeight={0}
        minWidth={0}
        width={sideBySide ? "46%" : "100%"}
      >
        <LibraryList
          active
          emptyMessage="No library items match the current workspace scope."
          items={items}
          onSelectItem={setSelectedId}
          scope={scope}
          selectedId={selected?.id}
          title={title}
        />
      </box>
      <box
        flexDirection="column"
        flexGrow={1}
        minHeight={0}
        minWidth={0}
        width={sideBySide ? "54%" : "100%"}
      >
        <LibraryInspector
          active={false}
          item={selected}
          launchNotice={launchNotice}
          onLaunch={handleLaunch}
        />
      </box>
    </box>
  );
}

function renderSkillsLibrary(props: SkillsLibraryHarnessProps) {
  return (renderer: Parameters<typeof renderResponsive>[0]) =>
    renderResponsive(renderer, <SkillsLibraryHarness {...props} />, {
      padded: true,
    });
}

const DOCS_WITH_MIXED_RUNS: readonly ProtoLibraryItem[] = LIBRARY_ITEMS.filter(
  (item) => item.id === "lib-wf-docs"
).map((item) => ({
  ...item,
  recentRuns: MIXED_RUNS,
}));

export default defineStories({
  component: "SkillsLibrary",
  description:
    "Future Library exploration: browsing Global (~/.foundry) vs Workspace skills, agents, workflows & triggers with inline RecentRunsList detail.",
  title: "Next/Skills Library",
});

export const BrowseAll = story({
  description:
    "Interactive split Library showing Global (~/.foundry) and Workspace badges with live detail inspector and #skills metadata.",
  name: "Browse & inspect",
  render: renderSkillsLibrary({
    initialSelectedId: "lib-agent-reviewer",
    items: LIBRARY_ITEMS,
    scope: "all",
  }),
});

export const SkillsBrowser = story({
  description:
    "Workspace (.foundry/skills) and Global (~/.foundry/skills) read-only skills with auto-loaded preview and empty standalone runs state.",
  name: "Skills (Global & local)",
  render: renderSkillsLibrary({
    items: LIBRARY_ITEMS.filter((item) => item.kind === "skill"),
    scope: "all",
    title: "Skills · 2 items",
  }),
});

export const ScopedFoundry = story({
  description:
    "Scoped to foundry while keeping Global (~/.foundry) agents and skills visible alongside workspace-local definitions.",
  name: "Workspace + Global scope",
  render: renderSkillsLibrary({
    initialSelectedId: "lib-skill-opentui",
    items: LIBRARY_ITEMS.filter((item) =>
      matchesScope(item.workspaceId, "ws-foundry")
    ),
    scope: "ws-foundry",
    title: "foundry + Global · 5 items",
  }),
});

export const DetailWithRecentRuns = story({
  description:
    "Library detail with inline RecentRunsList covering all five run statuses (running, waiting, complete, failed, queued) and launch confirmation.",
  name: "Detail with recent runs",
  render: renderSkillsLibrary({
    initialLaunchNotice: "Launched Docs Refresh",
    initialSelectedId: "lib-wf-docs",
    items: DOCS_WITH_MIXED_RUNS,
    scope: "ws-foundry",
  }),
});
