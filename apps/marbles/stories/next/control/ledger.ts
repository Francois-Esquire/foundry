export const projects = {
  foundry: { budget: 12_000, host: "Local", team: "Platform" },
  handbook: { budget: 2000, host: "Remote · EU", team: "Operations" },
  spyglass: { budget: 6000, host: "Local", team: "Product" },
  website: { budget: 3000, host: "Remote · US", team: "Product" },
};
export type Project = keyof typeof projects;
const names = Object.keys(projects) as Project[];

export const routes = {
  Builder: ["OpenAI", "GPT-5"],
  Operator: ["OpenAI", "GPT-5 mini"],
  Researcher: ["Google", "Gemini Pro"],
  Reviewer: ["Anthropic", "Sonnet"],
  Verifier: ["OpenAI", "GPT-5 mini"],
  Writer: ["Anthropic", "Haiku"],
} as const;

type Agent = keyof typeof routes;
type Charge = readonly [
  workflow: string,
  agent: Agent,
  cents: number,
  minutes: number,
  rework?: boolean,
];
export interface Task {
  charges: Charge[];
  cycle?: number;
  day: number;
  name: string;
  project: Project;
  regression?: boolean;
  result: string;
  status: "Delivered" | "Blocked" | "Running";
  touch?: string;
}

export const tasks: Task[] = [
  {
    charges: [
      ["Change", "Builder", 2460, 32],
      ["Verify", "Reviewer", 830, 8],
      ["Verify", "Verifier", 268, 4],
      ["Change", "Builder", 1130, 16, true],
      ["Verify", "Reviewer", 436, 6, true],
      ["Verify", "Verifier", 164, 3, true],
      ["Deliver", "Operator", 52, 1],
    ],
    cycle: 132,
    day: 28,
    name: "Queue recovery",
    project: "foundry",
    result: "PR 482 · Recovered interrupted jobs without duplicate delivery.",
    status: "Delivered",
    touch: "Release approved by Sam",
  },
  {
    charges: [
      ["Change", "Builder", 2070, 25],
      ["Verify", "Reviewer", 690, 9],
      ["Change", "Builder", 672, 9, true],
      ["Verify", "Verifier", 176, 4, true],
      ["Deliver", "Operator", 42, 1],
    ],
    cycle: 88,
    day: 23,
    name: "Formula import",
    project: "spyglass",
    regression: true,
    result: "PR 211 · Imported formulas. One locale regression reopened.",
    status: "Delivered",
    touch: "Scope clarified by Lee",
  },
  {
    charges: [
      ["Change", "Builder", 1370, 17],
      ["Verify", "Reviewer", 527, 7],
      ["Deliver", "Operator", 43, 1],
    ],
    cycle: 55,
    day: 17,
    name: "Session export",
    project: "foundry",
    result: "PR 469 · Exported sessions with redacted secrets.",
    status: "Delivered",
    touch: "Release approved by Sam",
  },
  {
    charges: [
      ["Evaluate", "Researcher", 855, 15],
      ["Evaluate", "Verifier", 360, 5],
    ],
    cycle: 25,
    day: 12,
    name: "Search relevance",
    project: "website",
    result: "Search evaluation · 91 of 100 reference queries passed.",
    status: "Delivered",
  },
  {
    charges: [
      ["Docs Refresh", "Writer", 510, 8],
      ["Verify", "Reviewer", 245, 3],
    ],
    cycle: 16,
    day: 8,
    name: "API guide",
    project: "handbook",
    result: "api-guide.md · Updated the onboarding examples.",
    status: "Delivered",
  },
  {
    charges: [
      ["Change", "Builder", 390, 6],
      ["Verify", "Verifier", 114, 2],
      ["Deliver", "Operator", 36, 1],
    ],
    cycle: 24,
    day: 5,
    name: "Budget alerts",
    project: "foundry",
    result: "PR 451 · Alerts now include the reset time.",
    status: "Delivered",
  },
  {
    charges: [["Release Notes", "Writer", 325, 6]],
    cycle: 8,
    day: 2,
    name: "Changelog",
    project: "handbook",
    result: "release.md · Published the weekly notes.",
    status: "Delivered",
  },
  {
    charges: [["Link Review", "Verifier", 125, 3]],
    cycle: 5,
    day: 20,
    name: "Broken links",
    project: "website",
    result: "links.json · Repaired all internal references.",
    status: "Delivered",
  },
  {
    charges: [
      ["Change", "Builder", 705, 8],
      ["Verify", "Reviewer", 260, 3],
    ],
    day: 29,
    name: "Locale fallback",
    project: "spyglass",
    result: "Waiting for the editor team to confirm the fallback locale.",
    status: "Blocked",
  },
  {
    charges: [
      ["Change", "Builder", 594, 7],
      ["Verify", "Verifier", 106, 2],
    ],
    day: 30,
    name: "Cache isolation",
    project: "foundry",
    result: "Verifying workspace isolation before release.",
    status: "Running",
  },
];

