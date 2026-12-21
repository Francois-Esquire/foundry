import { readyQuerySchema, taskQuerySchema } from "@foundry/tasks";
import { z } from "zod";
import { ToolRefusal } from "~/mcp/errors";
import type { RunListQuery } from "~/model/connection";
import type { CommandWireInput } from "~/process/contract";
import {
  type ArtifactInclude,
  artifactIncludeSchema,
} from "~/process/contract-schemas";

export type Item = Record<string, unknown>;

const LIST_RESOURCES = [
  "workspaces",
  "definitions",
  "tasks",
  "runs",
  "sessions",
  "artifacts",
  "sandboxes",
] as const;
type ListResource = (typeof LIST_RESOURCES)[number];

const GET_RESOURCES = [
  "workspace",
  "definition",
  "task",
  "run",
  "session",
  "artifact",
  "sandbox",
] as const;
type GetResource = (typeof GET_RESOURCES)[number];

const RUN_STATUSES = [
  "queued",
  "running",
  "awaiting_approval",
  "suspended",
  "completed",
  "failed",
  "cancelled",
] as const;

const TASK_FIELDS = [
  "id",
  "title",
  "description",
  "status",
  "parentId",
  "path",
  "depth",
  "tags",
  "metadata",
  "revision",
  "createdAt",
  "updatedAt",
  "settledAt",
] as const;
const TASK_RELATIONS = ["dependsOn", "dependents"] as const;
const SUMMARY_FIELDS = [
  "id",
  "root",
  "source",
  "state",
  "error",
  "pid",
  "warnings",
];
const CONFIG_FIELDS = [
  "definitions",
  "agents",
  "schedules",
  "monitors",
  "observers",
] as const;
const DEFINITION_FIELDS = [
  "name",
  "kind",
  "description",
  "inputSchema",
  "input",
  "origin",
];
const RUN_FIELDS = [
  "id",
  "kind",
  "name",
  "status",
  "pendingApproval",
  "queuedAt",
  "startedAt",
  "endedAt",
  "error",
  "output",
  "text",
  "session",
];
const SESSION_FIELDS = [
  "id",
  "title",
  "status",
  "messages",
  "summarized",
  "parentSessionId",
  "parentMessageId",
  "recursionDepth",
  "revision",
  "createdAt",
  "updatedAt",
  "workspaceId",
];
const ARTIFACT_LIST_FIELDS = [
  "id",
  "name",
  "type",
  "status",
  "contentId",
  "metadata",
  "createdAt",
  "updatedAt",
  "publishedAt",
  "archivedAt",
  "workspaceId",
];
const ARTIFACT_GET_FIELDS = [...ARTIFACT_LIST_FIELDS, "files"];
const SANDBOX_FIELDS = [
  "id",
  "status",
  "nativeId",
  "holder",
  "spec",
  "createdAt",
  "updatedAt",
  "workspaceId",
];

interface ListSpec {
  readonly defaults: readonly string[];
  readonly depth: boolean;
  readonly fields: readonly string[];
  readonly filters: readonly string[];
  readonly identity: string;
  readonly workspace: boolean;
}

const LISTS: Readonly<Record<ListResource, ListSpec>> = {
  artifacts: {
    defaults: ["id", "name", "type", "status", "updatedAt"],
    depth: false,
    fields: ARTIFACT_LIST_FIELDS,
    filters: [],
    identity: "id",
    workspace: true,
  },
  definitions: {
    defaults: ["name", "kind", "description"],
    depth: false,
    fields: DEFINITION_FIELDS,
    filters: ["kind", "name"],
    identity: "name",
    workspace: true,
  },
  runs: {
    defaults: ["id", "kind", "name", "status", "pendingApproval", "queuedAt"],
    depth: false,
    fields: [
      "id",
      "kind",
      "name",
      "status",
      "pendingApproval",
      "queuedAt",
      "startedAt",
      "endedAt",
      "error",
      "session",
      "workspaceId",
    ],
    filters: ["status", "name", "kind"],
    identity: "id",
    workspace: true,
  },
  sandboxes: {
    defaults: ["id", "status", "holder", "updatedAt"],
    depth: false,
    fields: SANDBOX_FIELDS,
    filters: [],
    identity: "id",
    workspace: true,
  },
  sessions: {
    defaults: ["id", "title", "status", "messages", "updatedAt"],
    depth: false,
    fields: SESSION_FIELDS,
    filters: [],
    identity: "id",
    workspace: true,
  },
  tasks: {
    defaults: [
      "id",
      "title",
      "status",
      "parentId",
      "tags",
      "revision",
      "updatedAt",
    ],
    depth: true,
    fields: [...TASK_FIELDS, "workspaceId"],
    filters: ["status", "parentId", "tags", "ready", "metadata"],
    identity: "id",
    workspace: true,
  },
  workspaces: {
    defaults: ["id", "root", "source", "state", "error", "warnings"],
    depth: false,
    fields: SUMMARY_FIELDS,
    filters: [],
    identity: "id",
    workspace: false,
  },
};

