import { z } from "zod";
import { busyError } from "~/database/busy";
import { RunRecordSchema } from "~/lib/runs/records";
import type { LiveWork } from "~/lib/runs/step-work";
import {
  type ActivityRecord,
  activityRecordSchema,
} from "~/lib/sandbox/activities";
import type { LiveRun } from "~/model/dashboard";
import { RunNotFoundError } from "~/model/errors";
import { DaemonCommandError, type ErrorCandidate } from "~/process/contract";
import { setupDraftSchema } from "~/process/contract-schemas";

export const PROTOCOL = 2;

const requestSchema = z.object({
  id: z.number().int().nonnegative(),
  method: z.string().min(1),
  params: z.unknown().optional(),
});
export type Request = z.infer<typeof requestSchema>;

const errorCandidateSchema = z.object({
  id: z.string(),
  root: z.string(),
});

const errorSchema = z.object({
  candidates: z.array(errorCandidateSchema).optional(),
  code: z.string().optional(),
  hint: z.string().optional(),
  message: z.string(),
  name: z.string().optional(),
});
export type WireError = z.infer<typeof errorSchema>;

const responseSchema = z.object({
  error: errorSchema.optional(),
  id: z.number().int().nonnegative(),
  result: z.unknown().optional(),
});
export type Response = z.infer<typeof responseSchema>;

const notificationSchema = z.object({
  method: z.string().min(1),
  params: z.unknown().optional(),
});

const messageSchema = z.union([
  requestSchema,
  responseSchema,
  notificationSchema,
]);
export type Message = z.infer<typeof messageSchema>;

export function isResponse(message: Message): message is Response {
  return "id" in message && !("method" in message);
}

export function isRequest(message: Message): message is Request {
  return "id" in message && "method" in message;
}

export function encode(message: Message): string {
  return `${JSON.stringify(message)}\n`;
}

