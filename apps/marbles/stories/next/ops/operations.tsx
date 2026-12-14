import { ink } from "./ink";
import {
  delivered,
  ledger,
  money,
  names,
  type Project,
  percent,
  projects,
  rank,
  stats,
  tasks,
  total,
} from "./ledger";
import { type Context, meter, Note, type Row, type Sheet } from "./sheet";

export function environments({ width }: Context): Sheet {
  return {
    rows: names.map((project) => {
      const config = projects[project];
      const rows = ledger.filter((row) => row.project === project);
      const { spend, mean, count } = stats(rows);
      return {
        detail: (
          <Note title={`${config.team} · ${count} delivered · ${mean} each`}>
            {money(config.budget - spend)} budget remaining. Open the project to
            inspect workflow activity across environments.
          </Note>
        ),
        line: (
          <>
            <span fg={config.host === "Local" ? ink.live : ink.answered}>
              {`◉ ${config.host.padEnd(14)}`}
            </span>
            {project.padEnd(12)}
            {money(spend).padStart(9)}{" "}
            {meter(
              spend,
              config.budget,
              Math.max(4, Math.min(30, width - 52)),
              ink.result
            )}{" "}
            {percent(spend, config.budget)}
          </>
        ),
        name: project,
        to: { project, view: "Project" },
      };
    }),
    subtitle: "4 workspaces · Last 30 days · Remote hosts simulated",
    title: "One local machine   /   two remote hosts",
    visual: (
      <text fg={ink.muted}>
        {"  Environment     Workspace       Spend   Budget"}
      </text>
    ),
  };
}

export function projectView(project: Project, width: number): Sheet {
  const rows = ledger.filter((item) => item.project === project);
  const { spend, mean } = stats(rows);
  const config = projects[project];
  return {
    rows: rank(rows, "Workflow").map((item) => ({
      detail: (
        <Note title={`${item.name} · ${item.items.length} direct charges`}>
          {rank(item.items, "Agent")
            .map((x) => `${x.name} ${money(x.cents)}`)
            .join("  ·  ")}
        </Note>
      ),
      line: (
        <>
          {item.name.padEnd(18)}
          {meter(
            item.cents,
            spend,
            Math.max(6, Math.min(34, width - 44)),
            ink.result
          )}{" "}
          {money(item.cents).padStart(8)} {percent(item.cents, spend)}
        </>
      ),
      name: item.name,
      to:
        item.name === "Outside runs"
          ? undefined
          : { project, view: "Workflow" as const, workflow: item.name },
    })),
    subtitle: `Last 30 days · ${money(spend)} spent · ${mean} per delivered task`,
    title: `${project}   /   ${config.team}   ·   ${config.host}`,
    visual: <text fg={ink.muted}>{"  Workflow          Cost share"}</text>,
  };
}

export function workflow({ route, width }: Context): Sheet {
  const name = route.workflow ?? "Change";
  const rows = ledger.filter(
    (row) =>
      row.workflow === name && (!route.project || row.project === route.project)
  );
  const { spend, rework, mean } = stats(rows);
  return {
    rows: tasks
      .filter((task) => rows.some((row) => task === row.task))
      .map((task) => {
        const charges = rows.filter((row) => row.task === task);
        const cost = total(charges);
        return {
          detail: (
            <Note
              title={`${task.project} · ${task.status} · ${charges.map((item) => item.agent).join(" → ")}`}
            >
              {task.result}
              {"\n"}Full task cost across workflows{" "}
              {money(total(ledger.filter((row) => row.task === task)))}
            </Note>
          ),
          line: (
            <>
              {task.name.padEnd(19)}
              {meter(
                cost,
                spend,
                Math.max(5, Math.min(24, width - 48)),
                ink.result
              )}{" "}
              {money(cost).padStart(8)}{" "}
              {charges.reduce((sum, item) => sum + item.minutes, 0)}m
            </>
          ),
          name: task.name,
        };
      }),
    subtitle: `Last 30 days · ${money(rework)} on revisions · ${rows.length} charges`,
    title: `${name}  /  ${money(spend)} direct · ${mean} per delivery`,
    visual: (
      <text fg={ink.muted}>
        {"  Task               Cost share and agent time"}
      </text>
    ),
  };
}

