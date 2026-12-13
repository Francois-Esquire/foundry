import type { Project } from "../control/ledger";
export const filters = [
  "All",
  "Approvals",
  "Results",
  "Activity",
  "Feedback",
  "Artifacts",
] as const;
export type Filter = (typeof filters)[number];

export function adjacentFilter(filter: Filter, step: number) {
  return (
    filters[
      (filters.indexOf(filter) + filters.length + step) % filters.length
    ] ?? "All"
  );
}

export interface Entry {
  at: string;
  choices?: [string, string];
  detail: string;
  id: string;
  kind: Exclude<Filter, "All">;
  response?: string;
  source: string;
  steps?: string[];
  title: string;
  workspace: Project;
}

export function visibleEntries(entries: Entry[], filter: Filter) {
  const matches = entries.filter(
    (item) => filter === "All" || item.kind === filter
  );
  return matches.sort((a, b) => priority(a) - priority(b));
}

function priority(item: Entry) {
  if (!item.choices || item.response) {
    return 2;
  }
  return item.kind === "Approvals" ? 0 : 1;
}
