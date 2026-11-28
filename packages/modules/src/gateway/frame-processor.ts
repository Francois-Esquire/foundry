import { z } from "zod";

import type {
  ModuleGatewayBinding,
  ModuleGatewayClose,
  ModuleGatewayCloseCode,
  ModuleGatewayFailureCode,
  ModuleGatewayHostFrame,
  ModuleGatewayInvocationFrame,
  ModuleGatewayProgramFrame,
  ModuleGatewayReadyFrame,
  ModuleGatewayRuntimeDispatcher,
  ModuleGatewaySessionMode,
} from "./types";
import { ModuleGatewayError } from "./types";

export const DEFAULT_MAXIMUM_FRAME_BYTES = 1024 * 1024;
export const DEFAULT_MAXIMUM_IN_FLIGHT = 32;
export const DEFAULT_MAXIMUM_SEEN_REQUEST_IDS = 4096;

export interface ModuleGatewaySessionState {
  readonly heartbeatSequence: number;
  readonly inFlightRequestIds: readonly string[];
  readonly missedHeartbeats: number;
  readonly mode: ModuleGatewaySessionMode;
  readonly seenRequestIds: readonly string[];
}

export interface ProcessProgramFrameOptions {
  readonly maximumFrameBytes?: number;
  readonly maximumInFlight?: number;
  readonly maximumSeenRequestIds?: number;
}

export type GatewayFrameEffect =
  | { readonly kind: "invoke"; readonly request: ModuleGatewayInvocationFrame }
  | { readonly kind: "cancel"; readonly id: string }
  | { readonly kind: "send"; readonly frame: ModuleGatewayHostFrame }
  | { readonly kind: "close"; readonly close: ModuleGatewayClose };

export interface GatewayFrameTransition {
  readonly effects: readonly GatewayFrameEffect[];
  readonly state: ModuleGatewaySessionState;
}

const identitySchema = z.string().min(1).max(256);
const readyFrameSchema = z.strictObject({
  kind: z.literal("ready"),
  mode: z.enum(["development", "runtime"]),
  protocol: z.literal(1),
});
const programFrameSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("heartbeat"),
    sequence: z.int().positive(),
  }),
  z.strictObject({ kind: z.literal("shutdown"), reason: z.string() }),
  z.strictObject({ id: identitySchema, kind: z.literal("cancel") }),
  z.strictObject({
    alias: identitySchema,
    id: identitySchema,
    input: z.unknown(),
    kind: z.literal("invoke"),
    mode: z.enum(["unary", "stream"]),
  }),
]);

export function createGatewaySessionState(
  mode: ModuleGatewaySessionMode
): ModuleGatewaySessionState {
  return Object.freeze({
    heartbeatSequence: 0,
    inFlightRequestIds: Object.freeze([]),
    missedHeartbeats: 0,
    mode,
    seenRequestIds: Object.freeze([]),
  });
}

export function processProgramFrame(
  state: ModuleGatewaySessionState,
  rawFrame: unknown,
  options: ProcessProgramFrameOptions = {}
): GatewayFrameTransition {
  const maximumFrameBytes =
    options.maximumFrameBytes ?? DEFAULT_MAXIMUM_FRAME_BYTES;
  const maximumInFlight = options.maximumInFlight ?? DEFAULT_MAXIMUM_IN_FLIGHT;
  const maximumSeenRequestIds =
    options.maximumSeenRequestIds ?? DEFAULT_MAXIMUM_SEEN_REQUEST_IDS;

  let frame: Exclude<ModuleGatewayProgramFrame, ModuleGatewayReadyFrame>;
  try {
    frame = parseProgramFrame(rawFrame, maximumFrameBytes);
  } catch (error) {
    return closeWith(
      state,
      "protocol-error",
      error instanceof ModuleGatewayError
        ? error.message
        : "Gateway frame is invalid"
    );
  }

  if (frame.kind === "heartbeat") {
    if (frame.sequence !== state.heartbeatSequence) {
      return transition(state);
    }
    return transition(Object.freeze({ ...state, missedHeartbeats: 0 }));
  }

  if (frame.kind === "shutdown") {
    return closeWith(state, "requested", normalizeCloseReason(frame.reason));
  }

  if (state.mode === "development") {
    return closeWith(
      state,
      "protocol-error",
      "Development Gateway sessions accept only heartbeat and shutdown frames"
    );
  }

  if (frame.kind === "cancel") {
    return state.inFlightRequestIds.includes(frame.id)
      ? transition(state, [{ id: frame.id, kind: "cancel" }])
      : transition(state);
  }

  return beginInvocation(state, frame, maximumInFlight, maximumSeenRequestIds);
}

