import { ModuleGatewayError } from "@foundry/modules/gateway";
import { z } from "zod";
import { denied } from "~/main/gateway/provider-kit";

export const AI_LIMITS = Object.freeze({
  defaultMaxSteps: 8,
  defaultMaxTokensPerRequest: 4096,
  defaultMaxTokensPerSession: 64_000,
  maxAllowedCapabilities: 32,
  maxAllowedModels: 16,
  maxPromptChars: 65_536,
  maxStepsCap: 32,
  maxSystemChars: 16_384,
  maxTokensPerRequestCap: 32_768,
  maxTokensPerSessionCap: 1_000_000,
});

interface AiModelRoute {
  readonly model: string;
  readonly provider: string;
}

export interface AiModelRouter {
  route(selection?: string): AiModelRoute;
}

export interface AiTokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
}

export interface AiCapabilityPolicy {
  readonly maxTokensPerRequest: number;
  readonly maxTokensPerSession: number;
  readonly models: readonly string[];
}

export interface AgentCapabilityPolicy extends AiCapabilityPolicy {
  readonly allowedCapabilities: readonly string[];
  readonly maxSteps: number;
}

const aiConstraintsSchema = z
  .strictObject({
    maxTokensPerRequest: z
      .number()
      .int()
      .positive()
      .max(AI_LIMITS.maxTokensPerRequestCap)
      .optional(),
    maxTokensPerSession: z
      .number()
      .int()
      .positive()
      .max(AI_LIMITS.maxTokensPerSessionCap)
      .optional(),
    models: z
      .array(z.string().trim().min(1).max(160))
      .min(1)
      .max(AI_LIMITS.maxAllowedModels)
      .optional(),
  })
  .optional();

const agentConstraintsSchema = z
  .strictObject({
    allowedCapabilities: z
      .array(z.string().trim().min(1).max(160))
      .max(AI_LIMITS.maxAllowedCapabilities)
      .optional(),
    maxSteps: z.number().int().min(1).max(AI_LIMITS.maxStepsCap).optional(),
    maxTokensPerRequest: z
      .number()
      .int()
      .positive()
      .max(AI_LIMITS.maxTokensPerRequestCap)
      .optional(),
    maxTokensPerSession: z
      .number()
      .int()
      .positive()
      .max(AI_LIMITS.maxTokensPerSessionCap)
      .optional(),
    models: z
      .array(z.string().trim().min(1).max(160))
      .min(1)
      .max(AI_LIMITS.maxAllowedModels)
      .optional(),
  })
  .optional();

export function parseAiPolicy(raw: unknown): AiCapabilityPolicy {
  const parsed = aiConstraintsSchema.parse(raw ?? undefined);
  return {
    maxTokensPerRequest:
      parsed?.maxTokensPerRequest ?? AI_LIMITS.defaultMaxTokensPerRequest,
    maxTokensPerSession:
      parsed?.maxTokensPerSession ?? AI_LIMITS.defaultMaxTokensPerSession,
    models: parsed?.models ? [...new Set(parsed.models)].sort() : [],
  };
}

export function parseAgentPolicy(raw: unknown): AgentCapabilityPolicy {
  const parsed = agentConstraintsSchema.parse(raw ?? undefined);
  return {
    allowedCapabilities: parsed?.allowedCapabilities
      ? [...new Set(parsed.allowedCapabilities)].sort()
      : [],
    maxSteps: parsed?.maxSteps ?? AI_LIMITS.defaultMaxSteps,
    maxTokensPerRequest:
      parsed?.maxTokensPerRequest ?? AI_LIMITS.defaultMaxTokensPerRequest,
    maxTokensPerSession:
      parsed?.maxTokensPerSession ?? AI_LIMITS.defaultMaxTokensPerSession,
    models: parsed?.models ? [...new Set(parsed.models)].sort() : [],
  };
}

function matchesAllowedModel(
  route: AiModelRoute,
  allowed: readonly string[]
): boolean {
  const qualified = `${route.provider}/${route.model}`;
  return allowed.includes(route.model) || allowed.includes(qualified);
}

function providerUnavailable(
  message: string,
  cause: unknown
): ModuleGatewayError {
  return new ModuleGatewayError("provider-failure", message, { cause });
}

export function resolveAllowedRoute(
  models: AiModelRouter,
  policy: Pick<AiCapabilityPolicy, "models">,
  requestedModel?: string
): AiModelRoute {
  if (policy.models.length > 0) {
    if (
      requestedModel !== undefined &&
      !policy.models.includes(requestedModel)
    ) {
      throw denied(
        `Model "${requestedModel}" is not in this Module's approved model allowlist`
      );
    }
    const selection = requestedModel ?? policy.models[0];
    let route: AiModelRoute;
    try {
      route = models.route(selection);
    } catch (error) {
      throw providerUnavailable(
        "No approved host model is configured. Add a Gateway or Vercel API key in Settings.",
        error
      );
    }
    if (!matchesAllowedModel(route, policy.models)) {
      throw denied(
        `Resolved model "${route.model}" is not in this Module's approved model allowlist`
      );
    }
    return route;
  }

  let defaultRoute: AiModelRoute;
  try {
    defaultRoute = models.route();
  } catch (error) {
    throw providerUnavailable(
      "No host model is configured. Add a Gateway or Vercel API key in Settings.",
      error
    );
  }
  if (
    requestedModel !== undefined &&
    requestedModel !== defaultRoute.model &&
    requestedModel !== `${defaultRoute.provider}/${defaultRoute.model}`
  ) {
    throw denied(
      `Model "${requestedModel}" requires an explicit model allowlist in the Module grant`
    );
  }
  return defaultRoute;
}