interface GetSpec {
  readonly defaults: readonly string[];
  readonly depth: boolean;
  readonly fields: readonly string[];
  readonly identity: string;
}

const GETS: Readonly<Record<GetResource, GetSpec>> = {
  artifact: {
    defaults: ARTIFACT_GET_FIELDS,
    depth: false,
    fields: ARTIFACT_GET_FIELDS,
    identity: "id",
  },
  definition: {
    defaults: DEFINITION_FIELDS,
    depth: false,
    fields: DEFINITION_FIELDS,
    identity: "name",
  },
  run: {
    defaults: RUN_FIELDS,
    depth: false,
    fields: [...RUN_FIELDS, "workspaceId"],
    identity: "id",
  },
  sandbox: {
    defaults: SANDBOX_FIELDS,
    depth: false,
    fields: SANDBOX_FIELDS,
    identity: "id",
  },
  session: {
    defaults: SESSION_FIELDS,
    depth: false,
    fields: SESSION_FIELDS,
    identity: "id",
  },
  task: {
    defaults: [...TASK_FIELDS],
    depth: true,
    fields: [...TASK_FIELDS, ...TASK_RELATIONS, "workspaceId"],
    identity: "id",
  },
  workspace: {
    defaults: [...SUMMARY_FIELDS, ...CONFIG_FIELDS],
    depth: false,
    fields: [...SUMMARY_FIELDS, ...CONFIG_FIELDS],
    identity: "id",
  },
};

function describeListFields(): string {
  const entries = LIST_RESOURCES.map((resource) => {
    const spec = LISTS[resource];
    const extras = spec.fields.filter(
      (field) => !spec.defaults.includes(field)
    );
    const defaults = `${spec.defaults.join(", ")} (default)`;
    return extras.length === 0
      ? `${resource}: ${defaults}`
      : `${resource}: ${defaults}, ${extras.join(", ")}`;
  });
  return `Top-level fields per item. ${entries.join(". ")}. The identity field (id, or name for definitions) is always kept.`;
}

function describeListFilters(): string {
  const none = LIST_RESOURCES.filter(
    (resource) => LISTS[resource].filters.length === 0
  );
  const some = LIST_RESOURCES.filter(
    (resource) => LISTS[resource].filters.length > 0
  ).map((resource) => `${resource}: ${LISTS[resource].filters.join(", ")}`);
  return `Resource-specific filters. ${none.join(", ")}: none. ${some.join(". ")}.`;
}

function describeGetFields(): string {
  const entries = GET_RESOURCES.map((resource) => {
    const spec = GETS[resource];
    if (resource === "workspace") {
      return `${resource}: ${SUMMARY_FIELDS.join(", ")}, and, when hosted and ready, ${CONFIG_FIELDS.join(", ")}`;
    }
    const extras = spec.fields.filter(
      (field) => !spec.defaults.includes(field)
    );
    return extras.length === 0
      ? `${resource}: ${spec.defaults.join(", ")}`
      : `${resource}: ${spec.defaults.join(", ")}, and opt-in ${extras.join(", ")}`;
  });
  return `Top-level fields to return; every default field when omitted. ${entries.join(". ")}. The identity field (id, or name for a definition) is always kept.`;
}