export function progress({ route, width }: Context): Sheet {
  const items = (route.cohort ?? tasks)
    .filter((item) => !route.project || route.project === item.project)
    .sort((a, b) => a.status.localeCompare(b.status));
  const times = items
    .flatMap((task) => (task.cycle ? [task.cycle] : []))
    .sort((a, b) => a - b);
  const done = times.length;
  const middle = Math.floor(done / 2);
  const median = done
    ? ((times[middle] ?? 0) + (times[Math.floor((done - 1) / 2)] ?? 0)) / 2
    : 0;
  return {
    rows: items.map((task) => {
      const rows = ledger.filter((row) => row.task === task);
      const path = rows.map((item) => (item.rework ? "↻" : "●")).join("─");
      const color = task.status === "Blocked" ? ink.ask : ink.live;
      return {
        detail: (
          <Note title={`${task.project} / ${task.name}`}>
            {task.result}
            {"\n"}
            {task.cycle ? `Intake to delivery ${task.cycle}m · ` : ""}
            {task.touch ?? "No manual intervention recorded."}
          </Note>
        ),
        line: (
          <>
            {task.name.padEnd(18)}
            <span fg={ink.result}>{path}</span>
            <span fg={color}>{task.status === "Blocked" ? "─◆" : "  "}</span>
            {" ".repeat(14 - path.length)}
            {task.status.padEnd(10)}
            {width >= 66 && money(total(rows)).padStart(9)}
            {width >= 78 && task.cycle && `${task.cycle}m`.padStart(9)}
          </>
        ),
        name: task.name,
        to: { project: task.project, view: "Project" },
      };
    }),
    subtitle: "Last 30 days · Marks follow agent work in order.",
    title: `${done} of ${items.length} delivered · ${median}m median cycle`,
    visual: (
      <text fg={ink.muted}>
        {" "}
        {" Task".padEnd(19)}
        <span fg={ink.result}>● work</span> <span fg={ink.ask}>↻ revision</span>{" "}
        ◆ gate
      </text>
    ),
  };
}

const finished = delivered(ledger);
const revisions = finished.filter((task) =>
  task.charges.some((charge) => charge[4])
);
const interventions = finished.filter((task) => task.touch);
const regressions = finished.filter((task) => task.regression);
export const firstPass = percent(
  finished.length - revisions.length,
  finished.length
);
export const autonomous = percent(
  finished.length - interventions.length,
  finished.length
);

export function quality({ width }: Context): Sheet {
  const first = finished.filter((task) => !revisions.includes(task));
  const good = finished.filter((task) => !task.regression);
  const independent = finished.filter((task) => !task.touch);
  const measures: [string, typeof finished, string][] = [
    ["First pass", first, "Delivered without a recorded revision."],
    ["No regressions", good, "No regression recorded at the snapshot date."],
    [
      "No intervention",
      independent,
      "No human decision recorded during delivery.",
    ],
    ["Revised", revisions, "At least one extra build or verification attempt."],
    ["Reopened", regressions, "A regression surfaced after delivery."],
  ];
  return {
    rows: measures.map(([name, list, note], i) => {
      const color = i > 2 ? ink.ask : ink.live;
      return {
        detail: (
          <Note title={`${list.length} / ${finished.length} · ${note}`}>
            {list.map((task) => task.name).join(" · ")}
          </Note>
        ),
        line: (
          <>
            {name.padEnd(18)}
            {finished.map((task) => (
              <span fg={list.includes(task) ? color : ink.rule} key={task.name}>
                {list.includes(task) ? "● " : "· "}
              </span>
            ))}{" "}
            {percent(list.length, finished.length).padStart(6)}{" "}
            {width >= 64 &&
              meter(
                list.length,
                finished.length,
                Math.min(26, width - 52),
                color
              )}
          </>
        ),
        name,
        to: { cohort: list, view: "Progress" },
      };
    }),
    subtitle:
      "Last 30 days · 8 delivered tasks · Each column follows one task.",
    title: `${firstPass} first pass   ·   ${regressions.length} regression`,
    visual: (
      <text fg={ink.muted}>
        {"  Measure           1 2 3 4 5 6 7 8     Rate"}
      </text>
    ),
  };
}

const levels = ["Observe", "Recommend", "Execute", "Collaborate", "Operate"];
const policies: [string, string, number, string, string][] = [
  [
    "Schema changes",
    "foundry",
    0,
    "Read schema and report drift.",
    "Writing a migration requires an engineer.",
  ],
  [
    "Locale changes",
    "spyglass",
    1,
    "Propose a fix with a reproduction.",
    "The editor team must confirm the fallback locale.",
  ],
  [
    "Queue changes",
    "foundry",
    2,
    "Build and verify in an isolated worktree.",
    "Sam must approve release. No production access.",
  ],
  [
    "Release notes",
    "handbook",
    3,
    "Draft, critique and revise until accepted.",
    "A person chooses the audience and approves publication.",
  ],
  [
    "Internal links",
    "website",
    4,
    "Repair internal references and recheck links.",
    "External destinations always require review.",
  ],
];

