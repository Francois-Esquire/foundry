export type WorkspaceScopeId = "all" | string;

type NextViewKey = "now" | "library" | "usage";

interface ProtoWorkspace {
  readonly activeCount: number;
  readonly attentionCount: number;
  readonly error?: string;
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly state: "ready" | "reloading" | "failed";
}

type AttentionKind = "approval" | "question" | "failed";

interface AttentionChoice {
  readonly id: string;
  readonly label: string;
  readonly tone?: "default" | "primary" | "danger";
}

interface AttentionItem {
  readonly choices?: readonly AttentionChoice[];
  readonly detail: string;
  readonly id: string;
  readonly kind: AttentionKind;
  readonly posted: string;
  readonly source: string;
  readonly title: string;
  readonly workspaceId?: string;
  readonly workspaceName: string;
}

type RunStatusKind = "running" | "waiting" | "complete" | "failed" | "queued";

interface ThreadEvent {
  readonly at: string;
  readonly detail?: string;
  readonly id: string;
  readonly kind: "text" | "tool" | "approval" | "activity";
  readonly status?: "running" | "done" | "waiting" | "error";
  readonly summary: string;
}

interface RunStepItem {
  readonly elapsed: string;
  readonly id: string;
  readonly name: string;
  readonly status: RunStatusKind;
}

interface ProtoRun {
  readonly attention?: "approval" | "question";
  readonly cost?: string;
  readonly elapsed: string;
  readonly id: string;
  readonly kind: "workflow" | "agent" | "step";
  readonly name: string;
  readonly started: string;
  readonly status: RunStatusKind;
  readonly steps: readonly RunStepItem[];
  readonly summary: string;
  readonly thread: readonly ThreadEvent[];
  readonly triggerName?: string;
  readonly workspaceId?: string;
  readonly workspaceName: string;
}

interface ProtoFeedPost {
  readonly body: readonly string[];
  readonly id: string;
  readonly posted: string;
  readonly source: string;
  readonly title: string;
  readonly tone: "info" | "success" | "warning";
  readonly workspaceId?: string;
  readonly workspaceName: string;
}

interface ProtoLiveWork {
  readonly activeStep: string;
  readonly attention?: "approval" | "question";
  readonly cost?: string;
  readonly currentActivity: string;
  readonly elapsed: string;
  readonly id: string;
  readonly kind: "workflow" | "agent" | "session";
  readonly name: string;
  readonly runId?: string;
  readonly sandbox?: string;
  readonly status: "running" | "waiting";
  readonly subagents?: number;
  readonly workspaceId?: string;
  readonly workspaceName: string;
}

interface ProtoUpcoming {
  readonly detail: string;
  readonly id: string;
  readonly kind: "schedule" | "monitor";
  readonly name: string;
  readonly nextIn: string;
  readonly status: "scheduled" | "watching" | "failing" | "paused";
  readonly workspaceId?: string;
  readonly workspaceName: string;
}

interface ProtoOutcome {
  readonly body: readonly string[];
  readonly cost?: string;
  readonly elapsed?: string;
  readonly headline: string;
  readonly id: string;
  readonly kind: "run" | "feed";
  readonly posted: string;
  readonly source: string;
  readonly tone: "success" | "info" | "warning" | "error";
  readonly unread?: boolean;
  readonly workspaceId?: string;
  readonly workspaceName: string;
}

interface DispatchTarget {
  readonly id: string;
  readonly kind: "agent" | "workflow";
  readonly label: string;
  readonly workspaceName: string;
}

type LibraryKind = "agent" | "workflow" | "trigger" | "skill";

interface LibraryRecentRun {
  readonly cost?: string;
  readonly elapsed: string;
  readonly id: string;
  readonly started: string;
  readonly status: RunStatusKind;
}

interface ProtoLibraryItem {
  readonly description: string;
  readonly id: string;
  readonly kind: LibraryKind;
  readonly launchable: boolean;
  readonly model?: string;
  readonly name: string;
  readonly originLabel: string;
  readonly preview: readonly string[];
  readonly recentRuns: readonly LibraryRecentRun[];
  readonly schedule?: string;
  readonly scope: "global" | "workspace";
  readonly skills?: readonly string[];
  readonly status?: "watching" | "waiting" | "paused" | "failed";
  readonly workspaceId?: string;
  readonly workspaceName: string;
}

interface ProviderQuotaWindow {
  readonly label: string;
  readonly resetsIn: string;
  readonly usedPercent: number;
}

interface ProtoProviderAccount {
  readonly id: string;
  readonly instance: string;
  readonly modelCount: number;
  readonly name: string;
  readonly plan: string;
  readonly spendMonth: string;
  readonly spendToday: string;
  readonly status: "healthy" | "warning" | "exhausted";
  readonly windows: readonly ProviderQuotaWindow[];
}

interface ProtoSpendRow {
  readonly amount: number;
  readonly cost: string;
  readonly id: string;
  readonly kind: "workflow" | "agent";
  readonly name: string;
  readonly runs: number;
  readonly tokens: string;
  readonly workspaceId?: string;
  readonly workspaceName: string;
}

interface ProtoModelPrice {
  readonly cacheRead: string;
  readonly context: string;
  readonly id: string;
  readonly inputPerMillion: string;
  readonly model: string;
  readonly outputPerMillion: string;
  readonly provider: string;
}

interface ProtoUsageData {
  readonly accounts: readonly ProtoProviderAccount[];
  readonly monthSpend: string;
  readonly prices: readonly ProtoModelPrice[];
  readonly spend: readonly ProtoSpendRow[];
  readonly todaySpend: string;
  readonly totalTokensToday: string;
  readonly updatedAgo: string;
}

export interface NextPrototypeData {
  readonly attention: readonly AttentionItem[];
  readonly dispatchTargets: readonly DispatchTarget[];
  readonly feed: readonly ProtoFeedPost[];
  readonly inFlight: readonly ProtoLiveWork[];
  readonly library: readonly ProtoLibraryItem[];
  readonly outcomes: readonly ProtoOutcome[];
  readonly runs: readonly ProtoRun[];
  readonly upNext: readonly ProtoUpcoming[];
  readonly usage: ProtoUsageData;
  readonly workspaces: readonly ProtoWorkspace[];
}

/** @public Shared with optional Textbook experiments. */
export type {
  LibraryKind,
  LibraryRecentRun,
  NextViewKey,
  ProtoLibraryItem,
  ProtoModelPrice,
  ProtoProviderAccount,
  ProtoSpendRow,
  ProviderQuotaWindow,
  RunStatusKind,
};
