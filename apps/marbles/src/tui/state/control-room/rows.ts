import type { ListItem } from "~/components/blocks/control-room/list";
import type { FeedEntrySnapshot } from "~/lib/feed/read";
import type { DashboardSnapshot, RunSnapshot } from "~/model/dashboard";
import { isPaused, isTerminal } from "~/model/run-status";
import type { UsageGroup } from "~/model/usage";
import {
  type DashboardSelection,
  flattenSteps,
  resourceKey,
  runSelection,
  selectionKey,
  triggerSelection,
} from "../dashboard-model";
import { type CatalogSelection, scopedRuns } from "../dashboard-tree";
import { feedKey, feedMeta } from "../feed-model";
import { duration, operatingStats, workflowRankings } from "../operating-model";
import { costCell, costLabel, tokensLabel } from "../usage-format";
import { ownedElsewhere } from "../workspace-scope";
import { triageRuns } from "./attention";
import type { InventoryItem } from "./inventory";
import type { Destination, Page } from "./navigation";
import { type Signal, signal } from "./workflow";

export type RoomColor =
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

export interface RowOptions {
  readonly amount?: number;
  readonly color?: RoomColor;
  readonly key: string;
  readonly linkedRun?: DashboardSelection;
  readonly mark?: string;
  readonly meta: string;
  readonly note: string;
  readonly post?: ListItem["post"];
  readonly progress?: string;
  readonly target?: Destination;
  readonly title: string;
}

export function buildRow({
  color = "info",
  key,
  mark = "●",
  target = { key, kind: "detail" },
  ...rest
}: RowOptions): RoomRow {
  return { color, key, mark, target, ...rest };
}

export function inspectRow({
  meta,
  note,
  selection,
  title,
  color,
  mark,
  progress,
  amount,
}: {
  readonly amount?: number;
  readonly color?: RoomColor;
  readonly mark?: string;
  readonly meta: string;
  readonly note: string;
  readonly progress?: string;
  readonly selection: DashboardSelection;
  readonly title: string;
}): RoomRow {
  return buildRow({
    amount,
    color,
    key: selectionKey(selection),
    mark,
    meta,
    note,
    progress,
    target: { kind: "inspect", selection },
    title,
  });
}

export function runRow(run: RunSnapshot): RoomRow {
  const state: Signal = isPaused(run.status)
    ? { ...signal(run), color: "warning", mark: "◆" }
    : signal(run);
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
  return inspectRow({
    color: state.color,
    mark: state.mark,
    meta: `${state.label} · ${run.elapsed}`,
    note: [run.workspace?.name, run.id, run.error ?? run.started]
      .filter(Boolean)
      .join(" · "),
    progress,
    selection: runSelection(run),
    title: run.name,
  });
}

export function definitionItemRows(snapshot: DashboardSnapshot): RoomRow[] {
  return snapshot.definitions.map((item) =>
    inspectRow({
      meta: item.kind,
      note: item.description,
      selection: { id: item.id, kind: "definition" },
      title: item.name,
    })
  );
}

export function horizonRows(snapshot: DashboardSnapshot): RoomRow[] {
  return snapshot.triggers
    .toSorted(
      (a, b) =>
        (a.nextAt ?? Number.POSITIVE_INFINITY) -
        (b.nextAt ?? Number.POSITIVE_INFINITY)
    )
    .map((item) =>
      inspectRow({
        meta: item.next ?? item.status,
        note: [item.workspace?.name, item.kind, item.description]
          .filter(Boolean)
          .join(" · "),
        selection: triggerSelection(item),
        title: item.name,
      })
    );
}

export interface ActivityFilter {
  readonly id:
    | "all"
    | "approvals"
    | "results"
    | "activity"
    | "feedback"
    | "artifacts";
  readonly includeTerminalRuns: boolean;
  readonly label: string;
  readonly test: (item: FeedEntrySnapshot) => boolean;
}

