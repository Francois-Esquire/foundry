import type { SessionRecord } from "@foundry/agents/session";
import type { Artifact } from "@foundry/artifacts";
import { containerRowSchema } from "@foundry/sandbox";
import {
  readyQuerySchema,
  taskNodeSchema,
  taskQuerySchema,
  taskRelationsSchema,
  taskSchema,
} from "@foundry/tasks";
import { z } from "zod";
import type { InputValues } from "~/lib/definitions/inputs";
import type { SessionRef } from "~/lib/definitions/types";
import type { FeedAnswer } from "~/lib/feed/entry";
import { RunRecordSchema } from "~/lib/runs/records";
import type {
  DispatchInfo,
  RollResult,
  RunInfo,
  RunListQuery,
  RunSummary,
  WorkspaceConfig,
  WorkspaceState,
} from "~/model/connection";
import type { DashboardSnapshot } from "~/model/dashboard";
import { dispatchSchema } from "~/model/dispatch";
import type { ProviderUsageReport } from "~/model/provider-usage";
import type {
  ResolvedWorkspace,
  WorkspaceInventoryEntry,
} from "~/process/resolve";

export const DEFAULT_LIST_LIMIT = 100;
export const MAX_LIST_LIMIT = 200;

export const pageLimitSchema = z.int().min(1).max(MAX_LIST_LIMIT);
export const pageCursorSchema = z.int().nonnegative();

export const pagedListParamsSchema = z.strictObject({
  cursor: pageCursorSchema.optional(),
  limit: pageLimitSchema.optional(),
  workspace: z.string().min(1).optional(),
});

export function pagedResultSchema<T extends z.ZodType>(itemSchema: T) {
  return z.object({
    items: z.array(itemSchema),
    nextCursor: pageCursorSchema.optional(),
    total: z.int().nonnegative(),
  });
}

export const setupDraftSchema = z.strictObject({
  instructions: z.string(),
  name: z.string(),
});
export type SetupDraftParams = z.infer<typeof setupDraftSchema>;

export const workspaceIdSchema = z.strictObject({ id: z.string().min(1) });

const WORKSPACE_STATES: readonly WorkspaceState[] = [
  "starting",
  "ready",
  "reloading",
  "failed",
  "stopped",
];

const workspaceStateSchema = z.enum(
  WORKSPACE_STATES as [WorkspaceState, ...WorkspaceState[]]
);

export const workspaceSummarySchema = z.object({
  config: z.string().nullable(),
  error: z.string().optional(),
  id: z.string(),
  pid: z.int().optional(),
  root: z.string(),
  state: workspaceStateSchema,
  warnings: z.array(z.string()).readonly().optional(),
});

const matchKindSchema = z.enum([
  "basename",
  "cwd",
  "id",
  "path",
  "roots",
  "sole_hosted",
  "sole_recorded",
  "source",
]);

const workspaceInventoryEntrySchema: z.ZodType<WorkspaceInventoryEntry> =
  z.object({
    config: z.string().nullable(),
    hosted: z.boolean(),
    id: z.string(),
    root: z.string(),
    state: workspaceStateSchema,
  });

export const resolvedWorkspaceSchema: z.ZodType<ResolvedWorkspace> =
  z.discriminatedUnion("kind", [
    z.object({
      entry: workspaceInventoryEntrySchema,
      kind: z.literal("recorded"),
      matchedBy: matchKindSchema,
    }),
    z.object({
      config: z.string().nullable(),
      id: z.string(),
      kind: z.literal("discovered"),
      matchedBy: matchKindSchema,
      root: z.string(),
    }),
  ]);

export const workspaceConfigSchema = z.object({
  agents: z.array(
    z.object({
      id: z.string(),
      model: z.string().optional(),
      provider: z.string().optional(),
    })
  ),
  definitions: z.array(z.unknown()),
  monitors: z.array(z.unknown()),
  observers: z.array(
    z.object({
      name: z.string(),
      source: z.string(),
      types: z.array(z.string()).optional(),
    })
  ),
  root: z.string(),
  schedules: z.array(z.unknown()),
  source: z.string().nullable(),
}) as unknown as z.ZodType<WorkspaceConfig>;

export const daemonTaskQuerySchema = z.strictObject({
  ...taskQuerySchema.shape,
  cursor: pageCursorSchema.optional(),
  limit: pageLimitSchema.optional(),
});

export const daemonReadyQuerySchema = z.strictObject({
  ...readyQuerySchema.shape,
  cursor: pageCursorSchema.optional(),
  limit: pageLimitSchema.optional(),
});

export const taskItemSchema = z.object({
  dependents: z.array(taskSchema).optional(),
  dependsOn: z.array(taskSchema).optional(),
  task: taskNodeSchema,
  workspaceId: z.string(),
});

export const taskListItemSchema = z.object({
  task: taskNodeSchema,
  workspaceId: z.string(),
});

export const taskReadyItemSchema = z.object({
  task: taskSchema,
  workspaceId: z.string(),
});

export const taskDependenciesResultSchema = z.object({
  dependents: taskRelationsSchema.shape.dependents,
  dependsOn: taskRelationsSchema.shape.dependsOn,
  workspaceId: z.string(),
});

const sessionRecordWireSchema = z.object({
  createdAt: z.int(),
  id: z.string(),
  parentMessageId: z.string().nullable().optional(),
  parentSessionId: z.string().nullable().optional(),
  recursionDepth: z.int().optional(),
  revision: z.int().optional(),
  status: z.string(),
  title: z.string().nullable(),
  updatedAt: z.int(),
}) as unknown as z.ZodType<SessionRecord>;