export interface Entry {
  agent: Agent;
  cents: number;
  day: number;
  estimated: boolean;
  minutes: number;
  project: Project;
  rework: boolean;
  task?: Task;
  workflow: string;
}
export const ledger: Entry[] = tasks.flatMap((task) =>
  task.charges.map(([workflow, agent, cents, minutes, rework = false]) => ({
    agent,
    cents,
    day: task.day,
    estimated: agent === "Reviewer" || agent === "Writer",
    minutes,
    project: task.project,
    rework,
    task,
    workflow,
  }))
);
ledger.push({
  agent: "Researcher",
  cents: 450,
  day: 26,
  estimated: false,
  minutes: 12,
  project: "foundry",
  rework: false,
  workflow: "Outside runs",
});

export function money(cents: number) {
  return `$${(Math.round(cents) / 100).toFixed(2)}`;
}
export function total(rows: Entry[]) {
  return rows.reduce((sum, row) => sum + row.cents, 0);
}
export function percent(value: number, of: number) {
  return of ? `${((100 * value) / of).toFixed(1)}%` : "—";
}
export function delivered(rows: Entry[]) {
  return [
    ...new Set(
      rows.flatMap((row) =>
        row.task?.status === "Delivered" ? [row.task] : []
      )
    ),
  ];
}
export function stats(rows: Entry[]) {
  const complete = rows.filter((row) => row.task?.status === "Delivered");
  const count = delivered(rows).length;
  const spend = total(rows);
  const estimated = total(rows.filter((row) => row.estimated));
  const rework = total(rows.filter((row) => row.rework));
  const open = total(
    rows.filter((row) => row.task && row.task.status !== "Delivered")
  );
  const direct = total(rows.filter((row) => !row.task));
  return {
    count,
    delivered: total(complete),
    direct,
    estimated,
    mean: count ? money(total(complete) / count) : "—",
    open,
    rework,
    spend,
  };
}

const groups = [
  "Workflow",
  "Agent",
  "Task",
  "Project",
  "Provider",
  "Team",
] as const;
export type Group = (typeof groups)[number];
function label(row: Entry, group: Group) {
  switch (group) {
    case "Workflow":
      return row.workflow;
    case "Agent":
      return row.agent;
    case "Task":
      return row.task?.name ?? "No task link";
    case "Project":
      return row.project;
    case "Team":
      return projects[row.project].team;
    case "Provider":
      return routes[row.agent][0];
    default:
      return group satisfies never;
  }
}

export function rank(rows: Entry[], group: Group) {
  const buckets = new Map<string, Entry[]>();
  for (const row of rows) {
    const key = label(row, group);
    const bucket = buckets.get(key) ?? [];
    bucket.push(row);
    buckets.set(key, bucket);
  }
  let cumulative = 0;
  return [...buckets]
    .map(([name, items]) => ({ cents: total(items), items, name }))
    .sort((a, b) => b.cents - a.cents)
    .map((item) => {
      cumulative += item.cents;
      return { ...item, cumulative };
    });
}

/** @public Shared with optional Textbook experiments. */
export { groups, label, names };