export const ACTIVITY_FILTERS: readonly ActivityFilter[] = [
  {
    id: "all",
    includeTerminalRuns: true,
    label: "All",
    test: () => true,
  },
  {
    id: "approvals",
    includeTerminalRuns: false,
    label: "Approvals",
    test: (item) => item.input?.mode === "approval",
  },
  {
    id: "results",
    includeTerminalRuns: false,
    label: "Results",
    test: (item) => item.kind === "result",
  },
  {
    id: "activity",
    includeTerminalRuns: true,
    label: "Activity",
    test: (item) => item.kind === "milestone",
  },
  {
    id: "feedback",
    includeTerminalRuns: false,
    label: "Feedback",
    test: (item) => item.kind === "input" && item.input?.mode !== "approval",
  },
  {
    id: "artifacts",
    includeTerminalRuns: false,
    label: "Artifacts",
    test: (item) => item.media.length > 0,
  },
];

export const ACTIVITY_FILTER_LABELS: readonly string[] = ACTIVITY_FILTERS.map(
  (item) => item.label
);

function postStyle(item: FeedEntrySnapshot): readonly [RoomColor, string] {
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

function postPriority(item: FeedEntrySnapshot): number {
  if (item.input?.status !== "open") {
    return 0;
  }
  return item.input.mode === "approval" ? 2 : 1;
}

function postLines(item: FeedEntrySnapshot, run?: RunSnapshot): string[] {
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

function indexPostedRuns(
  snapshot: DashboardSnapshot
): Map<string, RunSnapshot> {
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
      if (ownedElsewhere(run)) {
        owners.set(run.id, null);
      }
    }
  }
  for (const run of snapshot.runs) {
    const owner =
      run.workspace?.id ?? snapshot.workspaceId ?? owners.get(run.id);
    if (owner) {
      runs.set(resourceKey("posted-run", owner, run.id), run);
    }
  }
  return runs;
}

export function postRows(
  snapshot: DashboardSnapshot,
  global: boolean,
  sectionIndex = 0
): RoomRow[] {
  const filter = ACTIVITY_FILTERS[sectionIndex] ?? ACTIVITY_FILTERS[0];
  const runs = indexPostedRuns(snapshot);
  return snapshot.feed
    .filter((item) => filter?.test(item) ?? true)
    .toSorted(
      (a, b) =>
        postPriority(b) - postPriority(a) ||
        b.postedAt.localeCompare(a.postedAt)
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
      const run = runs.get(
        resourceKey("posted-run", item.workspace.id, item.run)
      );
      const linkedRun = run && runSelection(run);
      return buildRow({
        color,
        key,
        linkedRun,
        mark,
        meta: `${meta} · ${source}`,
        note:
          body
            .split("\n")
            .find((line) => line.trim() && !line.startsWith("#")) ??
          item.definition,
        post: {
          at: item.posted,
          attached,
          body,
          lines: postLines(item, linkedRun ? run : undefined),
          loop: result,
          pending: open,
        },
        target: { key, kind: "post" },
        title: item.title,
      });
    });
}