export const sessionItemSchema = z.object({
  messages: z.int().nonnegative(),
  session: sessionRecordWireSchema,
  summarized: z.boolean(),
  workspaceId: z.string(),
});

const artifactWireSchema = z.object({
  archivedAt: z.int().nullable(),
  contentId: z.string().nullable(),
  createdAt: z.int(),
  id: z.string(),
  metadata: z.record(z.string(), z.unknown()),
  name: z.string(),
  publishedAt: z.int().nullable(),
  status: z.string(),
  type: z.string(),
  updatedAt: z.int(),
}) as unknown as z.ZodType<Artifact>;

export const artifactIncludeSchema = z.enum(["blobs"]);
export type ArtifactInclude = z.infer<typeof artifactIncludeSchema>;

export const artifactFileSchema = z.object({
  blob: z.string().nullable().optional(),
  path: z.string(),
});

export const artifactItemSchema = z.object({
  artifact: artifactWireSchema,
  workspaceId: z.string(),
});

const containerRowWireSchema = containerRowSchema
  .unwrap()
  .extend({
    nativeId: z.string().optional(),
  })
  .readonly();

export const sandboxItemSchema = z.object({
  sandbox: containerRowWireSchema,
  workspaceId: z.string(),
});

const sessionRefSchema: z.ZodType<SessionRef> = z.object({
  id: z.string().min(1),
  implementation: z.string().optional(),
  input: z.json().optional(),
  instance: z.string().optional(),
  model: z.string().optional(),
  noInput: z.literal(true).optional(),
  provider: z.string().optional(),
});

const runInfoStatusSchema = z.enum([
  "queued",
  "running",
  "awaiting_approval",
  "suspended",
  "completed",
  "failed",
  "cancelled",
]);

const pendingApprovalSchema = z.object({
  agentId: z.string().optional(),
  inputSummary: z.string().optional(),
  requestId: z.string(),
  sessionId: z.string(),
  toolName: z.string(),
});

export const runListQuerySchema: z.ZodType<RunListQuery> = z.strictObject({
  cursor: pageCursorSchema.optional(),
  kind: z.enum(["agent", "workflow"]).optional(),
  limit: pageLimitSchema.optional(),
  name: z.string().optional(),
  status: z.array(runInfoStatusSchema).optional(),
});

export const runInfoSchema = z.object({
  endedAt: z.string().optional(),
  error: z.string().optional(),
  kind: z.enum(["agent", "workflow"]),
  name: z.string(),
  output: z.unknown().optional(),
  pendingApproval: pendingApprovalSchema.optional(),
  queuedAt: z.string().optional(),
  runId: z.string(),
  session: sessionRefSchema.optional(),
  startedAt: z.string().optional(),
  status: runInfoStatusSchema,
  text: z.string().optional(),
}) satisfies z.ZodType<RunInfo>;

const runItemSchema = z.object({
  ...runInfoSchema.shape,
  workspaceId: z.string(),
});

export const runGetResultSchema = z.object({
  item: runItemSchema,
  record: RunRecordSchema.optional(),
});

export const runListItemSchema = z.object({
  endedAt: z.string().optional(),
  error: z.string().optional(),
  id: z.string(),
  kind: z.enum(["agent", "workflow"]),
  name: z.string(),
  pendingApproval: pendingApprovalSchema.optional(),
  queuedAt: z.string(),
  record: RunRecordSchema.optional(),
  session: sessionRefSchema.optional(),
  startedAt: z.string().optional(),
  status: runInfoStatusSchema,
  workspaceId: z.string(),
}) satisfies z.ZodType<RunSummary & { readonly workspaceId: string }>;

export const dispatchInfoSchema: z.ZodType<DispatchInfo> = z.object({
  kind: z.enum(["agent", "workflow"]),
  name: z.string(),
  runId: z.string(),
  session: sessionRefSchema.optional(),
  status: runInfoStatusSchema,
});

export const dispatchAgentParamsSchema = z.strictObject({
  ...dispatchSchema.shape,
  workspace: z.string().min(1),
});

export const rollResultSchema: z.ZodType<RollResult> = z.object({
  lines: z.array(z.string()),
  skipped: z.string().optional(),
  value: z.unknown().optional(),
});

export const launchInputValuesSchema: z.ZodType<InputValues> = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean()]).optional()
);

export const feedAnswerSchema: z.ZodType<FeedAnswer> = z.union([
  z.string(),
  z.strictObject({
    choice: z.string(),
    note: z.string().optional(),
  }),
]);

export const dashboardSnapshotSchema = z.object({
  definitions: z.array(z.unknown()),
  diagnostics: z.array(z.unknown()).optional(),
  feed: z.array(z.unknown()),
  mode: z.enum(["snapshot", "live"]),
  notices: z.array(z.string()).optional(),
  runs: z.array(z.unknown()),
  settings: z.unknown().optional(),
  setupLogs: z.array(z.unknown()).optional(),
  status: z.string(),
  triggers: z.array(z.unknown()),
  usage: z.unknown().optional(),
  workspace: z.string(),
  workspaceId: z.string().optional(),
}) as unknown as z.ZodType<DashboardSnapshot>;

export const providerUsageReportSchema = z.object({
  accounts: z.array(z.unknown()),
  fetchedAt: z.int(),
  prices: z.array(z.unknown()),
}) as unknown as z.ZodType<ProviderUsageReport>;