export function autonomy(): Sheet {
  return {
    rows: policies.map(([name, project, stage, allow, limit]) => ({
      detail: (
        <Note title={`${project} / ${name} · ${levels[stage]}`}>
          {allow}
          {"\n"}
          <span fg={ink.ask}>{limit}</span>
        </Note>
      ),
      line: (
        <>
          {name.padEnd(19)}
          <span fg={ink.answered}>{"●─".repeat(stage)}◉</span>
          <span fg={ink.rule}>{"─○".repeat(4 - stage)}</span> {levels[stage]}
        </>
      ),
      name,
      to: { view: "Audit" },
    })),
    subtitle: "30 days · Observed outcomes above. Current permissions below.",
    title: `${autonomous} delivered without human input`,
    visual: (
      <text fg={ink.muted}>{"  Responsibility     Authority Policy"}</text>
    ),
  };
}

export function audit(): Sheet {
  return {
    rows: [...interventions]
      .sort((a, b) => a.day - b.day)
      .map((task) => ({
        detail: (
          <Note title={`${task.project} / ${task.name}`}>
            {task.result}
            {"\n"}Recorded manual approval or scope decision.
          </Note>
        ),
        line: (
          <>
            <span fg={ink.ask}>◆</span> Day {task.day} {task.name.padEnd(17)}
            {task.touch}
          </>
        ),
        name: task.name,
        to: { project: task.project, view: "Project" },
      })),
    subtitle: "Last 30 days · Oldest first · Sample evidence, read only",
    title: "Decision history   /   release controls",
  };
}

const resources: [string, number, number, string, string][] = [
  ["Codex", 84, 100, "5h window", "16% left · resets in 48 minutes"],
  ["Claude", 34, 100, "Weekly", "66% left · resets in two days"],
  [
    "Local workers",
    1,
    4,
    "Slots",
    "3 slots free · the link review holds one slot",
  ],
  ["Remote workers", 6, 8, "Slots", "2 slots free across two simulated hosts"],
  [
    "Sandboxes",
    3,
    6,
    "Containers",
    "Two persistent sessions and one ephemeral checkout",
  ],
];

export function capacity({ width }: Context): Sheet {
  return {
    rows: resources.map(([name, used, limit, unit, note]) => ({
      detail: <Note title={name}>{note}</Note>,
      line: (
        <>
          {name.padEnd(17)}
          {meter(
            used,
            limit,
            Math.max(6, Math.min(38, width - 46)),
            used / limit >= 0.8 ? ink.ask : ink.live
          )}{" "}
          {`${used}/${limit}`.padEnd(8)} {unit}
        </>
      ),
      name,
      to: { view: "Environments" },
    })),
    subtitle: "Current snapshot · Account limits and worker occupancy",
    title: "Capacity  /  Codex has 16% left",
  };
}

const checks: [string, string, string, string][] = [
  [
    "Typecheck Guard",
    "spyglass",
    "111111111110",
    "viewer.ts · TS2322 in the latest check",
  ],
  [
    "Search Index",
    "foundry",
    "111111111111",
    "Next run at 14:38 · last duration 42s",
  ],
  [
    "Site Build",
    "website",
    "111011111111",
    "Recovered eight checks ago · next build at 14:36",
  ],
  [
    "Feed delivery",
    "handbook",
    "111111111111",
    "Delivery queue empty · last delivery 6m ago",
  ],
];

export function health(): Sheet {
  const rows: Row[] = checks.map(([name, workspace, samples, note]) => ({
    detail: <Note title={`${workspace} / ${name}`}>{note}</Note>,
    line: (
      <>
        {name.padEnd(18)}
        {[...samples].map((bit, i) => (
          <span
            fg={bit === "1" ? ink.live : ink.failure}
            key={`check-${samples.slice(0, i)}`}
          >
            {bit === "1" ? "▪ " : "× "}
          </span>
        ))}
        {samples.endsWith("0") ? "failed" : "ok"}
      </>
    ),
    name,
    to: {
      event: (
        {
          foundry: "index",
          handbook: "copy",
          spyglass: "error",
          website: "build",
        } as Record<string, string>
      )[workspace],
      view: "Activity",
    },
  }));
  return {
    rows,
    subtitle: "Latest 12 checks per service · oldest → newest",
    title: "One monitor needs investigation",
  };
}
