import type { DashboardSelection } from "../dashboard-model";

export const pageOrder = [
  "dashboard",
  "work",
  "activity",
  "horizon",
  "library",
  "artifacts",
  "infrastructure",
  "agents",
  "usage",
  "costs",
  "tasks",
  "mix",
  "insights",
  "compare",
  "accounts",
  "breakdown",
  "catalog",
  "feed",
  "logs",
  "settings",
] as const;

export type Page = (typeof pageOrder)[number];
export const pages: Readonly<Record<Page, string>> = {
  accounts: "Accounts & limits",
  activity: "Activity",
  agents: "Agent coverage",
  artifacts: "Artifacts",
  breakdown: "Usage breakdown",
  catalog: "Catalog & triggers",
  compare: "Compare runs",
  costs: "Cost drivers",
  dashboard: "Dashboard",
  feed: "Feed reader",
  horizon: "Horizon",
  infrastructure: "Infrastructure",
  insights: "Insights",
  library: "Library",
  logs: "Diagnostics",
  mix: "Project mix",
  settings: "Settings",
  tasks: "Task spend",
  usage: "Usage",
  work: "Work",
} as const;

export interface Search {
  readonly cursor?: string;
  readonly peek?: boolean;
  readonly query: string;
  readonly scopes?: boolean;
  readonly selecting?: boolean;
}
export interface Navigation {
  readonly cursor?: string;
  readonly detail?: string;
  readonly drawerMenu?: Search;
  readonly expanded?: string;
  readonly facts?: boolean;
  readonly feedOrigin?: DashboardSelection;
  readonly menu?: Search;
  readonly page: Page;
  readonly returnMenu?: Search;
  readonly section?: number;
  readonly side?: boolean;
  readonly track?: string;
}
export type Destination =
  | { kind: "page"; page: Page }
  | { kind: "inspect"; selection: DashboardSelection }
  | { kind: "post"; key: string }
  | { kind: "detail"; key: string; page?: Page }
  | { kind: "scope"; id: string };
