import type { DashboardSelection } from "../dashboard-model";

export type Page =
  | "dashboard"
  | "work"
  | "activity"
  | "horizon"
  | "library"
  | "artifacts"
  | "infrastructure"
  | "agents"
  | "usage"
  | "costs"
  | "run-spend"
  | "mix"
  | "insights"
  | "compare"
  | "accounts"
  | "breakdown"
  | "catalog"
  | "feed"
  | "logs"
  | "settings";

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
  | { readonly kind: "page"; readonly page: Page }
  | { readonly kind: "inspect"; readonly selection: DashboardSelection }
  | { readonly kind: "post"; readonly key: string }
  | { readonly kind: "detail"; readonly key: string; readonly page?: Page }
  | { readonly kind: "scope"; readonly id: string }
  | { readonly kind: "action"; readonly action: MenuAction };

export type MenuAction = "workspaces" | "wizard";