export function decode(line: string): Message | undefined {
  try {
    const parsed = messageSchema.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export const MAX_LINE_BYTES = 1024 * 1024;

export function lineSplitter(
  onLine: (line: string) => void,
  onOverflow: () => void
) {
  let buffer = "";
  let size = 0;
  let over = false;
  const overflow = (): void => {
    over = true;
    buffer = "";
    onOverflow();
  };
  return (chunk: string): void => {
    if (over) {
      return;
    }
    let start = 0;
    let newline = chunk.indexOf("\n");
    while (newline !== -1) {
      const piece = chunk.slice(start, newline);
      if (size + Buffer.byteLength(piece) > MAX_LINE_BYTES) {
        overflow();
        return;
      }
      const line = (buffer + piece).trim();
      buffer = "";
      size = 0;
      if (line.length > 0) {
        onLine(line);
      }
      start = newline + 1;
      newline = chunk.indexOf("\n", start);
    }
    const rest = chunk.slice(start);
    size += Buffer.byteLength(rest);
    if (size > MAX_LINE_BYTES) {
      overflow();
      return;
    }
    buffer += rest;
  };
}

export function wireError(error: unknown): WireError {
  if (error instanceof DaemonCommandError || error instanceof RemoteError) {
    return {
      ...(error.candidates === undefined
        ? {}
        : { candidates: [...error.candidates] }),
      code: error.code ?? "failed",
      ...(error.hint === undefined ? {} : { hint: error.hint }),
      message: error.message,
      name: error.name,
    };
  }
  if (error instanceof RunNotFoundError) {
    return {
      code: error.code,
      message: error.message,
      name: error.name,
    };
  }
  const busy = busyError(error);
  if (busy !== undefined) {
    return {
      code: "not_ready",
      message: busy.message,
      name: busy.name,
    };
  }
  if (error instanceof Error) {
    return error.name === "Error"
      ? { code: "failed", message: error.message }
      : { code: "failed", message: error.message, name: error.name };
  }
  return { code: "failed", message: String(error) };
}

export class RemoteError extends Error {
  readonly candidates?: readonly ErrorCandidate[];
  readonly code?: string;
  readonly hint?: string;

  constructor(wire: WireError) {
    super(wire.message);
    this.name = wire.name ?? "RemoteError";
    this.code = wire.code;
    this.hint = wire.hint;
    this.candidates = wire.candidates;
  }
}

export const DAEMON_METHODS = {
  hello: "hello",
  register: "register",
  shutdown: "shutdown",
  subscribe: "subscribe",
  unsubscribe: "unsubscribe",
} as const;

export const helloResultSchema = z.object({
  artifacts: z.string(),
  pid: z.number(),
  protocol: z.number(),
  startedAt: z.string(),
  state: z.string(),
  version: z.string(),
});
export type HelloResult = z.infer<typeof helloResultSchema>;

export const registerParamsSchema = z.object({ token: z.string().min(1) });

export const workspaceIdPassthroughSchema = z.looseObject({
  id: z.string().min(1),
});

export const WORKSPACE_PREFIX = "workspace.";

export const WORKSPACE_METHODS = {
  answer: "answer",
  cancel: "cancel",
  cancelRun: "cancelRun",
  deleteTrigger: "deleteTrigger",
  describe: "describe",
  dispatchAgent: "dispatchAgent",
  dispatchWorkflow: "dispatchWorkflow",
  getRun: "getRun",
  launch: "launch",
  listRuns: "listRuns",
  pause: "pause",
  providerUsage: "providerUsage",
  resume: "resume",
  roll: "roll",
  send: "send",
  setTriggerEnabled: "setTriggerEnabled",
  snapshot: "snapshot",
  steer: "steer",
  stopActivity: "stopActivity",
  tasks: "tasks",
} as const;
export type WorkspaceMethod =
  (typeof WORKSPACE_METHODS)[keyof typeof WORKSPACE_METHODS];

export function isWorkspaceMethod(name: string): name is WorkspaceMethod {
  return Object.values(WORKSPACE_METHODS).some((method) => method === name);
}

export const GENERATION_NOTIFICATIONS = {
  handed: "handed",
  line: "line",
  read: "read",
} as const;

export const GENERATION_METHODS = {
  host: "host",
  liveWork: "liveWork",
  load: "load",
  retire: "retire",
  start: "start",
  stop: "stop",
  takeHanded: "takeHanded",
  takeQueued: "takeQueued",
  unhost: "unhost",
} as const;

export const GENERATION_STOP_TIMEOUT_MS = 30_000;

const liveWorkSchema: z.ZodType<LiveWork> = z.discriminatedUnion("kind", [
  z.object({
    agent: z.string().optional(),
    id: z.string(),
    input: z.literal("steer"),
    kind: z.literal("agent"),
    model: z.string().optional(),
    provider: z.string().optional(),
    sessionId: z.string(),
    stepId: z.string(),
  }),
  z.object({
    command: z.string(),
    id: z.string(),
    input: z.enum(["stdin", "none"]),
    kind: z.literal("command"),
    pid: z.number().int().optional(),
    stepId: z.string(),
  }),
]);

export const liveRunsSchema: z.ZodType<LiveRun[]> = z.array(
  z.object({ record: RunRecordSchema, work: z.array(liveWorkSchema) })
);

export const activityRecordsSchema: z.ZodType<ActivityRecord[]> =
  z.array(activityRecordSchema);

export const liveWorkSnapshotSchema = z.union([
  z.object({
    activities: activityRecordsSchema,
    runs: liveRunsSchema,
  }),
  liveRunsSchema.transform((runs) => ({
    activities: [] as ActivityRecord[],
    runs,
  })),
]);

const identitySchema = z.object({
  pid: z.number().int(),
  started: z.string().nullable(),
});

const workspaceLoadSchema = z.object({
  error: z.string().optional(),
  id: z.string().optional(),
  root: z.string(),
});
export type WorkspaceLoadResult = z.infer<typeof workspaceLoadSchema>;

export const loadResultSchema = z.object({
  identity: identitySchema,
  loads: z.array(workspaceLoadSchema),
});
export type LoadResult = z.infer<typeof loadResultSchema>;

export const startParamsSchema = z.object({
  setups: z.record(z.string(), setupDraftSchema).optional(),
});

export const startResultSchema = z.object({
  loads: z.array(workspaceLoadSchema),
});

export const hostParamsSchema = z.object({
  config: z.string().nullable(),
  root: z.string(),
  setup: setupDraftSchema.optional(),
});

export const hostResultSchema = z.object({
  config: z.string().nullable(),
  id: z.string(),
  root: z.string(),
});

export const readParamsSchema = z.object({
  file: z.string(),
  readAt: z.number(),
  root: z.string(),
});

export const handedParamsSchema = z.object({
  id: z.string(),
  runId: z.string(),
});

export const queuedParamsSchema = z.object({
  id: z.string(),
  owner: identitySchema,
  runId: z.string(),
});

export const queuedTakeSchema = z.discriminatedUnion("taken", [
  z.object({ taken: z.literal(true) }),
  z.object({ taken: z.literal(false), why: z.string() }),
]);

export const retireParamsSchema = z.object({
  successor: identitySchema,
});

export const lineParamsSchema = z.object({
  id: z.string().optional(),
  line: z.string(),
  root: z.string().optional(),
});

export const CLIENT_NOTIFICATIONS = {
  line: "line",
  workspace: "workspace",
} as const;