const WORKSPACE_DESCRIPTION =
  "A workspace id, path, or unique directory name from list (resource: workspaces); defaults to the active workspace when omitted.";

export const WORKSPACE_INPUT = z
  .string()
  .min(1)
  .optional()
  .describe(WORKSPACE_DESCRIPTION);

const FIELDS_INPUT = z
  .array(z.string().min(1))
  .optional()
  .describe(
    "Top-level fields to return; the identity field (id, or name for definitions) is always kept. Omit for the resource's default fields."
  );

export const listInput = z.strictObject({
  cursor: z
    .int()
    .min(0)
    .optional()
    .describe("Where the page starts: the nextCursor of the previous page."),
  depth: z
    .int()
    .min(0)
    .optional()
    .describe("tasks only: levels of subtasks to expand under each task."),
  fields: FIELDS_INPUT.describe(describeListFields()),
  filter: z
    .looseObject({
      kind: z
        .string()
        .optional()
        .describe(
          'definitions: "workflow" or "step". runs: "agent" or "workflow".'
        ),
      name: z
        .string()
        .optional()
        .describe("definitions and runs: an exact definition or agent name."),
      parentId: z
        .string()
        .nullable()
        .optional()
        .describe("tasks: a parent task id, or null for root tasks."),
      ready: z
        .boolean()
        .optional()
        .describe(
          "tasks: true lists open tasks nothing holds back (what is next); refuses status, parentId and depth."
        ),
      status: z
        .union([z.string(), z.array(z.string())])
        .optional()
        .describe(
          `tasks: one of open, active, completed, cancelled. runs: one or more of ${RUN_STATUSES.join(", ")}.`
        ),
      tags: z
        .looseObject({
          all: z.array(z.string()).optional(),
          any: z.array(z.string()).optional(),
        })
        .optional()
        .describe(
          "tasks: all lists tasks carrying every tag given, any those carrying at least one."
        ),
    })
    .optional()
    .describe(describeListFilters()),
  limit: z.int().min(1).optional().describe("The most items to return."),
  resource: z.enum(LIST_RESOURCES).describe("What to list."),
  workspace: WORKSPACE_INPUT.describe(
    `${WORKSPACE_DESCRIPTION} Refused for resource workspaces.`
  ),
});
export type ListInput = z.infer<typeof listInput>;

export const getInput = z.strictObject({
  depth: z
    .int()
    .min(0)
    .optional()
    .describe("task only: levels of subtasks to expand."),
  fields: FIELDS_INPUT.describe(describeGetFields()),
  id: z
    .string()
    .min(1)
    .optional()
    .describe(
      "The workspace id, path, or unique directory name (defaults to the active workspace when omitted), definition name, task id, run id, session id, artifact id, or sandbox id."
    ),
  include: z
    .array(artifactIncludeSchema)
    .optional()
    .describe(
      'artifact only: extras to add. "blobs" adds each file\'s on-disk blob path as blob.'
    ),
  resource: z.enum(GET_RESOURCES).describe("What to read."),
  workspace: WORKSPACE_INPUT.describe(
    `${WORKSPACE_DESCRIPTION} Refused for resource workspace; pass the workspace selector as id instead. Optional for task, run, session, artifact, and sandbox (ID-first lookup across known workspaces when omitted).`
  ),
});
export type GetInput = z.infer<typeof getInput>;

const pageQuery = (input: ListInput) => ({
  ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
  ...(input.limit === undefined ? {} : { limit: input.limit }),
});

export type PageQuery = ReturnType<typeof pageQuery>;

type TaskListRequest =
  | {
      readonly kind: "list";
      readonly query: NonNullable<CommandWireInput<"tasks.list">["query"]>;
    }
  | {
      readonly kind: "ready";
      readonly query: NonNullable<CommandWireInput<"tasks.ready">["query"]>;
    };