const CHARS_PER_TOKEN = 4;

export function estimateInputTokens(prompt: string, system?: string): number {
  const chars = prompt.length + (system?.length ?? 0);
  return Math.max(1, Math.ceil(chars / CHARS_PER_TOKEN));
}

export function normalizeUsage(
  raw:
    | {
        readonly inputTokens?: number;
        readonly outputTokens?: number;
        readonly totalTokens?: number;
      }
    | undefined
): AiTokenUsage {
  const inputTokens = raw?.inputTokens ?? 0;
  const outputTokens = raw?.outputTokens ?? 0;
  const totalTokens = raw?.totalTokens ?? inputTokens + outputTokens;
  return { inputTokens, outputTokens, totalTokens };
}

export interface TokenBudgetReservation {
  readonly maxOutputTokens: number;
  readonly reservedTokens: number;
  settle(usage?: AiTokenUsage): void;
}

interface BudgetBucket {
  consumed: number;
  readonly epoch: number;
  reserved: number;
}

export class ModuleTokenBudget {
  readonly #buckets = new Map<string, BudgetBucket>();
  readonly #epochs = new Map<string, number>();

  #key(installationId: string, runtimeInstanceId: string): string {
    return `${installationId}:${runtimeInstanceId}`;
  }

  #epoch(installationId: string): number {
    return this.#epochs.get(installationId) ?? 0;
  }

  consumed(installationId: string, runtimeInstanceId: string): number {
    const bucket = this.#buckets.get(
      this.#key(installationId, runtimeInstanceId)
    );
    if (bucket === undefined || bucket.epoch !== this.#epoch(installationId)) {
      return 0;
    }
    return bucket.consumed;
  }

  reserve(input: {
    readonly estimatedInputTokens: number;
    readonly installationId: string;
    readonly policy: Pick<
      AiCapabilityPolicy,
      "maxTokensPerRequest" | "maxTokensPerSession"
    >;
    readonly requestedMaxOutputTokens?: number;
    readonly runtimeInstanceId: string;
  }): TokenBudgetReservation {
    const {
      estimatedInputTokens,
      installationId,
      policy,
      requestedMaxOutputTokens,
      runtimeInstanceId,
    } = input;
    const remainingInRequest =
      policy.maxTokensPerRequest - estimatedInputTokens;
    if (remainingInRequest <= 0) {
      throw new ModuleGatewayError(
        "capacity-exceeded",
        `Request input (${estimatedInputTokens} estimated tokens) exceeds maxTokensPerRequest (${policy.maxTokensPerRequest})`
      );
    }

    const epoch = this.#epoch(installationId);
    const key = this.#key(installationId, runtimeInstanceId);
    let bucket = this.#buckets.get(key);
    if (bucket === undefined || bucket.epoch !== epoch) {
      bucket = { consumed: 0, epoch, reserved: 0 };
      this.#buckets.set(key, bucket);
    }

    const accounted = bucket.consumed + bucket.reserved;
    const remainingSession = policy.maxTokensPerSession - accounted;
    const remainingAfterInput = remainingSession - estimatedInputTokens;
    if (remainingSession <= 0 || remainingAfterInput <= 0) {
      throw new ModuleGatewayError(
        "capacity-exceeded",
        `Session token budget exhausted (${accounted}/${policy.maxTokensPerSession} tokens)`
      );
    }

    const maxOutputTokens = Math.min(
      requestedMaxOutputTokens ?? remainingInRequest,
      remainingInRequest,
      remainingAfterInput
    );
    const reservedTokens = estimatedInputTokens + maxOutputTokens;
    bucket.reserved += reservedTokens;

    let settled = false;
    return {
      maxOutputTokens,
      reservedTokens,
      settle: (usage?: AiTokenUsage) => {
        if (settled) {
          return;
        }
        settled = true;
        if (this.#epoch(installationId) !== epoch) {
          return;
        }
        const current = this.#buckets.get(key);
        if (current === undefined || current.epoch !== epoch) {
          return;
        }
        current.reserved = Math.max(0, current.reserved - reservedTokens);
        if (usage !== undefined && usage.totalTokens > 0) {
          current.consumed += usage.totalTokens;
        }
      },
    };
  }

  clearInstallation(installationId: string): void {
    this.#epochs.set(installationId, this.#epoch(installationId) + 1);
    const prefix = `${installationId}:`;
    for (const key of this.#buckets.keys()) {
      if (key.startsWith(prefix)) {
        this.#buckets.delete(key);
      }
    }
  }
}