function beginInvocation(
  state: ModuleGatewaySessionState,
  request: ModuleGatewayInvocationFrame,
  maximumInFlight: number,
  maximumSeenRequestIds: number
): GatewayFrameTransition {
  if (
    state.inFlightRequestIds.includes(request.id) ||
    state.seenRequestIds.includes(request.id)
  ) {
    return failRequest(
      state,
      request.id,
      "duplicate-request",
      "Gateway request ID has already been used"
    );
  }

  if (state.inFlightRequestIds.length >= maximumInFlight) {
    return failRequest(
      state,
      request.id,
      "capacity-exceeded",
      "Gateway has reached its in-flight request limit"
    );
  }

  const seenRequestIds = appendBounded(
    state.seenRequestIds,
    request.id,
    maximumSeenRequestIds
  );
  const inFlightRequestIds = Object.freeze([
    ...state.inFlightRequestIds,
    request.id,
  ]);
  return transition(
    Object.freeze({ ...state, inFlightRequestIds, seenRequestIds }),
    [{ kind: "invoke", request }]
  );
}

export function completeGatewayRequest(
  state: ModuleGatewaySessionState,
  requestId: string
): ModuleGatewaySessionState {
  if (!state.inFlightRequestIds.includes(requestId)) {
    return state;
  }
  return Object.freeze({
    ...state,
    inFlightRequestIds: Object.freeze(
      state.inFlightRequestIds.filter((id) => id !== requestId)
    ),
  });
}

export function advanceGatewayHeartbeat(
  state: ModuleGatewaySessionState
): GatewayFrameTransition {
  if (state.missedHeartbeats >= 2) {
    return closeWith(state, "protocol-error", "Gateway heartbeat timed out");
  }
  const sequence = state.heartbeatSequence + 1;
  return transition(
    Object.freeze({
      ...state,
      heartbeatSequence: sequence,
      missedHeartbeats: state.missedHeartbeats + 1,
    }),
    [{ frame: Object.freeze({ kind: "heartbeat", sequence }), kind: "send" }]
  );
}

export async function dispatchGatewayInvocation(input: {
  readonly binding: ModuleGatewayBinding;
  readonly isCancelled?: () => boolean;
  readonly request: ModuleGatewayInvocationFrame;
  readonly runtimeDispatcher: ModuleGatewayRuntimeDispatcher | undefined;
  readonly send: (frame: ModuleGatewayHostFrame) => Promise<void>;
  readonly signal: AbortSignal;
}): Promise<void> {
  const { binding, request, runtimeDispatcher, send, signal } = input;
  const isCancelled = input.isCancelled ?? (() => signal.aborted);
  const sendFailure = (code: ModuleGatewayFailureCode, message: string) =>
    send({ code, id: request.id, kind: "failure", message });

  if (binding.mode !== "runtime" || runtimeDispatcher === undefined) {
    await sendFailure(
      "unknown-capability",
      "No capability dispatcher is available for this Gateway session"
    );
    return;
  }
  try {
    const result = await runtimeDispatcher.dispatch({
      capabilities: binding.capabilities,
      request,
      runtime: binding.runtime,
      signal,
    });
    if (isCancelled()) {
      await sendFailure("cancelled", "Gateway request was cancelled");
      return;
    }
    if (result.mode !== request.mode) {
      await sendFailure(
        "invalid-output",
        "Capability response mode did not match request"
      );
      return;
    }
    if (result.mode === "unary") {
      await send({
        id: request.id,
        kind: "result",
        output: result.output,
      });
      return;
    }
    for await (const event of result.events) {
      if (isCancelled()) {
        await sendFailure("cancelled", "Gateway request was cancelled");
        return;
      }
      await send({ event, id: request.id, kind: "next" });
    }
    await send({ id: request.id, kind: "complete" });
  } catch (error) {
    if (error instanceof ModuleGatewayError) {
      await sendFailure(error.code, error.message);
      return;
    }
    await sendFailure(
      signal.aborted ? "cancelled" : "provider-failure",
      signal.aborted
        ? "Gateway request was cancelled"
        : "Gateway provider failed"
    );
  }
}