export type ListRequest =
  | {
      readonly fields: readonly string[];
      readonly page: PageQuery;
      readonly resource: "workspaces";
    }
  | {
      readonly fields: readonly string[];
      readonly filter: {
        readonly kind?: "step" | "workflow";
        readonly name?: string;
      };
      readonly page: PageQuery;
      readonly resource: "definitions";
      readonly workspace?: string;
    }
  | {
      readonly fields: readonly string[];
      readonly resource: "tasks";
      readonly task: TaskListRequest;
      readonly workspace?: string;
    }
  | {
      readonly fields: readonly string[];
      readonly query: RunListQuery;
      readonly resource: "runs";
      readonly workspace?: string;
    }
  | {
      readonly fields: readonly string[];
      readonly page: PageQuery;
      readonly resource: "artifacts" | "sandboxes" | "sessions";
      readonly workspace?: string;
    };

export type GetRequest =
  | {
      readonly config: boolean;
      readonly explicit: boolean;
      readonly fields: readonly string[];
      readonly id?: string;
      readonly resource: "workspace";
    }
  | {
      readonly fields: readonly string[];
      readonly id: string;
      readonly include?: readonly ArtifactInclude[];
      readonly resource:
        | "artifact"
        | "definition"
        | "run"
        | "sandbox"
        | "session";
      readonly workspace?: string;
    }
  | {
      readonly depth?: number;
      readonly fields: readonly string[];
      readonly id: string;
      readonly relations: boolean;
      readonly resource: "task";
      readonly workspace?: string;
    };

const listNames = (values: readonly string[]): string =>
  values.map((value) => `"${value}"`).join(", ");

function chosenFields(
  what: string,
  spec: {
    readonly defaults: readonly string[];
    readonly fields: readonly string[];
    readonly identity: string;
  },
  fields: readonly string[] | undefined
): readonly string[] {
  if (fields === undefined) {
    return spec.defaults;
  }
  const unknown = fields.filter((field) => !spec.fields.includes(field));
  if (unknown.length > 0) {
    throw new ToolRefusal(
      "invalid_fields",
      `${what} has no field ${listNames(unknown)}; its fields are ${listNames(spec.fields)}`
    );
  }
  return [spec.identity, ...fields.filter((field) => field !== spec.identity)];
}

function refuseArgument(message: string): never {
  throw new ToolRefusal("invalid_argument", message);
}

function validateFilters<T>(
  what: string,
  schema: z.ZodType<T>,
  value: unknown
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ToolRefusal(
      "invalid_filter",
      `${what}: ${z.prettifyError(parsed.error)}`
    );
  }
  return parsed.data;
}

const definitionFilter = z.strictObject({
  kind: z.enum(["workflow", "step"]).optional(),
  name: z.string().optional(),
});

const runStatus = z.enum(RUN_STATUSES);
const runFilter = z.strictObject({
  kind: z.enum(["agent", "workflow"]).optional(),
  name: z.string().optional(),
  status: z.union([runStatus, z.array(runStatus).min(1)]).optional(),
});

function taskQuery(
  input: ListInput,
  filter: Readonly<Record<string, unknown>>
): TaskListRequest {
  const { ready, ...rest } = filter;
  if (ready === undefined) {
    return {
      kind: "list",
      query: validateFilters("list tasks filter", taskQuerySchema, {
        ...rest,
        ...pageQuery(input),
        ...(input.depth === undefined ? {} : { depth: input.depth }),
      }),
    };
  }
  if (ready !== true) {
    throw new ToolRefusal(
      "invalid_filter",
      "filter.ready takes only true; omit it to list tasks whatever holds them back"
    );
  }
  const refused = ["status", "parentId"].filter((key) => key in rest);
  if (refused.length > 0) {
    throw new ToolRefusal(
      "invalid_filter",
      `filter.ready lists open tasks nothing holds back, so it takes no ${listNames(refused)}; ready takes tags and metadata`
    );
  }
  if (input.depth !== undefined) {
    refuseArgument(
      "filter.ready lists tasks without subtasks; it takes no depth"
    );
  }
  return {
    kind: "ready",
    query: validateFilters("list tasks filter", readyQuerySchema, {
      ...rest,
      ...pageQuery(input),
    }),
  };
}

function singularOf(resource: ListResource): string {
  return resource === "sandboxes" ? "sandbox" : resource.slice(0, -1);
}

