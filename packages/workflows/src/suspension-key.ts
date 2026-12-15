import { digestJson } from "@foundry/lib/digest";
import { canonicalizeJson, type JsonValue } from "@foundry/lib/json";
import { Effect } from "effect";
import { z } from "zod";
import { isJsonValue } from "./json-value";
import { sha256HexSync } from "./sha256";

export interface SuspensionOccurrenceKeyOptions {
  readonly kind: string;
  readonly requestDigest: string;
}

export interface SuspensionResolveOptions {
  readonly bindRequest?: boolean;
  readonly correlationId?: string;
  readonly kind?: string;
  readonly request?: JsonValue;
}

export interface SuspensionIdentity {
  readonly bindRequest?: boolean;
  readonly correlationId?: string;
  readonly kind?: string;
  readonly name: string;
  readonly occurrence?: number;
  readonly request?: JsonValue;
  readonly stepPath: readonly string[];
}

export interface SuspensionOccurrence {
  readonly correlationId?: string;
  readonly kind?: string;
  readonly name: string;
  readonly occurrence: number;
  readonly requestDigest?: string;
  readonly stepPath: readonly string[];
}

const SuspensionOccurrenceKeySchema = z.union([
  z.tuple([z.array(z.string()), z.string(), z.number().int().nonnegative()]),
  z.tuple([
    z.array(z.string()),
    z.string(),
    z.number().int().nonnegative(),
    z.string(),
  ]),
  z.tuple([
    z.array(z.string()),
    z.string(),
    z.number().int().nonnegative(),
    z.string().nullable(),
    z.string().min(1),
    z.string().min(1),
  ]),
]);

export function suspensionOccurrenceKey(
  stepPath: readonly string[],
  name: string,
  occurrence: number,
  correlationId?: string,
  options?: SuspensionOccurrenceKeyOptions
): string {
  if (options !== undefined) {
    if (options.kind.length === 0) {
      throw new RangeError("suspensionOccurrenceKey: kind must be non-empty");
    }
    if (options.requestDigest.length === 0) {
      throw new RangeError(
        "suspensionOccurrenceKey: requestDigest must be non-empty"
      );
    }
    return JSON.stringify([
      stepPath,
      name,
      occurrence,
      correlationId ?? null,
      options.kind,
      options.requestDigest,
    ]);
  }
  return correlationId === undefined
    ? JSON.stringify([stepPath, name, occurrence])
    : JSON.stringify([stepPath, name, occurrence, correlationId]);
}

/** @internal */
export function computeSuspensionKey(
  identity: SuspensionIdentity
): Effect.Effect<string, Error> {
  const occurrence = identity.occurrence ?? 0;
  const kind = identity.kind ?? "external";
  const shouldBindRequest =
    kind === "approval" || identity.bindRequest === true;
  if (!shouldBindRequest) {
    return Effect.succeed(
      suspensionOccurrenceKey(
        identity.stepPath,
        identity.name,
        occurrence,
        identity.correlationId
      )
    );
  }
  return Effect.tryPromise({
    catch: (error) =>
      error instanceof Error ? error : new Error(String(error)),
    try: async () => {
      const requestDigest = await digestJson(identity.request ?? null);
      return suspensionOccurrenceKey(
        identity.stepPath,
        identity.name,
        occurrence,
        identity.correlationId,
        { kind, requestDigest }
      );
    },
  });
}

/** @internal */
export function resolveOccurrenceIdentity(
  stepPath: readonly string[],
  name: string,
  occurrence: number,
  correlationIdOrOptions?: string | SuspensionResolveOptions,
  extraOptions?: SuspensionResolveOptions
): Effect.Effect<SuspensionIdentity, Error> {
  const correlationId =
    typeof correlationIdOrOptions === "string"
      ? correlationIdOrOptions
      : (correlationIdOrOptions?.correlationId ?? extraOptions?.correlationId);
  const options =
    typeof correlationIdOrOptions === "object"
      ? correlationIdOrOptions
      : extraOptions;
  const requiresRequest =
    options?.kind === "approval" || options?.bindRequest === true;
  if (requiresRequest && options?.request === undefined) {
    return Effect.fail(
      new RangeError(
        'resolveOccurrence: "request" is required when kind is "approval" or bindRequest is true'
      )
    );
  }
  return Effect.succeed({
    ...(options?.bindRequest === undefined
      ? {}
      : { bindRequest: options.bindRequest }),
    ...(correlationId === undefined ? {} : { correlationId }),
    ...(options?.kind === undefined ? {} : { kind: options.kind }),
    name,
    occurrence,
    ...(options?.request === undefined ? {} : { request: options.request }),
    stepPath,
  });
}

/** @internal */
export const UNHASHABLE_INPUT_DIGEST = "non-json";

/** @internal */
export function digestStepInput(value: unknown): string {
  if (value === undefined) {
    return "undefined";
  }
  if (!isJsonValue(value)) {
    return UNHASHABLE_INPUT_DIGEST;
  }
  try {
    return sha256HexSync(canonicalizeJson(value));
  } catch {
    return UNHASHABLE_INPUT_DIGEST;
  }
}

/** @internal */
export function matchesInputDigest(
  stored: string | undefined,
  current: string
): boolean {
  return stored === undefined || stored === current;
}

export function parseSuspensionOccurrenceKey(
  key: string
): SuspensionOccurrence | undefined {
  let decoded: unknown;
  try {
    decoded = JSON.parse(key);
  } catch {
    return;
  }
  const parsed = SuspensionOccurrenceKeySchema.safeParse(decoded);
  if (!parsed.success) {
    return;
  }
  const [stepPath, name, occurrence, correlationId, kind, requestDigest] =
    parsed.data;
  return {
    ...(correlationId === undefined || correlationId === null
      ? {}
      : { correlationId }),
    ...(kind === undefined ? {} : { kind }),
    name,
    occurrence,
    ...(requestDigest === undefined ? {} : { requestDigest }),
    stepPath,
  };
}
