import { z } from "zod";

export const PROTOCOL = 5;

export const STEWARD_RETRY_RETIRING_CODE = "steward_retry_retiring";
export const PEER_GONE_CODE = "peer_gone";
export const PEER_TIMEOUT_CODE = "peer_timeout";

export const PEER_METHODS = {
  liveWork: "peer.liveWork",
  unhost: "peer.unhost",
} as const;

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
export type WireErrorCandidate = z.infer<typeof errorCandidateSchema>;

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

function isWireErrorCandidate(value: unknown): value is WireErrorCandidate {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Record<string, unknown>).id === "string" &&
    typeof (value as Record<string, unknown>).root === "string"
  );
}

const WIRE_CODE = /^[a-z][a-z0-9_]*$/;

export function wireError(error: unknown): WireError {
  if (error instanceof Error) {
    const record = error as unknown as Record<string, unknown>;
    const code =
      typeof record.code === "string" && WIRE_CODE.test(record.code)
        ? record.code
        : "failed";
    const hint = typeof record.hint === "string" ? record.hint : undefined;
    const candidates = Array.isArray(record.candidates)
      ? record.candidates.filter(isWireErrorCandidate)
      : undefined;
    return {
      ...(candidates === undefined ? {} : { candidates }),
      code,
      ...(hint === undefined ? {} : { hint }),
      message: error.message,
      ...(error.name === "Error" ? {} : { name: error.name }),
    };
  }
  return { code: "failed", message: String(error) };
}

export class RemoteError extends Error {
  readonly candidates?: readonly WireErrorCandidate[];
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
  status: "steward.status",
  subscribe: "subscribe",
  unsubscribe: "unsubscribe",
} as const;

export const STEWARD_METHODS = {
  peerCall: "steward.peerCall",
  reload: "steward.reload",
} as const;

export const STEWARD_NOTIFICATIONS = {
  clientClosed: "clientClosed",
  log: "steward.log",
  notify: "steward.notify",
  peers: "peers",
  stopping: "stopping",
} as const;

export const GENERATION_METHODS = {
  clientRequest: "clientRequest",
  load: "load",
  peerRequest: "peerRequest",
  retire: "retire",
  start: "start",
  stop: "stop",
} as const;

export const CLIENT_NOTIFICATIONS = {
  changed: "changed",
  generation: "generation",
  line: "line",
  workspace: "workspace",
} as const;

export const GENERATION_STOP_TIMEOUT_MS = 30_000;

export const helloResultSchema = z.object({
  artifacts: z.string(),
  pid: z.number(),
  protocol: z.number(),
  startedAt: z.string(),
  state: z.string(),
  version: z.string(),
});
export type HelloResult = z.infer<typeof helloResultSchema>;

const generationRoleSchema = z.enum(["candidate", "current", "retiring"]);
export type GenerationRole = z.infer<typeof generationRoleSchema>;

const stewardPeerSchema = z.object({
  id: z.string().min(1),
  pid: z.number().int(),
  started: z.string().nullable(),
});
export type StewardPeer = z.infer<typeof stewardPeerSchema>;

export const stewardGenerationSchema = stewardPeerSchema.extend({
  role: generationRoleSchema,
});
export type StewardGeneration = z.infer<typeof stewardGenerationSchema>;

export const stewardStatusSchema = z.object({
  generations: z.array(stewardGenerationSchema),
  pid: z.number().int(),
  startedAt: z.string(),
});
export type StewardStatus = z.infer<typeof stewardStatusSchema>;

export const registerParamsSchema = z.object({ token: z.string().min(1) });

export const subscriptionParamsSchema = z.object({ id: z.string().min(1) });

export const stewardReloadParamsSchema = z.object({
  force: z.boolean().optional(),
  params: z.unknown().optional(),
  reason: z.string().optional(),
});

export const stewardReloadResultSchema = z.object({
  details: z.unknown().optional(),
  error: z.string().optional(),
  id: z.string().optional(),
  ok: z.boolean(),
  pid: z.number().int().optional(),
  started: z.string().nullable().optional(),
  superseded: z.boolean().optional(),
});
export type StewardReloadResult = z.infer<typeof stewardReloadResultSchema>;

export const stewardPeerCallParamsSchema = z.object({
  genId: z.string().min(1),
  method: z.string().min(1),
  params: z.unknown().optional(),
  timeoutMs: z.number().int().positive().optional(),
});

export const peerRequestParamsSchema = z.object({
  method: z.string().min(1),
  params: z.unknown().optional(),
});

export const loadParamsSchema = z.object({
  replacing: z.boolean().optional(),
});

export const loadResultSchema = z.object({
  details: z.unknown().optional(),
  error: z.string().optional(),
  identity: z
    .object({
      pid: z.number().int(),
      started: z.string().nullable(),
    })
    .optional(),
  ok: z.boolean(),
});
export type LoadResult = z.infer<typeof loadResultSchema>;

export const startParamsSchema = z.object({
  params: z.unknown().optional(),
  peers: z.array(stewardPeerSchema).optional(),
});

export const startResultSchema = z.object({
  details: z.unknown().optional(),
  error: z.string().optional(),
  ok: z.boolean(),
  retry: z.boolean().optional(),
});
export type StartResult = z.infer<typeof startResultSchema>;

export const retireParamsSchema = z.object({
  successor: stewardPeerSchema,
});

export const peersNotificationSchema = z.object({
  peers: z.array(stewardPeerSchema),
});

export const lineParamsSchema = z.object({
  id: z.string().optional(),
  line: z.string(),
});

export const clientRequestParamsSchema = z.object({
  clientId: z.string().min(1),
  method: z.string().min(1),
  params: z.unknown().optional(),
});

export const clientClosedParamsSchema = z.object({
  clientId: z.string().min(1),
});

export const stewardNotifyParamsSchema = z.object({
  method: z.string().min(1),
  params: z.unknown().optional(),
  to: z.string().min(1),
});

export const stewardLogParamsSchema = z.object({
  line: z.string(),
});

export const loadEntrySchema = z.object({
  error: z.string().optional(),
  id: z.string().optional(),
  root: z.string(),
});
export type WorkspaceLoadEntry = z.infer<typeof loadEntrySchema>;

export const changedParamsSchema = z.object({
  workspace: z.string().min(1),
});