export function narrowList(input: ListInput): ListRequest {
  const { resource } = input;
  const spec = LISTS[resource];
  const what = `list ${resource}`;
  if (input.workspace !== undefined && !spec.workspace) {
    refuseArgument(
      `${what} reads every workspace and takes no workspace; get (resource: workspace) reads one`
    );
  }
  if (input.depth !== undefined && !spec.depth) {
    refuseArgument(`${what} takes no depth; only tasks expand subtasks`);
  }
  const filter: Readonly<Record<string, unknown>> = input.filter ?? {};
  const strange = Object.keys(filter).filter(
    (key) => !spec.filters.includes(key)
  );
  if (strange.length > 0) {
    throw new ToolRefusal(
      "invalid_filter",
      spec.filters.length === 0
        ? `${what} takes no filter; got ${listNames(strange)}`
        : `${what} takes filter keys ${listNames(spec.filters)}; got ${listNames(strange)}`
    );
  }
  const fields = chosenFields(
    `a listed ${singularOf(resource)}`,
    spec,
    input.fields
  );
  const scoped =
    input.workspace === undefined ? {} : { workspace: input.workspace };
  switch (resource) {
    case "workspaces":
      return { fields, page: pageQuery(input), resource };
    case "definitions":
      return {
        fields,
        filter: validateFilters(`${what} filter`, definitionFilter, filter),
        page: pageQuery(input),
        resource,
        ...scoped,
      };
    case "tasks":
      return {
        fields,
        resource,
        task: taskQuery(input, filter),
        ...scoped,
      };
    case "runs": {
      const { status, ...rest } = validateFilters(
        `${what} filter`,
        runFilter,
        filter
      );
      return {
        fields,
        query: {
          ...rest,
          ...pageQuery(input),
          ...(status === undefined
            ? {}
            : { status: typeof status === "string" ? [status] : status }),
        },
        resource,
        ...scoped,
      };
    }
    case "sessions":
    case "artifacts":
    case "sandboxes":
      return { fields, page: pageQuery(input), resource, ...scoped };
    default:
      return resource satisfies never;
  }
}

export function narrowGet(input: GetInput): GetRequest {
  const { resource } = input;
  const spec = GETS[resource];
  const what = `get ${resource}`;
  if (input.depth !== undefined && !spec.depth) {
    refuseArgument(`${what} takes no depth; only a task expands subtasks`);
  }
  if (input.include !== undefined && resource !== "artifact") {
    refuseArgument(`${what} takes no include; only an artifact has blobs`);
  }
  const fields = chosenFields(`a ${resource}`, spec, input.fields);
  if (resource === "workspace") {
    if (input.workspace !== undefined) {
      refuseArgument(`${what} takes the workspace's id as id, not workspace`);
    }
    return {
      config: fields.some((field) =>
        (CONFIG_FIELDS as readonly string[]).includes(field)
      ),
      explicit: input.fields !== undefined,
      fields,
      ...(input.id === undefined ? {} : { id: input.id }),
      resource,
    };
  }
  if (input.id === undefined) {
    refuseArgument(
      `${what} needs an id: the ${resource === "definition" ? "definition's name" : `${resource}'s id`}`
    );
  }
  const scoped =
    input.workspace === undefined ? {} : { workspace: input.workspace };
  if (resource === "task") {
    return {
      ...(input.depth === undefined ? {} : { depth: input.depth }),
      fields,
      id: input.id,
      relations: fields.some((field) =>
        (TASK_RELATIONS as readonly string[]).includes(field)
      ),
      resource,
      ...scoped,
    };
  }
  return {
    fields,
    id: input.id,
    ...(input.include === undefined ? {} : { include: input.include }),
    resource,
    ...scoped,
  };
}

export function pickFields(
  value: object,
  fields: readonly string[],
  nested?: string
): Item {
  const source = value as Item;
  const item: Item = {};
  for (const field of fields) {
    if (source[field] !== undefined) {
      item[field] = source[field];
    }
  }
  const children = nested === undefined ? undefined : source[nested];
  if (nested !== undefined && Array.isArray(children)) {
    item[nested] = children.map((child: object) =>
      pickFields(child, fields, nested)
    );
  }
  return item;
}