export function parseProgramFrame(
  value: unknown,
  maximumFrameBytes = DEFAULT_MAXIMUM_FRAME_BYTES
): Exclude<ModuleGatewayProgramFrame, ModuleGatewayReadyFrame> {
  assertFrameSize(value, maximumFrameBytes);
  const result = programFrameSchema.safeParse(value);
  if (!result.success) {
    throw new ModuleGatewayError(
      "invalid-frame",
      result.error.issues.some((issue) => issue.path.length === 0)
        ? "Gateway frame must be an object"
        : "Gateway frame shape is invalid"
    );
  }
  if (result.data.kind === "invoke" && !declaresInput(value)) {
    throw new ModuleGatewayError(
      "invalid-frame",
      "Gateway frame shape is invalid"
    );
  }
  return result.data;
}

export function isReadyFrame(
  value: unknown,
  mode: ModuleGatewaySessionMode
): boolean {
  const result = readyFrameSchema.safeParse(value);
  return result.success && result.data.mode === mode;
}

export function assertFrameSize(
  value: unknown,
  maximumFrameBytes = DEFAULT_MAXIMUM_FRAME_BYTES
): void {
  const bytes = encodedFrameBytes(value);
  if (bytes > maximumFrameBytes) {
    throw new ModuleGatewayError(
      "capacity-exceeded",
      "Gateway frame exceeds the configured byte limit"
    );
  }
}

function transition(
  state: ModuleGatewaySessionState,
  effects: readonly GatewayFrameEffect[] = []
): GatewayFrameTransition {
  return Object.freeze({
    effects: Object.freeze(effects),
    state,
  });
}

function closeWith(
  state: ModuleGatewaySessionState,
  code: ModuleGatewayCloseCode,
  reason: string
): GatewayFrameTransition {
  return transition(state, [
    { close: Object.freeze({ code, reason }), kind: "close" },
  ]);
}

function failRequest(
  state: ModuleGatewaySessionState,
  id: string,
  code: ModuleGatewayFailureCode,
  message: string
): GatewayFrameTransition {
  return transition(state, [
    {
      frame: Object.freeze({ code, id, kind: "failure", message }),
      kind: "send",
    },
  ]);
}

function encodedFrameBytes(value: unknown): number {
  try {
    const encoded = JSON.stringify(value);
    if (typeof encoded !== "string") {
      throw new Error("not JSON");
    }
    return new TextEncoder().encode(encoded).byteLength;
  } catch (cause) {
    // biome-ignore lint/style/useErrorCause: ModuleGatewayError accepts ErrorOptions as its third argument.
    throw new ModuleGatewayError(
      "invalid-frame",
      "Gateway frame must be JSON serializable",
      { cause }
    );
  }
}

export function normalizeCloseReason(reason: string): string {
  const normalized = reason.trim();
  return normalized.length === 0
    ? "Gateway session closed"
    : normalized.slice(0, 256);
}

function declaresInput(value: unknown): boolean {
  return typeof value === "object" && value !== null && "input" in value;
}

function appendBounded(
  values: readonly string[],
  next: string,
  limit: number
): readonly string[] {
  const cap = Math.max(1, limit);
  if (values.length < cap) {
    return Object.freeze([...values, next]);
  }
  return Object.freeze([...values.slice(values.length - cap + 1), next]);
}
