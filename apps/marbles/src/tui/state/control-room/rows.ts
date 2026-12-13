import type { ListItem } from "~/components/blocks/control-room/list";
import type { WorkspaceSummary } from "~/model/connection";
import type { DashboardSnapshot, RunSnapshot } from "~/model/dashboard";
import { isTerminal } from "~/model/run-status";
import type { UsageGroup } from "~/model/usage";
import {
  type DashboardSelection,
  flattenSteps,
  runSelection,
  selectionKey,
  triggerSelection,
} from "../dashboard-model";
import { workspaceRows } from "../dashboard-rows";
import { type CatalogSelection, scopedRuns } from "../dashboard-tree";
import { feedKey, feedMeta } from "../feed-model";
import { duration, operatingStats, workflowRankings } from "../operating-model";
import { costCell, costLabel, tokensLabel } from "../usage-format";
import type { Resource } from "./inventory";
import {
  type Destination,
  type Page,
  pageOrder,
  pages,
  type Search,
} from "./navigation";
import { signal } from "./workflow";

type Color =
  | "primary"
  | "accent"
  | "info"
  | "secondary"
  | "error"
  | "warning"
  | "mutedForeground";
export interface RoomRow extends ListItem {
  readonly linkedRun?: DashboardSelection;
  readonly target: Destination;
}
function row(
  key: string,
  title: string,
  meta: string,
  note: string,
  target: Destination = { key, kind: "detail" },
  color: Color = "info",
  mark = "●"
): RoomRow {
  return { color, key, mark, meta, note, target, title };
}
function inspect(
  selection: DashboardSelection,
  title: string,
  meta: string,
  note: string
) {
  return row(selectionKey(selection), title, meta, note, {
    kind: "inspect",
    selection,
  });
}
function runRow(run: RunSnapshot): RoomRow {
  const state = signal(run);
  const steps = flattenSteps(run.steps).map(({ step }) => step);
  const current =
    steps.findLast((step) => step.attention) ??
    steps.findLast((step) => step.status === "running") ??
    steps.find((step) => step.error);
  const work = current?.work?.[0];
  const actor = work?.kind === "agent" ? work.agent : work?.command;
  const path =
    steps.length > 1
      ? steps
          .slice(0, 10)
          .map((step) => signal(step).mark)
          .join("─")
      : "";
  const progress = [path, current?.name, actor].filter(Boolean).join("  ");
  return {
    ...inspect(
      runSelection(run),
      run.name,
      `${state.label} · ${run.elapsed}`,
      [run.workspace?.name, run.id, run.error ?? run.started]
        .filter(Boolean)
        .join(" · ")
    ),
    ...state,
    progress,
  };
}
function library(snapshot: DashboardSnapshot) {
  return snapshot.definitions.map((item) =>
    inspect(
      { id: item.id, kind: "definition" },
      item.name,
      item.kind,
      item.description
    )
  );
}
function horizon(snapshot: DashboardSnapshot) {
  return snapshot.triggers
    .toSorted(
      (a, b) =>
        (a.nextAt ?? Number.POSITIVE_INFINITY) -
        (b.nextAt ?? Number.POSITIVE_INFINITY)
    )
    .map((item) =>
      inspect(
        triggerSelection(item),
        item.name,
        item.next ?? item.status,
        [item.workspace?.name, item.kind, item.description]
          .filter(Boolean)
          .join(" · ")
      )
    );
}
export const filters = [
  "All",
  "Approvals",
  "Results",
  "Activity",
  "Feedback",
  "Artifacts",
];
function postStyle(item: DashboardSnapshot["feed"][number]): [Color, string] {
  if (item.input?.status === "open") {
    return item.input.mode === "approval"
      ? ["warning", "◆"]
      : ["secondary", "?"];
  }
  if (item.input) {
    return ["secondary", "◇"];
  }
  if (item.kind === "result") {
    return ["info", "├─╮"];
  }
  return item.media.length ? ["info", "▤"] : ["accent", "◉"];
}
type Post = DashboardSnapshot["feed"][number];
function priority(item: Post) {
  if (item.input?.status !== "open") {
    return 0;
  }
  return item.input.mode === "approval" ? 2 : 1;
}
function postLines(item: Post, run?: RunSnapshot) {
  const lines: string[] = [];
  if (item.kind === "result" && run) {
    for (const step of run.steps) {
      lines.push(`${signal(step).mark} ${step.name} · ${signal(step).label}`);
    }
  }
  for (const media of item.media) {
    lines.push(`▤ ${media.name || media.path}`);
  }
  if (item.input?.answer) {
    lines.push(`✓ ${item.input.answer}`);
  }
  if (item.input?.note) {
    lines.push(item.input.note);
  }
  if (item.input?.status === "open") {
    lines.push(...(item.input.choices ?? []));
  }
  return lines;
}
const MARKUP = /\*\*|`/g;
function indexPostedRuns(snapshot: DashboardSnapshot) {
  const runs = new Map<string, RunSnapshot>();
  const owners = new Map<string, string | null>();
  if (!snapshot.workspaceId) {
    for (const post of snapshot.feed) {
      const owner = owners.get(post.run);
      owners.set(
        post.run,
        owner === undefined || owner === post.workspace.id
          ? post.workspace.id
          : null
      );
    }
    for (const run of snapshot.runs) {
      if (run.workspace) {
        owners.set(run.id, null);
      }
    }
  }
  for (const run of snapshot.runs) {
    const owner =
      run.workspace?.id ?? snapshot.workspaceId ?? owners.get(run.id);
    if (owner) {
      runs.set(JSON.stringify([owner, run.id]), run);
    }
  }
  return runs;
}
function posts(
  snapshot: DashboardSnapshot,
  global: boolean,
  filter = 0
): RoomRow[] {
  const runs = indexPostedRuns(snapshot);
  return snapshot.feed
    .filter(
      (item) =>
        global ||
        !snapshot.workspaceId ||
        item.workspace.id === snapshot.workspaceId
    )
    .filter((item) => {
      switch (filter) {
        case 1:
          return item.input?.mode === "approval";
        case 2:
          return item.kind === "result";
        case 3:
          return item.kind === "milestone";
        case 4:
          return item.kind === "input" && item.input?.mode !== "approval";
        case 5:
          return item.media.length > 0;
        default:
          return true;
      }
    })
    .toSorted(
      (a, b) =>
        priority(b) - priority(a) || b.postedAt.localeCompare(a.postedAt)
    )
    .map((item) => {
      const key = feedKey(item);
      const open = item.input?.status === "open";
      const meta =
        open && item.input?.mode === "approval"
          ? "approval"
          : feedMeta(item).label;
      const source = global
        ? `${item.workspace.name} / ${item.definition}`
        : item.definition;
      const result = item.kind === "result";
      const attached = item.media.length > 0;
      const [color, mark] = postStyle(item);
      const body = item.body.replace(MARKUP, "").trim();
      const run = runs.get(JSON.stringify([item.workspace.id, item.run]));
      const linkedRun = run && runSelection(run);
      return {
        ...row(
          key,
          item.title,
          `${meta} · ${source}`,
          body
            .split("\n")
            .find((line) => line.trim() && !line.startsWith("#")) ??
            item.definition,
          { key, kind: "post" },
          color,
          mark
        ),
        linkedRun,
        post: {
          at: item.posted,
          attached,
          body,
          lines: postLines(item, linkedRun ? run : undefined),
          loop: result,
          pending: open,
        },
      };
    });
}
const colors = ["info", "accent", "secondary", "warning"] as const;
function segmentColor(i: number) {
  return colors[i % colors.length] ?? "info";
}
function pricedUsd(total?: UsageGroup["total"]) {
  if (!total) {
    return;
  }
  const amounts = [...total.reported, ...total.estimated].filter(
    (line) => line.currency === "USD"
  );
  return amounts.length
    ? amounts.reduce((sum, x) => sum + x.amount, 0)
    : undefined;
}
function usageRows(groups: readonly UsageGroup[], kind = "Agent") {
  return groups.map(({ id, total }, i) => ({
    ...row(
      id,
      id,
      costCell(total) || "—",
      `${kind} · ${costLabel(total)} · ${tokensLabel(total)}`
    ),
    amount: pricedUsd(total),
    color: segmentColor(i),
    key: JSON.stringify([kind, id]),
    target: { key: JSON.stringify([kind, id]), kind: "detail" as const },
  }));
}
function costs(snapshot: DashboardSnapshot) {
  const { spend } = workflowRankings(snapshot);
  const total = spend.reduce((amount, item) => amount + item.amount, 0);
  let sum = 0;
  return spend.map((item, i) => {
    sum += item.amount;
    const share =
      total > 0 ? ` · ${Math.round((100 * sum) / total)}% cumulative` : "";
    return {
      ...row(
        item.id,
        item.name,
        costCell(item.cost),
        `Ranked USD spend${share} · ${costLabel(item.cost)}`
      ),
      amount: item.amount,
      color: segmentColor(i),
    };
  });
}
export function projects(snapshot: DashboardSnapshot) {
  const groups = new Map<string, RunSnapshot[]>();
  for (const run of snapshot.runs) {
    const id = run.workspace?.id ?? snapshot.workspaceId ?? snapshot.workspace;
    const group = groups.get(id) ?? [];
    group.push(run);
    groups.set(id, group);
  }
  return [...groups].map(([id, runs], i) => {
    const { counts } = operatingStats(runs);
    return {
      ...row(
        id,
        runs[0]?.workspace?.name ?? snapshot.workspace,
        `${runs.length} runs`,
        `${counts.complete} complete · ${counts.failed} failed · ${counts.running} running · ${counts.waiting} waiting`
      ),
      amount: runs.length,
      color: segmentColor(i),
    };
  });
}
function comparisons(snapshot: DashboardSnapshot) {
  const previous = new Map<string, RunSnapshot>();
  return snapshot.runs
    .filter((run) => !run.workspace && isTerminal(run.status))
    .toSorted((a, b) => (a.timing?.createdAt ?? 0) - (b.timing?.createdAt ?? 0))
    .flatMap((run) => {
      const last = previous.get(run.definitionId);
      previous.set(run.definitionId, run);
      if (!last) {
        return [];
      }
      return [
        {
          ...runRow(run),
          note: `${last.id} · ${last.status} · ${last.elapsed}  →  ${run.id} · ${run.status} · ${run.elapsed}`,
        },
      ];
    })
    .reverse();
}
function resourcePage(item: Resource): Page {
  if (item.kind === "Agent") {
    return "agents";
  }
  return item.kind === "Artifact" ? "artifacts" : "infrastructure";
}
function agentRows(snapshot: DashboardSnapshot, items: readonly Resource[]) {
  const recorded = usageRows(snapshot.usage?.byAgent ?? []);
  const registered = inventoryRows(items);
  const names = new Set(registered.map((item) => item.title));
  return [
    ...registered.map((item) => {
      const usage = recorded.find((entry) => entry.title === item.title);
      if (!usage) {
        return item;
      }
      return {
        ...item,
        meta: `Registered · ${usage.meta}`,
        note: `${item.note} · ${usage.note}`,
      };
    }),
    ...recorded.filter((item) => !names.has(item.title)),
  ];
}
const resourceMarks = {
  Agent: ["secondary", "◉"],
  Artifact: ["info", "▤"],
  Sandbox: ["accent", "◇"],
  Session: ["info", "◌"],
} as const;
function inventoryRows(items: readonly Resource[]) {
  return items.map((item) => {
    const key = JSON.stringify([item.kind, item.workspace, item.id]);
    return row(
      key,
      item.title,
      `${item.kind} · ${item.status}`,
      `${item.id} · ${item.description}`,
      {
        key,
        kind: "detail",
        page: resourcePage(item),
      },
      item.status === "failed" ? "error" : resourceMarks[item.kind][0],
      resourceMarks[item.kind][1]
    );
  });
}

export function pageRows(
  page: Page,
  snapshot: DashboardSnapshot,
  global: boolean,
  resources: readonly Resource[],
  filter?: CatalogSelection,
  section = 0
): RoomRow[] {
  switch (page) {
    case "dashboard":
    case "activity": {
      const entries = posts(snapshot, global, section);
      if (section !== 0 && section !== 3) {
        return entries;
      }
      const reported = new Set(
        entries.map((item) => item.linkedRun && selectionKey(item.linkedRun))
      );
      return [
        ...entries,
        ...snapshot.runs
          .filter(
            (run) =>
              isTerminal(run.status) &&
              !reported.has(selectionKey(runSelection(run)))
          )
          .map(runRow),
      ];
    }
    case "work":
      return scopedRuns(snapshot, filter)
        .toSorted(
          (a, b) => Number(isTerminal(a.status)) - Number(isTerminal(b.status))
        )
        .map(runRow);
    case "horizon":
      return horizon(snapshot);
    case "library":
      return [...library(snapshot), ...horizon(snapshot)];
    case "artifacts":
    case "infrastructure":
      return inventoryRows(resources);
    case "agents":
      return agentRows(snapshot, resources);
    case "usage":
      return [
        ...usageRows(snapshot.usage?.byWorkflow ?? [], "Workflow"),
        ...usageRows(snapshot.usage?.byAgent ?? []),
      ];
    case "costs":
      return costs(snapshot);
    case "tasks":
      return snapshot.runs
        .filter((run) => run.usage && !run.workspace)
        .map((run) => ({
          ...runRow(run),
          amount: pricedUsd(run.usage),
          meta: costCell(run.usage),
          note: `${run.id} · ${costLabel(run.usage)}`,
        }));
    case "mix":
      return projects(snapshot);
    case "insights":
      return workflowRankings(snapshot).elapsed.map((item) => ({
        ...row(
          item.id,
          item.name,
          duration(item.ms),
          `${item.runs} timed runs · ${duration(item.ms / item.runs)} mean duration`
        ),
        amount: item.ms,
      }));
    case "compare":
      return comparisons(snapshot);
    default:
      return [];
  }
}
export function inProgress(snapshot: DashboardSnapshot) {
  const runs = snapshot.runs
    .filter((run) => !isTerminal(run.status))
    .map(runRow);
  const schedules = horizon({
    ...snapshot,
    triggers: snapshot.triggers.filter((t) => t.next && t.status === "waiting"),
  }).slice(0, 2);
  return [
    ...runs,
    ...schedules.map((item) => ({
      ...item,
      color: "secondary" as const,
      mark: "◷",
      meta: `Up next · ${item.meta}`,
    })),
  ];
}

const SPACE = /\s+/;
export function searchRows(
  search: Search,
  snapshot: DashboardSnapshot,
  global: boolean,
  workspaces: readonly WorkspaceSummary[],
  resources: readonly Resource[]
) {
  const terms = search.query.toLowerCase().trim().split(SPACE);
  const matches = (item: RoomRow) => {
    const text = [
      item.title,
      item.meta,
      item.note,
      item.key,
      item.post?.body,
      item.post?.lines.join(" "),
    ]
      .join(" ")
      .toLowerCase();
    return terms.every((term) => text.includes(term));
  };
  if (search.scopes) {
    return [
      ...workspaceRows(workspaces)
        .toSorted(
          (a, b) =>
            Number(b.id === snapshot.workspaceId) -
            Number(a.id === snapshot.workspaceId)
        )
        .map((item) =>
          row(item.id, item.label, item.state, item.root, {
            id: item.id,
            kind: "scope",
          })
        ),
      row(
        "global",
        "Global",
        "Runs & triggers",
        "View work across workspaces",
        { id: "", kind: "scope" }
      ),
    ].filter(matches);
  }
  const routes = pageOrder.map((page) =>
    row(page, pages[page], "Page", "", { kind: "page", page }, "accent", "›")
  );
  if (!search.query) {
    return routes;
  }
  return [
    ...routes,
    ...snapshot.runs.flatMap((run) => [
      runRow(run),
      ...flattenSteps(run.steps).map(({ step }) =>
        inspect(
          runSelection(run, { stepId: step.id }),
          step.name,
          `Step · ${step.status}`,
          [run.workspace?.name, run.name, run.id, step.id]
            .filter(Boolean)
            .join(" · ")
        )
      ),
    ]),
    ...library(snapshot),
    ...horizon(snapshot),
    ...posts(snapshot, global),
    ...inventoryRows(resources),
  ].filter(matches);
}