export function activityRows(
  snapshot: DashboardSnapshot,
  global: boolean,
  sectionIndex = 0
): RoomRow[] {
  const filter = ACTIVITY_FILTERS[sectionIndex] ?? ACTIVITY_FILTERS[0];
  const entries = postRows(snapshot, global, sectionIndex);
  if (!filter?.includeTerminalRuns) {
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

export function workRows(
  snapshot: DashboardSnapshot,
  filter?: CatalogSelection
): RoomRow[] {
  const { byUrgency } = triageRuns(snapshot.runs);
  return scopedRuns(snapshot, filter).toSorted(byUrgency).map(runRow);
}

const SEGMENT_COLORS = ["info", "accent", "secondary", "warning"] as const;

function segmentColor(index: number): RoomColor {
  return SEGMENT_COLORS[index % SEGMENT_COLORS.length] ?? "info";
}

function pricedUsd(total?: UsageGroup["total"]): number | undefined {
  if (!total) {
    return undefined;
  }
  const amounts = [...total.reported, ...total.estimated].filter(
    (line) => line.currency === "USD"
  );
  return amounts.length
    ? amounts.reduce((sum, item) => sum + item.amount, 0)
    : undefined;
}

export function usageRows(
  groups: readonly UsageGroup[],
  kind = "Agent"
): RoomRow[] {
  return groups.map(({ id, total }, index) => {
    const key = resourceKey("usage", kind, id);
    return buildRow({
      amount: pricedUsd(total),
      color: segmentColor(index),
      key,
      meta: costCell(total) || "—",
      note: `${kind} · ${costLabel(total)} · ${tokensLabel(total)}`,
      target: { key, kind: "detail" },
      title: id,
    });
  });
}

export function costRows(snapshot: DashboardSnapshot): RoomRow[] {
  const { spend } = workflowRankings(snapshot);
  const total = spend.reduce((amount, item) => amount + item.amount, 0);
  let sum = 0;
  return spend.map((item, index) => {
    sum += item.amount;
    const share =
      total > 0 ? ` · ${Math.round((100 * sum) / total)}% cumulative` : "";
    return buildRow({
      amount: item.amount,
      color: segmentColor(index),
      key: item.id,
      meta: costCell(item.cost),
      note: `Ranked USD spend${share} · ${costLabel(item.cost)}`,
      title: item.name,
    });
  });
}

export function runSpendRows(snapshot: DashboardSnapshot): RoomRow[] {
  return snapshot.runs
    .filter((run) => run.usage && !ownedElsewhere(run))
    .map((run) => {
      const base = runRow(run);
      return {
        ...base,
        amount: pricedUsd(run.usage),
        meta: costCell(run.usage),
        note: `${run.id} · ${costLabel(run.usage)}`,
      };
    });
}

export function projects(snapshot: DashboardSnapshot): RoomRow[] {
  const groups = new Map<string, RunSnapshot[]>();
  for (const run of snapshot.runs) {
    const id = run.workspace?.id ?? snapshot.workspaceId ?? snapshot.workspace;
    const group = groups.get(id) ?? [];
    group.push(run);
    groups.set(id, group);
  }
  return [...groups].map(([id, runs], index) => {
    const { counts } = operatingStats(runs);
    return buildRow({
      amount: runs.length,
      color: segmentColor(index),
      key: id,
      meta: `${runs.length} runs`,
      note: `${counts.complete} complete · ${counts.failed} failed · ${counts.running} running · ${counts.waiting} waiting`,
      title: runs[0]?.workspace?.name ?? snapshot.workspace,
    });
  });
}

export function insightRows(snapshot: DashboardSnapshot): RoomRow[] {
  return workflowRankings(snapshot).elapsed.map((item) =>
    buildRow({
      amount: item.ms,
      key: item.id,
      meta: duration(item.ms),
      note: `${item.runs} timed runs · ${duration(item.ms / item.runs)} mean duration`,
      title: item.name,
    })
  );
}

export function comparisonRows(snapshot: DashboardSnapshot): RoomRow[] {
  const previous = new Map<string, RunSnapshot>();
  return snapshot.runs
    .filter((run) => !ownedElsewhere(run) && isTerminal(run.status))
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

function inventoryPageFor(kind: InventoryItem["kind"]): Page {
  if (kind === "Agent") {
    return "agents";
  }
  return kind === "Artifact" ? "artifacts" : "infrastructure";
}

const RESOURCE_MARKS = {
  Agent: ["secondary", "◉"],
  Artifact: ["info", "▤"],
  Sandbox: ["accent", "◇"],
  Session: ["info", "◌"],
} as const;

export function inventoryRows(items: readonly InventoryItem[]): RoomRow[] {
  return items.map((item) => {
    const key = resourceKey("inventory", item.kind, item.workspace, item.id);
    const [defaultColor, mark] = RESOURCE_MARKS[item.kind];
    return buildRow({
      color:
        item.status === "failed" || item.status === "error"
          ? "error"
          : defaultColor,
      key,
      mark,
      meta: `${item.kind} · ${item.status}`,
      note: `${item.id} · ${item.description}`,
      target: {
        key,
        kind: "detail",
        page: inventoryPageFor(item.kind),
      },
      title: item.title,
    });
  });
}

export function agentRows(
  snapshot: DashboardSnapshot,
  items: readonly InventoryItem[]
): RoomRow[] {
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

export function inProgress(snapshot: DashboardSnapshot): RoomRow[] {
  const runs = snapshot.runs
    .filter((run) => !isTerminal(run.status))
    .toSorted(triageRuns(snapshot.runs).byUrgency)
    .map(runRow);
  const schedules = horizonRows({
    ...snapshot,
    triggers: snapshot.triggers.filter(
      (trigger) => trigger.next && trigger.status === "waiting"
    ),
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
