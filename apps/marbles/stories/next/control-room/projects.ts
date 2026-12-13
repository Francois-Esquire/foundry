import {
  delivered,
  type Entry,
  ledger,
  money,
  type Project,
  percent,
  projects,
  rank,
  stats,
  tasks,
  total,
} from "../control/ledger";
export const order: Project[] = ["foundry", "spyglass", "website", "handbook"];
function report(project: Project) {
  const rows = ledger.filter((row) => row.project === project);
  const done = delivered(rows);
  const first = done.filter(
    (task) => !task.charges.some((charge) => charge[4])
  ).length;
  return {
    ...stats(rows),
    budget: projects[project].budget,
    first,
    minutes: rows.reduce((sum, row) => sum + row.minutes, 0),
    project,
    rows,
    tasks: tasks.filter((item) => item.project === project).length,
  };
}
export const reports = order.map(report);
export type Report = ReturnType<typeof report>;

export const views = ["Task", "Workflow", "Agent", "Project"] as const;
export function drivers(rows: Entry[], index: number) {
  const table = rank(rows, views[index] ?? "Task");
  const spend = total(rows);
  const top = table.slice(0, 2);
  return {
    lead: `${top.map((item) => item.name).join(" + ")}  ·  ${percent(top.at(-1)?.cumulative ?? 0, spend)} of ${money(spend)}`,
    spend,
    table,
  };
}

export type Scope = Project | "all";
export function forScope(scope: Scope) {
  const selected = reports.filter(
    (item) => scope === "all" || item.project === scope
  );
  const rows = selected.flatMap((item) => item.rows);
  return {
    minutes: selected.reduce((sum, r) => sum + r.minutes, 0),
    portfolio: stats(rows),
    reports: selected,
    rows,
  };
}
export const model = forScope("all");
export type Portfolio = typeof model;
